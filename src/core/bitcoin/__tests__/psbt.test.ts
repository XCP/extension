/**
 * Tests for PSBT utilities
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { getPublicKey, hashes, schnorr, verify as verifyEcdsa } from '@noble/secp256k1';
import { Address, p2pkh, p2tr, p2wpkh, SigHash, Transaction, taprootNumsKey } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import {
  committedOutputIndices,
  completePsbtWithInputValues,
  extractPsbtDetails,
  finalizePSBT,
  getScriptType,
  MAX_PSBT_BYTES,
  normalizePsbtToHex,
  parsePSBT,
  resolvePsbtSighashType,
  signPSBT,
  spendsTaprootOutput,
  tapLeafOwnerAddress,
  validateSignInputs,
} from '../psbt';

if (!hashes.sha256) hashes.sha256 = (msg) => new Uint8Array(sha256(msg));

/** A DER ECDSA signature as 64-byte compact r||s. */
function derToCompact(der: Uint8Array): Uint8Array {
  const rLength = der[3]!;
  const r = der.slice(4, 4 + rLength);
  const s = der.slice(6 + rLength, 6 + rLength + der[5 + rLength]!);
  const compact = new Uint8Array(64);
  compact.set(r.slice(-32), 32 - Math.min(32, r.length));
  compact.set(s.slice(-32), 64 - Math.min(32, s.length));
  return compact;
}

// Test private key (DO NOT USE IN PRODUCTION)
const TEST_PRIVATE_KEY = 'e8f32e723decf4051aefac8e2c93c9c5b214313817cdb01a1494b917c8436b35';

// Real base64 PSBT from Counterparty API (dispense transaction)
const REAL_BASE64_PSBT = 'cHNidP8BAIsCAAAAAfenzbA/xu3VDRlYuH8butApRC5TWmdACFtFtFJY4rbLAAAAAAD/////AgAAAAAAAAAAMGou91NEQhwmK/eEu8p4IuIeXnrNctzd68uypEohxWsegKVm4JyRI51E6MKOCvnm1BAZBioBAAAAFgAUjVCFq5uFyn2l1qBY7mY3iuyvdiIAAAAAAAAAAA==';

// The same PSBT in hex format (pre-computed for verification)
const _REAL_HEX_PSBT = '70736274ff01008b020000000177a7cdb03fc6edd50d1958b87f1bbad029442e535a674008' +
  '5b45b45258e2b6cb0000000000ffffffff020000000000000000306a2ef7534442' +
  '1c262bf784bbca7822e21e5e7acd72dcddebcbb2a44a21c56b1e80a566e09c9123' +
  '9d44e8c28e0af9e6d4101906260a0100000016001488d5085ab9b85ca7da5d6a05' +
  '8ee663788aecaf762200000000000000';

describe('normalizePsbtToHex', () => {
  it('rejects oversized PSBTs before decoding', () => {
    expect(() => normalizePsbtToHex(`70736274${'00'.repeat(MAX_PSBT_BYTES)}`))
      .toThrow(/parsing limit/);
  });
  it('should pass through valid hex PSBT unchanged', () => {
    const hexPsbt = createTestPsbt();
    const normalized = normalizePsbtToHex(hexPsbt);
    expect(normalized).toBe(hexPsbt);
  });

  it('should convert base64 PSBT to hex', () => {
    const normalized = normalizePsbtToHex(REAL_BASE64_PSBT);
    // Should start with PSBT magic bytes in hex
    expect(normalized.startsWith('70736274')).toBe(true);
    // Should be valid hex (even length, only hex chars)
    expect(normalized.length % 2).toBe(0);
    expect(/^[0-9a-f]+$/i.test(normalized)).toBe(true);
  });

  it('should produce consistent hex from base64 conversion', () => {
    // Convert base64 to hex
    const normalized = normalizePsbtToHex(REAL_BASE64_PSBT);
    // Should start with PSBT magic "psbt\xff" = 70736274ff
    expect(normalized.startsWith('70736274ff')).toBe(true);
  });

  it('should handle hex PSBT that already starts with magic bytes', () => {
    // A hex PSBT starts with 70736274 (psbt magic)
    const hexPsbt = '70736274ff0100'; // Minimal PSBT header
    const normalized = normalizePsbtToHex(hexPsbt);
    expect(normalized).toBe(hexPsbt);
  });

  it('should reject empty string', () => {
    expect(() => normalizePsbtToHex('')).toThrow('PSBT must be a non-empty string');
  });

  it('should reject null/undefined', () => {
    expect(() => normalizePsbtToHex(null as unknown as string)).toThrow('PSBT must be a non-empty string');
    expect(() => normalizePsbtToHex(undefined as unknown as string)).toThrow('PSBT must be a non-empty string');
  });

  it('should reject invalid base64', () => {
    expect(() => normalizePsbtToHex('not-valid-base64!!!')).toThrow();
  });

  it('should reject random hex that is not a PSBT', () => {
    // Random hex that doesn't start with PSBT magic
    expect(() => normalizePsbtToHex('deadbeef')).toThrow('PSBT must be in hex or base64 format');
  });

  it('should reject base64 that decodes to non-PSBT data', () => {
    // Base64 of "hello world" - valid base64 but not a PSBT
    const notPsbt = btoa('hello world');
    expect(() => normalizePsbtToHex(notPsbt)).toThrow('PSBT must be in hex or base64 format');
  });

  it('should be idempotent - normalizing twice gives same result', () => {
    const first = normalizePsbtToHex(REAL_BASE64_PSBT);
    const second = normalizePsbtToHex(first);
    expect(first).toBe(second);
  });

  it('should produce parseable PSBT from base64 input', () => {
    const normalized = normalizePsbtToHex(REAL_BASE64_PSBT);
    // Should be parseable by parsePSBT
    const tx = parsePSBT(normalized);
    expect(tx).toBeDefined();
    expect(tx.inputsLength).toBeGreaterThan(0);
  });
});

describe('untrusted PSBT policy', () => {
  it('rejects Taproot metadata that does not commit to the previous output', () => {
    const privateKey = hexToBytes(TEST_PRIVATE_KEY);
    const internalKey = getPublicKey(privateKey, true).slice(1, 33);
    const unrelatedKey = getPublicKey(hexToBytes('11'.repeat(32)), true).slice(1, 33);
    const payment = p2tr(internalKey);

    // disableScriptCheck is used only to manufacture the malformed PSBT. The wallet parser must
    // reject the unrelated internal key before approval or signing.
    const malformed = new Transaction({ disableScriptCheck: true });
    malformed.addInput({
      txid: hexToBytes('22'.repeat(32)),
      index: 0,
      witnessUtxo: { script: payment.script, amount: 100_000n },
      tapInternalKey: unrelatedKey,
    });
    malformed.addOutputAddress(payment.address!, 90_000n);

    expect(() => parsePSBT(bytesToHex(malformed.toPSBT())))
      .toThrow('Taproot commitment does not match previous output');
  });

  it('round-trips PSBTv2 locktime and transaction-modifiable metadata', () => {
    const internalKey = getPublicKey(hexToBytes(TEST_PRIVATE_KEY), true).slice(1, 33);
    const payment = p2tr(internalKey);
    const original = new Transaction({ PSBTVersion: 2, version: 2, lockTime: 840_000 });
    original.addInput({
      txid: hexToBytes('33'.repeat(32)),
      index: 1,
      sequence: 0xfffffffe,
      witnessUtxo: { script: payment.script, amount: 100_000n },
    });
    original.addOutputAddress(payment.address!, 90_000n);
    const encoded = original.toPSBT(2);

    const parsed = parsePSBT(bytesToHex(encoded));

    expect(parsed.opts.PSBTVersion).toBe(2);
    expect(parsed.version).toBe(2);
    expect(parsed.lockTime).toBe(840_000);
    expect(parsed.toPSBT(2)).toEqual(encoded);
    // A newly emitted PSBTv2 declares both inputs and outputs modifiable. If that field is lost,
    // another standards-compliant implementation must treat the transaction as immutable.
    expect(() => parsed.addOutputAddress(payment.address!, 1n)).not.toThrow();
  });
});

/**
 * Create a simple test PSBT with one input and two outputs
 */
function createTestPsbt(): string {
  const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
  const pubkey = getPublicKey(privateKeyBytes, true);
  const payment = p2wpkh(pubkey);

  const tx = new Transaction({ allowUnknownOutputs: true });

  // Add a dummy input
  tx.addInput({
    txid: hexToBytes('0'.repeat(64)),
    index: 0,
    witnessUtxo: {
      script: payment.script,
      amount: BigInt(100000), // 0.001 BTC
    },
  });

  // Add outputs
  // Regular output
  tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(50000));

  // OP_RETURN output with Counterparty-like data
  const opReturnData = hexToBytes('434e545250525459' + '00'.repeat(20)); // "CNTRPRTY" + padding
  tx.addOutput({
    script: new Uint8Array([0x6a, opReturnData.length, ...opReturnData]),
    amount: BigInt(0),
  });

  // Change output
  tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(49000));

  return bytesToHex(tx.toPSBT());
}

describe('parsePSBT', () => {
  it('should parse a valid hex PSBT', () => {
    const psbtHex = createTestPsbt();
    const tx = parsePSBT(psbtHex);

    expect(tx).toBeDefined();
    expect(tx.inputsLength).toBe(1);
    expect(tx.outputsLength).toBe(3);
  });

  it('should parse a valid base64 PSBT (from Counterparty API)', () => {
    // Real base64 PSBT from Counterparty API
    const tx = parsePSBT(REAL_BASE64_PSBT);

    expect(tx).toBeDefined();
    expect(tx.inputsLength).toBe(1);
    expect(tx.outputsLength).toBe(2);
  });

  it('should throw on invalid PSBT hex', () => {
    expect(() => parsePSBT('invalid')).toThrow('Failed to parse PSBT');
    expect(() => parsePSBT('')).toThrow('Failed to parse PSBT');
    expect(() => parsePSBT('deadbeef')).toThrow('Failed to parse PSBT');
  });

  it('should throw on non-hex string', () => {
    expect(() => parsePSBT('not-hex-at-all!')).toThrow();
  });
});

describe('extractPsbtDetails', () => {
  it('computes the unsigned transaction id locally from the PSBT', () => {
    const psbtHex = createTestPsbt();
    expect(extractPsbtDetails(psbtHex).transactionId).toBe(parsePSBT(psbtHex).id);
  });

  it('extracts the transaction version and locktime from the PSBT', () => {
    const details = extractPsbtDetails(createTestPsbt());
    expect(details.transactionVersion).toBe(2);
    expect(details.lockTime).toBe(0);
  });

  it('should extract inputs from PSBT', () => {
    const psbtHex = createTestPsbt();
    const details = extractPsbtDetails(psbtHex);

    expect(details.inputs).toHaveLength(1);
    expect(details.inputs[0]!.index).toBe(0);
    expect(details.inputs[0]!.txid).toBe('0'.repeat(64));
    expect(details.inputs[0]!.vout).toBe(0);
    expect(details.inputs[0]!.value).toBe(100000);
  });

  it('should extract outputs from PSBT', () => {
    const psbtHex = createTestPsbt();
    const details = extractPsbtDetails(psbtHex);

    expect(details.outputs).toHaveLength(3);

    // First output - regular payment
    expect(details.outputs[0]!.value).toBe(50000);
    expect(details.outputs[0]!.type).toBe('p2wpkh');

    // Second output - OP_RETURN
    expect(details.outputs[1]!.value).toBe(0);
    expect(details.outputs[1]!.type).toBe('op_return');
    expect(details.outputs[1]!.opReturnData).toBeDefined();

    // Third output - change
    expect(details.outputs[2]!.value).toBe(49000);
    expect(details.outputs[2]!.type).toBe('p2wpkh');
  });

  it('should calculate totals and fee', () => {
    const psbtHex = createTestPsbt();
    const details = extractPsbtDetails(psbtHex);

    expect(details.totalInputValue).toBe(100000);
    expect(details.totalOutputValue).toBe(99000); // 50000 + 0 + 49000
    expect(details.fee).toBe(1000); // 100000 - 99000
  });

  it('should detect OP_RETURN', () => {
    const psbtHex = createTestPsbt();
    const details = extractPsbtDetails(psbtHex);

    expect(details.hasOpReturn).toBe(true);
  });

  it('should handle PSBT without OP_RETURN', () => {
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const payment = p2wpkh(pubkey);

    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: {
        script: payment.script,
        amount: BigInt(100000),
      },
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(99000));

    const psbtHex = bytesToHex(tx.toPSBT());
    const details = extractPsbtDetails(psbtHex);

    expect(details.hasOpReturn).toBe(false);
  });
});

describe('validateSignInputs', () => {
  const walletAddresses = [
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
  ];

  it('should validate when all addresses belong to wallet', () => {
    const signInputs = {
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [0, 1],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it('should be case-insensitive for addresses', () => {
    const signInputs = {
      'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4': [0],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(true);
  });

  it('keeps Base58 address comparison case-sensitive', () => {
    const result = validateSignInputs(
      { '1legacycase': [0] },
      ['1LegacyCase']
    );
    expect(result.valid).toBe(false);
  });

  it('should reject unknown addresses', () => {
    const signInputs = {
      'bc1qunknownaddress': [0],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('not in this wallet');
  });

  it('should reject invalid input indices', () => {
    const signInputs = {
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [-1],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Invalid input index');
  });

  it('should reject non-integer indices', () => {
    const signInputs = {
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [1.5],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(false);
  });

  it('should reject non-array indices', () => {
    const signInputs = {
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': 'not-an-array' as any,
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(false);
  });

  it('should reject empty index arrays', () => {
    const result = validateSignInputs({
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [],
    }, walletAddresses, 1);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('No input indices');
  });

  it('should reject out-of-range and duplicate indices', () => {
    const outOfRange = validateSignInputs({
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [2],
    }, walletAddresses, 2);
    expect(outOfRange.valid).toBe(false);
    expect(outOfRange.error).toContain('Invalid input index');

    const duplicate = validateSignInputs({
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [0],
      'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3': [0],
    }, walletAddresses, 1);
    expect(duplicate.valid).toBe(false);
    expect(duplicate.error).toContain('more than once');
  });

  it('should reject an explicitly empty signInputs map', () => {
    const result = validateSignInputs({}, walletAddresses);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('at least one input');
  });

  it('should reject an input assigned to the wrong signer address', () => {
    const result = validateSignInputs(
      { 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [0] },
      walletAddresses,
      1,
      ['bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3']
    );
    expect(result.valid).toBe(false);
    expect(result.error).toContain('does not belong');
  });
  it('should handle multiple addresses', () => {
    const signInputs = {
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4': [0],
      'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3': [1, 2],
    };

    const result = validateSignInputs(signInputs, walletAddresses);
    expect(result.valid).toBe(true);
  });
});


/**
 * The two taproot shapes an inscription flow hands this signer, built exactly as the launchpad
 * builds them (`buildCommitFundingPsbt` / `buildRevealPsbt`): a key-path funding input with
 * witnessUtxo but NO tapInternalKey (a site cannot know the internal key behind an address), and
 * a script-path reveal whose leaf names the address's tweaked output key.
 */

describe('tapLeafOwnerAddress', () => {
  const privKey = TEST_PRIVATE_KEY;
  const internalKey = getPublicKey(hexToBytes(privKey), true).slice(1, 33);
  const addr = p2tr(internalKey, undefined, undefined, true);
  const outputKey = (Address().decode(addr.address!) as { type: 'tr'; pubkey: Uint8Array }).pubkey;
  const leaf = new Uint8Array([0x00, 0x63, 0x03, 0x6f, 0x72, 0x64, 0x68, 0x20, ...outputKey, 0xac]);

  // The reveal case: the input pays the commit address (nobody's), the leaf names the signer.
  it("resolves a reveal input to the leaf key's address, and validation accepts it", () => {
    const input = {
      index: 0, txid: '22'.repeat(32), vout: 0,
      address: 'bc1p_commit_address_stand_in',
      tapLeafScripts: [bytesToHex(leaf)],
    };
    expect(tapLeafOwnerAddress(input)).toBe(addr.address);

    const validation = validateSignInputs(
      { [addr.address!]: [0] },
      [addr.address!],
      1,
      [tapLeafOwnerAddress(input) ?? input.address]
    );
    expect(validation.valid).toBe(true);
  });

  it('resolves nothing for multiple leaves, no leaves, or a malformed tail', () => {
    const base = { index: 0, txid: '22'.repeat(32), vout: 0 };
    expect(tapLeafOwnerAddress({ ...base, tapLeafScripts: [bytesToHex(leaf), bytesToHex(leaf)] })).toBeUndefined();
    expect(tapLeafOwnerAddress(base)).toBeUndefined();
    // Ends in OP_CHECKSIG but the push before it is not a 32-byte key.
    expect(tapLeafOwnerAddress({ ...base, tapLeafScripts: ['00630368'.padEnd(70, '1') + 'ac'] })).toBeUndefined();
  });
});

describe('signPSBT taproot inscription shapes', () => {
  const privKey = TEST_PRIVATE_KEY;
  const internalKey = getPublicKey(hexToBytes(privKey), true).slice(1, 33);
  const addrP2tr = p2tr(internalKey, undefined, undefined, true);
  const outputKey = (Address().decode(addrP2tr.address!) as { type: 'tr'; pubkey: Uint8Array }).pubkey;

  // A minimal ord-shaped leaf ending in <output key> OP_CHECKSIG, as the launchpad emits.
  const leaf = new Uint8Array([
    0x00, 0x63, 0x03, 0x6f, 0x72, 0x64, 0x68, 0x20, ...outputKey, 0xac,
  ]);
  const commitP2tr = p2tr(taprootNumsKey(), { script: leaf, leafVersion: 0xc0 }, undefined, true);
  const shown = { shownEnvelopeLeaf: bytesToHex(leaf) };

  it('signs a commit funding input that carries no tapInternalKey', () => {
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('11'.repeat(32)),
      index: 0,
      witnessUtxo: { script: addrP2tr.script, amount: 100_000n },
      sighashType: SigHash.ALL,
    });
    tx.addOutputAddress(commitP2tr.address!, 60_000n);
    tx.addOutputAddress(addrP2tr.address!, 35_000n);

    const signed = signPSBT(bytesToHex(tx.toPSBT()), privKey, [0], AddressFormat.P2TR);

    const parsed = Transaction.fromPSBT(hexToBytes(signed));
    expect(parsed.getInput(0).tapKeySig).toBeDefined();
    // Finalizable straight to broadcastable bytes, as the site will do.
    parsed.finalize();
    expect(parsed.extract().length).toBeGreaterThan(0);
  });

  it('signs a reveal whose leaf names the tweaked output key', () => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('22'.repeat(32)),
      index: 0,
      witnessUtxo: { script: commitP2tr.script, amount: 60_000n },
      tapLeafScript: commitP2tr.tapLeafScript,
      sighashType: SigHash.ALL,
    });
    tx.addOutput({ script: hexToBytes('6a08434e545250525459'), amount: 0n });
    tx.addOutputAddress(addrP2tr.address!, 546n);

    // The leaf stands for one whose message the approval showed; without it the signer refuses.
    expect(() => signPSBT(bytesToHex(tx.toPSBT()), privKey, [0], AddressFormat.P2TR)).toThrow(/approval did not show/);
    const signed = signPSBT(bytesToHex(tx.toPSBT()), privKey, [0], AddressFormat.P2TR, undefined, true, shown);

    // Finalized with the options the launchpad's finalizeSignedPsbt uses — allowUnknownInputs is
    // what lets the finalizer assemble a witness for a leaf script it has no template for.
    const parsed = Transaction.fromPSBT(hexToBytes(signed), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    expect(parsed.getInput(0).tapScriptSig?.length).toBe(1);
    parsed.finalize();
    const raw = parsed.extract();
    // The finalized witness is the 3-element shape core requires: signature, leaf, control block.
    const reparsed = Transaction.fromRaw(raw, { allowUnknownOutputs: true, disableScriptCheck: true });
    expect(reparsed.getInput(0).finalScriptWitness?.length).toBe(3);
  });

  it('signs a reveal with no sighash in the request or the PSBT, with SIGHASH_DEFAULT', () => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('22'.repeat(32)),
      index: 0,
      witnessUtxo: { script: commitP2tr.script, amount: 60_000n },
      tapLeafScript: commitP2tr.tapLeafScript,
    });
    tx.addOutput({ script: hexToBytes('6a08434e545250525459'), amount: 0n });
    tx.addOutputAddress(addrP2tr.address!, 546n);

    const signed = Transaction.fromPSBT(hexToBytes(signPSBT(bytesToHex(tx.toPSBT()), privKey, [0], AddressFormat.P2TR,
      undefined, true, shown)), {
      allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true,
    });
    const [{ leafHash }, signature] = signed.getInput(0).tapScriptSig![0]!;
    expect(signature).toHaveLength(64);
    const message = signed.preimageWitnessV1(0, [commitP2tr.script], SigHash.DEFAULT, [60_000n], undefined, leaf, 0xc0);
    expect(leafHash).toBeDefined();
    expect(schnorr.verify(signature, message, outputKey)).toBe(true);
  });

  it('does not sign a foreign taproot input in best-effort mode', () => {
    const strangerScript = p2tr(
      hexToBytes('c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'),
      undefined, undefined, true
    );
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('33'.repeat(32)),
      index: 0,
      witnessUtxo: { script: strangerScript.script, amount: 100_000n },
      sighashType: SigHash.ALL,
    });
    tx.addOutputAddress(addrP2tr.address!, 90_000n);

    expect(() => signPSBT(bytesToHex(tx.toPSBT()), privKey, [], AddressFormat.P2TR)).toThrow(
      /No inputs could be signed/
    );
  });
});

describe('signPSBT', () => {
  it('resolves explicit, embedded, and default sighash values in signer order', () => {
    expect(resolvePsbtSighashType(0x81, 0x83)).toBe(0x81);
    expect(resolvePsbtSighashType(undefined, 0x83)).toBe(0x83);
    expect(resolvePsbtSighashType()).toBe(0x01);
  });
  it('defaults a Taproot input to SIGHASH_DEFAULT and every other input to ALL', () => {
    expect(resolvePsbtSighashType(undefined, undefined, true)).toBe(SigHash.DEFAULT);
    expect(resolvePsbtSighashType(undefined, undefined, false)).toBe(SigHash.ALL);
    // The default is only the last resort: an explicit or embedded type still wins.
    expect(resolvePsbtSighashType(SigHash.ALL, undefined, true)).toBe(SigHash.ALL);
    expect(resolvePsbtSighashType(undefined, SigHash.SINGLE_ANYONECANPAY, true)).toBe(SigHash.SINGLE_ANYONECANPAY);
    expect(resolvePsbtSighashType(SigHash.ALL_ANYONECANPAY, SigHash.ALL, true)).toBe(SigHash.ALL_ANYONECANPAY);
    expect(spendsTaprootOutput({ scriptType: 'p2tr' })).toBe(true);
    for (const scriptType of ['p2wpkh', 'p2pkh', 'p2sh', 'unknown', undefined]) {
      expect(spendsTaprootOutput({ scriptType })).toBe(false);
    }
    expect(spendsTaprootOutput(undefined)).toBe(false);
  });
  it('should sign a PSBT input', () => {
    const psbtHex = createTestPsbt();

    const signedPsbtHex = signPSBT(
      psbtHex,
      TEST_PRIVATE_KEY,
      [0],
      AddressFormat.P2WPKH
    );

    expect(signedPsbtHex).toBeDefined();
    expect(signedPsbtHex).not.toBe(psbtHex);

    // Parse the signed PSBT to verify it has signatures
    const tx = parsePSBT(signedPsbtHex);
    const input = tx.getInput(0);
    expect(input.partialSig).toBeDefined();
    expect(input.partialSig?.length).toBeGreaterThan(0);
  });

  it('should sign all inputs when no indices specified', () => {
    const psbtHex = createTestPsbt();

    const signedPsbtHex = signPSBT(
      psbtHex,
      TEST_PRIVATE_KEY,
      [], // empty = sign all
      AddressFormat.P2WPKH
    );

    const tx = parsePSBT(signedPsbtHex);
    const input = tx.getInput(0);
    expect(input.partialSig).toBeDefined();
  });

  it('signs the real cross-format move fixture with both owned keys', () => {
    const fixture = '70736274ff01009a0200000002dcdd8cd287d40de3d260ccfc5fa3008f14ff8f13fc840164715cbb2b925874190000000000ffffffff98f9e476f918cc143cf8a6bd09042d1f2ee7c46bfd29c906166613b2d9c516c90000000000ffffffff022202000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e75c12000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e70000000000010055020000000101010101010101010101010101010101010101010101010101010101010101010000000000ffffffff0122020000000000001976a914a3c6b1ee4a49d9f2af3b3802974744fba924164a88ac000000000001011f8813000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e7000000';
    const legacyKey = '07'.repeat(32);
    const segwitKey = '09'.repeat(32);

    const details = extractPsbtDetails(fixture);
    expect(details.inputs.map(input => input.value)).toEqual([546, 5000]);
    expect(details.inputs.map(input => input.address)).toEqual([
      '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
      'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
    ]);
    expect(details.fee).toBe(300);

    const legacySigned = signPSBT(fixture, legacyKey, [0], AddressFormat.P2PKH);
    const fullySigned = signPSBT(legacySigned, segwitKey, [1], AddressFormat.P2WPKH);
    const tx = parsePSBT(fullySigned);

    expect(tx.getInput(0).partialSig).toHaveLength(1);
    expect(tx.getInput(1).partialSig).toHaveLength(1);
  });

  it('signs one legacy and two SegWit inputs in the widest move fixture', () => {
    const fixture = '70736274ff0100c30200000003c3b06ae77edf2257a11304daa647b7ce6b90067ab7f826b56b4bdefbee80efd70000000000ffffffff617293be2b6167deb093829b9baac25555216b354542cc09e8b6898102bc49480000000000ffffffff7da32ac879b629c42dd63c60d330b4aa464ed7c0e1b59219dd38d3afe0a00b500000000000ffffffff022202000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e76009000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e70000000000010055020000000104040404040404040404040404040404040404040404040404040404040404040000000000ffffffff0122020000000000001976a914a3c6b1ee4a49d9f2af3b3802974744fba924164a88ac000000000001011fb004000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e70001011fdc05000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e7000000';
    const legacySigned = signPSBT(fixture, '07'.repeat(32), [0], AddressFormat.P2PKH);
    const fullySigned = signPSBT(legacySigned, '09'.repeat(32), [1, 2], AddressFormat.P2WPKH);
    const tx = parsePSBT(fullySigned);

    expect(tx.getInput(0).partialSig).toHaveLength(1);
    expect(tx.getInput(1).partialSig).toHaveLength(1);
    expect(tx.getInput(2).partialSig).toHaveLength(1);
  });

  it('sets SIGHASH_SINGLE|ANYONECANPAY on the listing fixture', () => {
    const fixture = '70736274ff010055020000000186eeddc08bc258a9dd8bdce62058d76b0355c2173ba744ce5c971d94ed1c43af0000000000ffffffff0190d00300000000001976a914a3c6b1ee4a49d9f2af3b3802974744fba924164a88ac0000000000010055020000000103030303030303030303030303030303030303030303030303030303030303030000000000ffffffff0122020000000000001976a914a3c6b1ee4a49d9f2af3b3802974744fba924164a88ac000000000000';
    const signed = signPSBT(fixture, '07'.repeat(32), [0], AddressFormat.P2PKH, [0x83]);
    const input = parsePSBT(signed).getInput(0);

    expect(input.sighashType).toBe(0x83);
    expect(input.partialSig).toHaveLength(1);
    expect(input.partialSig![0]![1].at(-1)).toBe(0x83);
  });

  it('should throw on invalid private key', () => {
    const psbtHex = createTestPsbt();

    expect(() => signPSBT(
      psbtHex,
      'invalid',
      [0],
      AddressFormat.P2WPKH
    )).toThrow();
  });

  it('rejects a PSBT-embedded SIGHASH_NONE with no explicit sighash', () => {
    // The bypass: no sighashTypes parameter, but the input embeds NONE (0x02)
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const payment = p2wpkh(getPublicKey(privateKeyBytes, true));
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: { script: payment.script, amount: BigInt(100000) },
      sighashType: 0x02,
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(90000));
    const psbtHex = bytesToHex(tx.toPSBT());

    expect(() => signPSBT(psbtHex, TEST_PRIVATE_KEY, [0], AddressFormat.P2WPKH))
      .toThrow(/unsupported sighash/i);
  });

  it('rejects an explicit bare SIGHASH_SINGLE (no ANYONECANPAY)', () => {
    const psbtHex = createTestPsbt();
    expect(() => signPSBT(psbtHex, TEST_PRIVATE_KEY, [0], AddressFormat.P2WPKH, [0x03]))
      .toThrow(/unsupported sighash/i);
  });

  it('best-effort skips a bad-sighash input instead of aborting the whole PSBT', () => {
    // Two inputs: index 0 signable with ALL, index 1 embeds NONE. In
    // best-effort mode (no explicit indices) the bad-sighash input must be
    // skipped, not abort signing of input 0.
    const payment = p2wpkh(getPublicKey(hexToBytes(TEST_PRIVATE_KEY), true));
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: { script: payment.script, amount: BigInt(100000) },
    });
    tx.addInput({
      txid: hexToBytes('1'.repeat(64)),
      index: 1,
      witnessUtxo: { script: payment.script, amount: BigInt(100000) },
      sighashType: 0x02,
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(150000));
    const psbtHex = bytesToHex(tx.toPSBT());

    const signed = signPSBT(psbtHex, TEST_PRIVATE_KEY, [], AddressFormat.P2WPKH);
    const result = parsePSBT(signed);
    expect(result.getInput(0).partialSig).toHaveLength(1);
    expect(result.getInput(1).partialSig ?? []).toHaveLength(0);
  });

  it('best-effort mode signs only the active address, not a paired same-key address', () => {
    // Counterwallet/Freewallet legacy and SegWit addresses are one key in two encodings, so the
    // active key CAN sign a paired UTXO. Signing those must go through signInputs (which gates on
    // paired-address permission); best-effort (no signInputs) must not. Here the active format is
    // P2WPKH and input#1 is a P2PKH output of the SAME key — without address scoping best-effort
    // would sign it, draining an address the approval screen never priced.
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);

    // A prior tx whose output 0 pays the paired P2PKH (legacy) address, used as nonWitnessUtxo so
    // the legacy input parses under allowLegacyWitnessUtxo:false.
    const prevTx = new Transaction({ allowUnknownOutputs: true });
    prevTx.addInput({ txid: hexToBytes('2'.repeat(64)), index: 0 });
    prevTx.addOutput({ script: p2pkh(pubkey).script, amount: BigInt(100000) });

    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: { script: p2wpkh(pubkey).script, amount: BigInt(100000) }, // active P2WPKH
    });
    tx.addInput({
      txid: prevTx.id,
      index: 0,
      nonWitnessUtxo: prevTx.toBytes(true, false), // paired P2PKH, same key
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(150000));
    const psbtHex = bytesToHex(tx.toPSBT());

    const signed = signPSBT(psbtHex, TEST_PRIVATE_KEY, [], AddressFormat.P2WPKH);
    const result = parsePSBT(signed);
    expect(result.getInput(0).partialSig).toHaveLength(1);        // active address: signed
    expect(result.getInput(1).partialSig ?? []).toHaveLength(0);  // paired address: skipped
  });

  it('refuses a legacy input backed only by a bare witnessUtxo', () => {
    // A P2PKH input with a witnessUtxo declaring an arbitrary amount but no
    // previous transaction — the forged-amount vector.
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const p2pkhScript = p2pkh(pubkey).script;
    const tx = new Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: { script: p2pkhScript, amount: BigInt(1000) },
    });
    tx.addOutputAddress('1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7', BigInt(500));
    const psbtHex = bytesToHex(tx.toPSBT());

    expect(() => signPSBT(psbtHex, TEST_PRIVATE_KEY, [0], AddressFormat.P2PKH)).toThrow();
  });
});

describe('finalizePSBT', () => {
  it('should finalize a signed PSBT', () => {
    const psbtHex = createTestPsbt();

    // Sign first
    const signedPsbtHex = signPSBT(
      psbtHex,
      TEST_PRIVATE_KEY,
      [0],
      AddressFormat.P2WPKH
    );

    // Then finalize
    const rawTxHex = finalizePSBT(signedPsbtHex);

    expect(rawTxHex).toBeDefined();
    expect(rawTxHex.length).toBeGreaterThan(0);
    // Raw tx should not start with PSBT magic bytes
    expect(rawTxHex.startsWith('70736274')).toBe(false);
  });

  it('should throw on unsigned PSBT', () => {
    const psbtHex = createTestPsbt();

    // Try to finalize without signing
    expect(() => finalizePSBT(psbtHex)).toThrow();
  });
});

describe('OP_RETURN data extraction', () => {
  it('should extract raw data without push opcode (direct push)', () => {
    // Create PSBT with OP_RETURN using direct push (data < 76 bytes)
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const payment = p2wpkh(pubkey);

    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: {
        script: payment.script,
        amount: BigInt(100000),
      },
    });

    // Counterparty-like data: "CNTRPRTY" (434e545250525459) + some payload
    const rawData = '434e545250525459' + '0a00000001deadbeef';
    const rawDataBytes = hexToBytes(rawData);

    // Create OP_RETURN script with direct push (6a + length byte + data)
    const opReturnScript = new Uint8Array([
      0x6a, // OP_RETURN
      rawDataBytes.length, // Direct push (length < 76)
      ...rawDataBytes
    ]);

    tx.addOutput({
      script: opReturnScript,
      amount: BigInt(0),
    });

    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(99000));

    const psbtHex = bytesToHex(tx.toPSBT());
    const details = extractPsbtDetails(psbtHex);

    const opReturnOutput = details.outputs.find(o => o.type === 'op_return');
    expect(opReturnOutput).toBeDefined();
    // Should extract ONLY the raw data, not the push opcode
    expect(opReturnOutput!.opReturnData).toBe(rawData);
  });

  it('should extract raw data from real Counterparty OP_RETURN script', () => {
    // Create a Counterparty-style OP_RETURN with 51 bytes of data
    // The push opcode 0x33 (51 decimal) should be stripped
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const payment = p2wpkh(pubkey);

    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: {
        script: payment.script,
        amount: BigInt(100000),
      },
    });

    // 51 bytes of data (Counterparty messages are typically this size)
    // Generate exactly 51 bytes (102 hex characters)
    const expectedData = 'aa'.repeat(51);
    const expectedDataBytes = hexToBytes(expectedData);

    // Create OP_RETURN script: 6a (OP_RETURN) + 33 (push 51 bytes) + data
    const opReturnScript = new Uint8Array([
      0x6a, // OP_RETURN
      0x33, // Push 51 bytes (0x33 = 51)
      ...expectedDataBytes
    ]);

    tx.addOutput({
      script: opReturnScript,
      amount: BigInt(0),
    });

    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(99000));

    const psbtHex = bytesToHex(tx.toPSBT());
    const details = extractPsbtDetails(psbtHex);

    const opReturnOutput = details.outputs.find(o => o.type === 'op_return');
    expect(opReturnOutput).toBeDefined();
    // Must extract only the data bytes, NOT the push opcode (33)
    expect(opReturnOutput!.opReturnData).toBe(expectedData);
    // Should NOT include the push opcode (0x33 = push 51 bytes)
    expect(opReturnOutput!.opReturnData?.startsWith('33')).toBe(false);
  });

  it('should handle OP_PUSHDATA1 (data >= 76 bytes)', () => {
    // OP_PUSHDATA1 uses 4c followed by 1-byte length
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const payment = p2wpkh(pubkey);

    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: {
        script: payment.script,
        amount: BigInt(100000),
      },
    });

    // Create 80 bytes of data (requires OP_PUSHDATA1)
    const rawData = 'aa'.repeat(80);
    const rawDataBytes = hexToBytes(rawData);

    // OP_RETURN + OP_PUSHDATA1 + length byte + data
    const opReturnScript = new Uint8Array([
      0x6a, // OP_RETURN
      0x4c, // OP_PUSHDATA1
      rawDataBytes.length, // 1-byte length (80)
      ...rawDataBytes
    ]);

    tx.addOutput({
      script: opReturnScript,
      amount: BigInt(0),
    });

    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(99000));

    const psbtHex = bytesToHex(tx.toPSBT());
    const details = extractPsbtDetails(psbtHex);

    const opReturnOutput = details.outputs.find(o => o.type === 'op_return');
    expect(opReturnOutput).toBeDefined();
    expect(opReturnOutput!.opReturnData).toBe(rawData);
  });
});

describe('Script type detection', () => {
  it('should detect different output types via extractPsbtDetails', () => {
    // Create PSBT with different output types
    const privateKeyBytes = hexToBytes(TEST_PRIVATE_KEY);
    const pubkey = getPublicKey(privateKeyBytes, true);
    const payment = p2wpkh(pubkey);

    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      witnessUtxo: {
        script: payment.script,
        amount: BigInt(500000),
      },
    });

    // P2WPKH output (bc1q...)
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(100000));

    // P2TR output (bc1p...)
    tx.addOutputAddress('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', BigInt(100000));

    // P2PKH output (1...)
    tx.addOutputAddress('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', BigInt(100000));

    // P2SH output (3...)
    tx.addOutputAddress('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', BigInt(100000));

    const psbtHex = bytesToHex(tx.toPSBT());
    const details = extractPsbtDetails(psbtHex);

    expect(details.outputs[0]!.type).toBe('p2wpkh');
    expect(details.outputs[1]!.type).toBe('p2tr');
    expect(details.outputs[2]!.type).toBe('p2pkh');
    expect(details.outputs[3]!.type).toBe('p2sh');
  });
});

describe('completePsbtWithInputValues', () => {
  it('should add witnessUtxo data to PSBT inputs', () => {
    // Create a PSBT WITHOUT witnessUtxo data
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
      // No witnessUtxo here - simulates what Counterparty API returns
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(50000));

    const incompletePsbt = bytesToHex(tx.toPSBT());

    // Verify input has no value initially
    const detailsBefore = extractPsbtDetails(incompletePsbt);
    expect(detailsBefore.inputs[0]!.value).toBeUndefined();

    // P2WPKH lock script for bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4
    // Format: OP_0 <20-byte-hash>
    const lockScript = '0014751e76e8199196d454941c45d1b3a323f1433bd6';

    // Complete the PSBT with input values
    const completedPsbt = completePsbtWithInputValues(
      incompletePsbt,
      [100000], // input value in satoshis
      [lockScript]
    );

    // Verify input now has value
    const detailsAfter = extractPsbtDetails(completedPsbt);
    expect(detailsAfter.inputs[0]!.value).toBe(100000);
    expect(detailsAfter.totalInputValue).toBe(100000);
    expect(detailsAfter.fee).toBe(50000); // 100000 - 50000
  });

  it('should handle multiple inputs', () => {
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
    });
    tx.addInput({
      txid: hexToBytes('1'.repeat(64)),
      index: 1,
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(150000));

    const incompletePsbt = bytesToHex(tx.toPSBT());
    const lockScript = '0014751e76e8199196d454941c45d1b3a323f1433bd6';

    const completedPsbt = completePsbtWithInputValues(
      incompletePsbt,
      [100000, 80000], // two input values
      [lockScript, lockScript] // same script for both (same address)
    );

    const details = extractPsbtDetails(completedPsbt);
    expect(details.inputs[0]!.value).toBe(100000);
    expect(details.inputs[1]!.value).toBe(80000);
    expect(details.totalInputValue).toBe(180000);
    expect(details.fee).toBe(30000); // 180000 - 150000
  });

  it('should accept base64 PSBT input', () => {
    // Use the real base64 PSBT from Counterparty
    // This PSBT has 1 input
    const lockScript = '001488d5085ab9b85ca7da5d6a058ee663788aecaf76';

    const completedPsbt = completePsbtWithInputValues(
      REAL_BASE64_PSBT,
      [10000],
      [lockScript]
    );

    const details = extractPsbtDetails(completedPsbt);
    expect(details.inputs[0]!.value).toBe(10000);
    expect(details.totalInputValue).toBe(10000);
  });

  it('should throw if input values count mismatches', () => {
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(50000));

    const psbt = bytesToHex(tx.toPSBT());
    const lockScript = '0014751e76e8199196d454941c45d1b3a323f1433bd6';

    expect(() => completePsbtWithInputValues(
      psbt,
      [100000, 50000], // 2 values but only 1 input
      [lockScript]
    )).toThrow(/doesn't match/);
  });

  it('should throw if lock scripts count mismatches', () => {
    const tx = new Transaction();
    tx.addInput({
      txid: hexToBytes('0'.repeat(64)),
      index: 0,
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', BigInt(50000));

    const psbt = bytesToHex(tx.toPSBT());
    const lockScript = '0014751e76e8199196d454941c45d1b3a323f1433bd6';

    expect(() => completePsbtWithInputValues(
      psbt,
      [100000],
      [lockScript, lockScript] // 2 scripts but only 1 input
    )).toThrow(/doesn't match/);
  });
});

describe('committedOutputIndices', () => {
  const ALL = 0x01;
  const SINGLE_ACP = 0x83;      // marketplace listings
  const ALL_ACP = 0x81;
  const NONE = 0x02;
  const DEFAULT = 0x00;         // taproot key-path, ALL semantics

  it('reports every output committed when nothing is being signed', () => {
    expect(committedOutputIndices([], 3)).toBeNull();
  });

  it('reports every output committed under SIGHASH_ALL', () => {
    expect(committedOutputIndices([{ index: 0, sighashType: ALL }], 3)).toBeNull();
  });

  it('reports every output committed under taproot DEFAULT', () => {
    expect(committedOutputIndices([{ index: 0, sighashType: DEFAULT }], 3)).toBeNull();
  });

  it('reports every output committed under ALL|ANYONECANPAY', () => {
    // ANYONECANPAY frees the inputs; the outputs stay covered.
    expect(committedOutputIndices([{ index: 1, sighashType: ALL_ACP }], 3)).toBeNull();
  });

  it('commits only to the matching index under SINGLE|ANYONECANPAY', () => {
    const committed = committedOutputIndices([{ index: 0, sighashType: SINGLE_ACP }], 3);
    expect(committed).toEqual(new Set([0]));
  });

  it('guarantees nothing when two SINGLE inputs cover different outputs', () => {
    // Either input can be kept while the other is dropped, so neither output is assured: keeping
    // only input 2 leaves output 0 free, and vice versa.
    const committed = committedOutputIndices(
      [{ index: 0, sighashType: SINGLE_ACP }, { index: 2, sighashType: SINGLE_ACP }],
      4
    );
    expect(committed).toEqual(new Set());
  });

  it('ignores a SINGLE input with no output at its index', () => {
    // No output at that index, so that signature pins nothing.
    expect(committedOutputIndices([{ index: 5, sighashType: SINGLE_ACP }], 2)).toEqual(new Set());
  });

  it('commits to nothing under SIGHASH_NONE', () => {
    expect(committedOutputIndices([{ index: 0, sighashType: NONE }], 3)).toEqual(new Set());
  });

  it('does not let a SIGHASH_ALL input pin outputs a detachable input leaves free', () => {
    // The ALL signature only constrains transactions containing its own input. Dropping that
    // input discards the signature with it, leaving the SINGLE|ANYONECANPAY input to be lifted
    // into a transaction where only the output at its index is covered.
    const committed = committedOutputIndices(
      [{ index: 0, sighashType: SINGLE_ACP }, { index: 1, sighashType: ALL }],
      4
    );
    expect(committed).toEqual(new Set([0]));
  });

  it('does not let a SIGHASH_ALL input pin outputs when it is signed first', () => {
    // The verdict must not depend on the order inputs appear in.
    const committed = committedOutputIndices(
      [{ index: 0, sighashType: ALL }, { index: 1, sighashType: SINGLE_ACP }],
      3
    );
    expect(committed).toEqual(new Set([1]));
  });

  it('does not let an ALL|ANYONECANPAY input pin outputs a SINGLE input leaves free', () => {
    // ALL|ANYONECANPAY covers every output but can itself be dropped, so it cannot vouch for
    // outputs that the cheaper SINGLE signature leaves open.
    const committed = committedOutputIndices(
      [{ index: 0, sighashType: ALL_ACP }, { index: 1, sighashType: SINGLE_ACP }],
      3
    );
    expect(committed).toEqual(new Set([1]));
  });

  it('guarantees nothing when a detachable SINGLE input has no output at its index', () => {
    // That signature covers no output at all, so keeping only it leaves every output free.
    const committed = committedOutputIndices(
      [{ index: 0, sighashType: ALL_ACP }, { index: 3, sighashType: SINGLE_ACP }],
      3
    );
    expect(committed).toEqual(new Set());
  });

  it('keeps the whole set pinned when every input commits to all outputs', () => {
    expect(
      committedOutputIndices(
        [{ index: 0, sighashType: ALL }, { index: 1, sighashType: ALL }],
        3
      )
    ).toBeNull();
    expect(
      committedOutputIndices(
        [{ index: 0, sighashType: ALL_ACP }, { index: 1, sighashType: ALL_ACP }],
        3
      )
    ).toBeNull();
  });
});

describe('unfunded PSBTs', () => {
  it('reports no fee for a listing whose outputs exceed its inputs', () => {
    const pub = getPublicKey(hexToBytes(TEST_PRIVATE_KEY), true);
    const payment = p2wpkh(pub);
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
    // A seller's dust UTXO offered against an asking price the buyer has yet to fund.
    tx.addInput({
      txid: hexToBytes('11'.repeat(32)),
      index: 0,
      witnessUtxo: { script: payment.script, amount: 546n },
    });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 10_000_000n);

    const details = extractPsbtDetails(bytesToHex(tx.toPSBT()));

    expect(details.unfunded).toBe(true);
    expect(details.fee).toBe(0);
  });

  it('reports a real fee once the inputs cover the outputs', () => {
    const details = extractPsbtDetails(createTestPsbt());

    expect(details.unfunded).toBe(false);
    expect(details.fee).toBe(1000);
  });
});

describe('signPSBT with no sighash in the request or the PSBT', () => {
  const privKey = TEST_PRIVATE_KEY;
  const internalKey = getPublicKey(hexToBytes(privKey), true).slice(1, 33);
  const ownP2tr = p2tr(internalKey, undefined, undefined, true);
  const outputKey = ownP2tr.script.slice(2);

  /** Two key-path inputs of the signer's own address, BIP 371 style: no PSBT_IN_SIGHASH_TYPE. */
  function taprootPsbt() {
    const tx = new Transaction();
    for (const index of [0, 1]) {
      tx.addInput({
        txid: hexToBytes('44'.repeat(32)), index,
        witnessUtxo: { script: ownP2tr.script, amount: 50_000n },
      });
    }
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 99_000n);
    return tx;
  }

  it.each([
    ['explicit indices', [0, 1]],
    ['best effort', []],
  ])('signs a Taproot key-path input with SIGHASH_DEFAULT (%s)', (_label, indices) => {
    const unsigned = taprootPsbt();
    const signed = Transaction.fromPSBT(hexToBytes(signPSBT(bytesToHex(unsigned.toPSBT()), privKey, indices, AddressFormat.P2TR)));
    const scripts = [ownP2tr.script, ownP2tr.script];
    const amounts = [50_000n, 50_000n];
    for (const index of [0, 1]) {
      const input = signed.getInput(index);
      // BIP 341: a 64-byte signature is SIGHASH_DEFAULT; no sighash field is written into the PSBT.
      expect(input.tapKeySig).toHaveLength(64);
      expect(input.sighashType).toBeUndefined();
      const message = signed.preimageWitnessV1(index, scripts, SigHash.DEFAULT, amounts);
      expect(schnorr.verify(input.tapKeySig!, message, outputKey)).toBe(true);
    }
    signed.finalize();
  });

  it('still signs a P2WPKH input with SIGHASH_ALL', () => {
    const pub = getPublicKey(hexToBytes(privKey), true);
    const tx = new Transaction();
    tx.addInput({ txid: hexToBytes('55'.repeat(32)), index: 0, witnessUtxo: { script: p2wpkh(pub).script, amount: 50_000n } });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 49_000n);
    const signed = Transaction.fromPSBT(hexToBytes(signPSBT(bytesToHex(tx.toPSBT()), privKey, [0], AddressFormat.P2WPKH)));
    const [, signature] = signed.getInput(0).partialSig![0]!;
    expect(signature.at(-1)).toBe(SigHash.ALL);
    expect(signed.getInput(0).sighashType).toBeUndefined();
  });
});

describe('signPSBT with an uncompressed key', () => {
  const privKey = TEST_PRIVATE_KEY;
  const uncompressed = getPublicKey(hexToBytes(privKey), false);
  const compressed = getPublicKey(hexToBytes(privKey), true);
  const ownP2pkh = p2pkh(uncompressed);
  type PsbtOptions = { witnessOnly?: boolean };

  /** A parent paying `script` twice, and a PSBT spending both outputs with the full parent attached. */
  function legacyPsbt(script: Uint8Array, { witnessOnly = false }: PsbtOptions = {}): string {
    const parent = new Transaction({ allowUnknownOutputs: true });
    parent.addInput({ txid: hexToBytes('66'.repeat(32)), index: 0 });
    parent.addOutput({ script, amount: 60_000n });
    parent.addOutput({ script, amount: 40_000n });
    const tx = new Transaction({ allowLegacyWitnessUtxo: true });
    for (const index of [0, 1]) {
      tx.addInput({
        txid: parent.id, index,
        ...(witnessOnly
          ? { witnessUtxo: { script, amount: index === 0 ? 60_000n : 40_000n } }
          : { nonWitnessUtxo: parent.unsignedTx }),
      });
    }
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 99_000n);
    return bytesToHex(tx.toPSBT());
  }

  it.each([
    ['explicit indices', [0, 1]],
    ['best effort', []],
  ])('signs its own P2PKH inputs with the uncompressed public key (%s)', (_label, indices) => {
    const signed = Transaction.fromPSBT(hexToBytes(
      signPSBT(legacyPsbt(ownP2pkh.script), privKey, indices, AddressFormat.P2PKH, undefined, false),
    ));
    for (const index of [0, 1]) {
      const [pubkey, signature] = signed.getInput(index).partialSig![0]!;
      expect(pubkey).toStrictEqual(uncompressed);
      expect(signature.at(-1)).toBe(SigHash.ALL);
      const digest = (signed as unknown as { preimageLegacy: (i: number, s: Uint8Array, h: number) => Uint8Array })
        .preimageLegacy(index, ownP2pkh.script, SigHash.ALL);
      expect(verifyEcdsa(derToCompact(signature.slice(0, -1)), digest, uncompressed, { prehash: false })).toBe(true);
    }
    signed.finalize();
  });

  it('signs a requested SINGLE|ANYONECANPAY and writes it into the input', () => {
    const signed = Transaction.fromPSBT(hexToBytes(signPSBT(
      legacyPsbt(ownP2pkh.script), privKey, [0], AddressFormat.P2PKH, [SigHash.SINGLE_ANYONECANPAY], false,
    )));
    expect(signed.getInput(0).sighashType).toBe(SigHash.SINGLE_ANYONECANPAY);
    expect(signed.getInput(0).partialSig![0]![1].at(-1)).toBe(SigHash.SINGLE_ANYONECANPAY);
    expect(signed.getInput(1).partialSig).toBeUndefined();
  });

  it('refuses what the compressed signer refuses on a legacy input', () => {
    // SIGHASH_DEFAULT is Taproot-only.
    expect(() => signPSBT(legacyPsbt(ownP2pkh.script), privKey, [0], AddressFormat.P2PKH, [SigHash.DEFAULT], false))
      .toThrow(/not allowed sigHash/);
    // A legacy input must carry its full previous transaction.
    expect(() => signPSBT(legacyPsbt(ownP2pkh.script, { witnessOnly: true }), privKey, [0], AddressFormat.P2PKH, undefined, false))
      .toThrow(/legacy input without nonWitnessUtxo/);
    // SINGLE needs an output at its own index; input 1 has none.
    expect(() => signPSBT(legacyPsbt(ownP2pkh.script), privKey, [1], AddressFormat.P2PKH, [SigHash.ALL, SigHash.SINGLE_ANYONECANPAY], false))
      .toThrow(/no output with corresponding index=1/);
  });

  it('signs nothing but the P2PKH output of its own uncompressed key', () => {
    // The same key's compressed P2PKH and P2WPKH outputs are addresses this wallet does not own.
    for (const script of [p2pkh(compressed).script, p2wpkh(compressed).script]) {
      expect(() => signPSBT(legacyPsbt(script), privKey, [0], AddressFormat.P2PKH, undefined, false)).toThrow(/doesn't have pubKey/);
      expect(() => signPSBT(legacyPsbt(script), privKey, [], AddressFormat.P2PKH, undefined, false)).toThrow(/No inputs could be signed/);
    }
    // An uncompressed key has no SegWit or Taproot address, so any other format is refused outright.
    expect(() => signPSBT(legacyPsbt(ownP2pkh.script), privKey, [0], AddressFormat.P2WPKH, undefined, false))
      .toThrow('An uncompressed key can sign only P2PKH inputs');
  });

  it('leaves a compressed key signing exactly as before', () => {
    const psbt = legacyPsbt(p2pkh(compressed).script);
    expect(signPSBT(psbt, privKey, [0, 1], AddressFormat.P2PKH, undefined, true))
      .toBe(signPSBT(psbt, privKey, [0, 1], AddressFormat.P2PKH));
  });
});

describe('decoding scripts and amounts strictly', () => {
  function psbtWithOutput(script: Uint8Array, inputAmount = 100000n): string {
    const pubkey = getPublicKey(hexToBytes(TEST_PRIVATE_KEY), true);
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(1), index: 0, witnessUtxo: { script: p2wpkh(pubkey).script, amount: inputAmount } });
    tx.addOutput({ script, amount: 0n });
    return bytesToHex(tx.toPSBT());
  }

  it('types a script by its whole shape, not just its ends', () => {
    expect(getScriptType('76a914' + '11'.repeat(20) + '88ac')).toBe('p2pkh');
    expect(getScriptType('76a914' + '11'.repeat(21) + '88ac')).toBe('unknown');
    expect(getScriptType('a914' + '22'.repeat(20) + '87')).toBe('p2sh');
    expect(getScriptType('a914' + '22'.repeat(20) + '0087')).toBe('unknown');
  });

  it('reads only the pushed bytes as OP_RETURN data, not what follows them', () => {
    const data = hexToBytes('434e545250525459' + '00'.repeat(4));
    const trailing = new Uint8Array([0x6a, data.length, ...data, 0x51, 0x52]);

    const output = extractPsbtDetails(psbtWithOutput(trailing)).outputs[0]!;
    expect(output.type).toBe('op_return');
    expect(output.opReturnData).toBe(bytesToHex(data));
  });

  it('treats an input amount no output can hold as unknown', () => {
    const details = extractPsbtDetails(psbtWithOutput(new Uint8Array([0x6a, 0x00]), 2n ** 60n));
    expect(details.inputs[0]!.value).toBeUndefined();
  });
});
