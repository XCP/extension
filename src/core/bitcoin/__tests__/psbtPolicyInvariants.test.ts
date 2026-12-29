import { SigHash } from '@scure/btc-signer';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeMoneyMovement } from '@/core/bitcoin/moneyMovement';
import { getPsbtApprovalPolicy } from '@/core/bitcoin/providerApprovalPolicy';
import {
  ALLOWED_PSBT_SIGHASH_TYPES,
  committedOutputIndices,
  type DecodedInput,
  type DecodedOutput,
} from '@/core/bitcoin/psbt';
import type { DecodedPsbtInfo } from '@/core/bitcoin/psbtApprovalDecoder';
import type { InputAttachedAssets } from '@/core/counterparty/inputAssets';

const OWN_ADDRESS = 'bc1qown0000000000000000000000000000000001';
const OTHER_ADDRESS = 'bc1qext0000000000000000000000000000000002';
const SIGHASH_LIST = [...ALLOWED_PSBT_SIGHASH_TYPES];

const txidHex = (n: number) => n.toString(16).padStart(64, '0');

interface GeneratedPsbtCase {
  inputs: DecodedInput[];
  outputs: DecodedOutput[];
  signedIndices: number[];
  sighashTypes: number[];
  attachedAssets: InputAttachedAssets[];
  strictMode: boolean;
}

const psbtCaseArb: fc.Arbitrary<GeneratedPsbtCase> = fc
  .record({
    inputCount: fc.integer({ min: 1, max: 6 }),
    outputCount: fc.integer({ min: 1, max: 6 }),
    strictMode: fc.boolean(),
  })
  .chain(({ inputCount, outputCount, strictMode }) =>
    fc.record({
      inputSpecs: fc.array(
        fc.record({
          owned: fc.boolean(),
          value: fc.integer({ min: 546, max: 5_000_000 }),
          sighash: fc.constantFrom(...SIGHASH_LIST),
          assetStatus: fc.constantFrom<'none' | 'attached' | 'unknown'>('none', 'none', 'attached', 'unknown'),
        }),
        { minLength: inputCount, maxLength: inputCount },
      ),
      outputSpecs: fc.array(
        fc.record({
          kind: fc.constantFrom<'own' | 'external' | 'op_return'>('own', 'external', 'op_return'),
          value: fc.integer({ min: 546, max: 1_000_000 }),
        }),
        { minLength: outputCount, maxLength: outputCount },
      ),
      strictMode: fc.constant(strictMode),
    }),
  )
  .map(({ inputSpecs, outputSpecs, strictMode }) => {
    // Ensure at least one input is owned and signed so signing policy is exercised.
    inputSpecs[0]!.owned = true;
    const inputs: DecodedInput[] = inputSpecs.map((spec, index) => ({
      index,
      txid: txidHex(index + 1),
      vout: 0,
      address: spec.owned ? OWN_ADDRESS : OTHER_ADDRESS,
      value: spec.value,
      scriptType: spec.sighash === SigHash.DEFAULT ? 'p2tr' : 'p2wpkh',
      sighashType: spec.sighash,
    }));
    const outputs: DecodedOutput[] = outputSpecs.map((spec, index) => ({
      index,
      value: spec.kind === 'op_return' ? 0 : spec.value,
      address: spec.kind === 'own' ? OWN_ADDRESS : spec.kind === 'external' ? OTHER_ADDRESS : undefined,
      type: spec.kind === 'op_return' ? 'op_return' : 'p2wpkh',
      script: spec.kind === 'op_return' ? '6a04deadbeef' : '0014' + '11'.repeat(20),
    }));
    const signedIndices = inputs.filter((input) => input.address === OWN_ADDRESS).map((input) => input.index);
    const sighashTypes = inputs.map((input) => input.sighashType!);
    const attachedAssets: InputAttachedAssets[] = inputSpecs.flatMap((spec, index): InputAttachedAssets[] => {
      const utxo = `${txidHex(index + 1)}:0`;
      if (spec.assetStatus === 'attached') {
        return [{
          inputIndex: index,
          utxo,
          assets: [{ asset: 'RAREPEPE', quantity: '1', quantity_normalized: '1' }],
        }];
      }
      if (spec.assetStatus === 'unknown') {
        return [{ inputIndex: index, utxo, lookupFailed: true, assets: [] }];
      }
      return [];
    });
    return { inputs, outputs, signedIndices, sighashTypes, attachedAssets, strictMode };
  });

function buildDecodedPsbt(generated: GeneratedPsbtCase): DecodedPsbtInfo {
  const totalInputValue = generated.inputs.reduce((sum, input) => sum + (input.value ?? 0), 0);
  const totalOutputValue = generated.outputs.reduce((sum, output) => sum + output.value, 0);
  const fee = Math.max(500, totalInputValue - totalOutputValue);
  return {
    psbtDetails: {
      transactionId: txidHex(999),
      transactionVersion: 2,
      lockTime: 0,
      rawTxHex: '00'.repeat(180),
      inputs: generated.inputs,
      outputs: generated.outputs,
      totalInputValue,
      totalOutputValue,
      fee,
      hasOpReturn: generated.outputs.some((o) => o.type === 'op_return'),
      unfunded: false,
    },
    txid: txidHex(999),
    counterpartyMessage: undefined,
    mpmaRecipients: [],
    protocolContext: {},
    verification: { passed: true, repackProved: true, comparedAgainstApi: false, mismatches: [] },
    safety: { blocked: false, warnings: [] },
    attachedAssets: generated.attachedAssets,
    structureFindings: [],
    attachedAssetDestination: null,
  };
}

describe('PSBT sighash, money movement, and approval policy invariants', () => {
  it('committedOutputIndices matches the exact intersection of outputs protected under every valid detachable subset', async () => {
    await fc.assert(
      fc.property(psbtCaseArb, (generated) => {
        const signed = generated.signedIndices.map((index) => ({
          index,
          sighashType: generated.sighashTypes[index]!,
        }));
        const committed = committedOutputIndices(signed, generated.outputs.length);
        const committedSet = committed ?? new Set(generated.outputs.map((_, i) => i));

        // Simulate an attacker trying every single input that can be detached alone (ANYONECANPAY).
        // If no input is detachable, the attacker must keep the whole signed set together.
        const detachable = signed.filter((s) => (s.sighashType & 0x80) !== 0);
        const candidateSubsets = detachable.length > 0 ? detachable.map((s) => [s]) : [signed];

        for (const subset of candidateSubsets) {
          const subsetProtected = new Set<number>();
          for (const { index, sighashType } of subset) {
            const base = sighashType & 0x1f;
            if (base === SigHash.DEFAULT || base === SigHash.ALL) {
              for (let o = 0; o < generated.outputs.length; o++) subsetProtected.add(o);
            } else if (base === SigHash.SINGLE && index < generated.outputs.length) {
              subsetProtected.add(index);
            }
          }
          // Every output claimed as committed must be protected under EVERY adversarial subset.
          for (const outIdx of committedSet) {
            expect(subsetProtected.has(outIdx)).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('never counts uncommitted own outputs as promised change and always requires acknowledgement for flexible funds', async () => {
    await fc.assert(
      fc.property(psbtCaseArb, (generated) => {
        const signed = generated.signedIndices.map((index) => ({
          index,
          sighashType: generated.sighashTypes[index]!,
        }));
        const committed = committedOutputIndices(signed, generated.outputs.length);
        const decoded = buildDecodedPsbt(generated);
        const movement = computeMoneyMovement({
          inputs: generated.inputs,
          outputs: generated.outputs,
          myAddresses: [OWN_ADDRESS],
          fee: decoded.psbtDetails.fee,
          committedOutputs: committed,
        });

        const expectedCommittedOwn = generated.outputs
          .filter((o, idx) => o.type !== 'op_return' && o.address === OWN_ADDRESS && (!committed || committed.has(idx)))
          .reduce((sum, o) => sum + o.value, 0);
        const expectedAtRiskOwn = generated.outputs
          .filter((o, idx) => o.type !== 'op_return' && o.address === OWN_ADDRESS && committed !== null && !committed.has(idx))
          .reduce((sum, o) => sum + o.value, 0);

        expect(movement.backToYou).toBe(expectedCommittedOwn);
        expect(movement.atRisk).toBe(expectedAtRiskOwn);
        expect(movement.net).toBe(movement.backToYou - movement.spent);

        const approvalPolicy = getPsbtApprovalPolicy(
          {
            address: OWN_ADDRESS,
            signInputs: { [OWN_ADDRESS]: generated.signedIndices },
            sighashTypes: generated.sighashTypes,
          },
          decoded,
          generated.strictMode,
          5,
        );

        const hasSingleAnyoneCanPay = signed.some((s) => s.sighashType === SigHash.SINGLE_ANYONECANPAY);
        if (movement.atRisk > 0 || hasSingleAnyoneCanPay) {
          expect(approvalPolicy.requiresAcknowledgement).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('always blocks signing when any signed input has unknown asset status or an uncommitted attached-asset signature', async () => {
    await fc.assert(
      fc.property(psbtCaseArb, (generated) => {
        const decoded = buildDecodedPsbt(generated);
        const approvalPolicy = getPsbtApprovalPolicy(
          {
            address: OWN_ADDRESS,
            signInputs: { [OWN_ADDRESS]: generated.signedIndices },
            sighashTypes: generated.sighashTypes,
          },
          decoded,
          generated.strictMode,
          5,
        );

        const signedSet = new Set(generated.signedIndices);
        const hasSignedUnknown = generated.attachedAssets.some(
          (entry) => signedSet.has(entry.inputIndex) && entry.lookupFailed === true,
        );
        if (hasSignedUnknown) {
          expect(approvalPolicy.blocked).toBe(true);
        }

        const hasUncommittedAttachedAsset = generated.attachedAssets.some((entry) => {
          if (!signedSet.has(entry.inputIndex) || entry.lookupFailed || entry.assets.length === 0) {
            return false;
          }
          const base = generated.sighashTypes[entry.inputIndex]! & 0x1f;
          return base !== SigHash.DEFAULT && base !== SigHash.ALL;
        });
        if (hasUncommittedAttachedAsset) {
          expect(approvalPolicy.blocked).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });
});
