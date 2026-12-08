/**
 * PSBT (Partially Signed Bitcoin Transaction) utilities
 *
 * Pure Bitcoin PSBT operations - parsing, signing, and finalizing.
 * For Counterparty message decoding, see counterparty/transaction.ts
 */

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { Address, getInputType, p2wpkh, Script, SigHash, Transaction } from '@scure/btc-signer';
import { hash160, taprootTweakPrivKey, taprootTweakPubkey } from '@scure/btc-signer/utils.js';
import { decodeAddressFromScript, encodeAddress, normalizeAddressForComparison } from '@/core/bitcoin/address';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import { signInputWithUncompressedKey } from '@/core/bitcoin/uncompressedSigner';
import { SigningError, ValidationError } from '@/core/errors';
import { toSafeInteger } from '@/core/numeric';

export const MAX_PSBT_BYTES = 2_000_000;
export const MAX_PSBT_INPUTS = 1_000;
export const MAX_PSBT_OUTPUTS = 1_000;

/**
 * Branded PSBT hex whose prevouts have been independently verified against their real parent
 * transactions by `verifyPsbtPrevouts`. Production signing entrypoints require this brand so
 * unverified site/API PSBT bytes cannot reach `signVerifiedPSBT` at compile time.
 */
export type VerifiedPsbtHex = string & { readonly __brand: 'VerifiedPsbtHex' };
const MAX_PSBT_BASE64_LENGTH = Math.ceil(MAX_PSBT_BYTES / 3) * 4 + 4;
const MAX_TAPLEAVES_PER_INPUT = 128;
const MAX_PSBT_SCRIPT_BYTES = 10_000;
// BIP342 removes the legacy script-size cap. Bound Taproot leaf parsing by the
// standard transaction weight ceiling; the total PSBT byte limit also applies.
// This is a resource bound, not a check of the completed transaction's weight.
const MAX_PSBT_TAPSCRIPT_BYTES = 400_000;

function assertPsbtEncodedSize(length: number, encoding: 'hex' | 'base64'): void {
  const tooLarge = encoding === 'hex'
    ? length > MAX_PSBT_BYTES * 2
    : length > MAX_PSBT_BASE64_LENGTH;
  if (tooLarge) {
    throw new ValidationError(
      'INVALID_PSBT',
      `PSBT exceeds the ${MAX_PSBT_BYTES}-byte parsing limit`,
    );
  }
}

/**
 * Resolve the exact sighash the signer will use for one PSBT input: the request's explicit entry,
 * then the type embedded in the PSBT input, then the input's own default. An input spending a
 * Taproot output defaults to SIGHASH_DEFAULT (0x00): BIP 341 makes it the implied type, BIP 371
 * PSBTs leave the field out for it, and the signer refuses to sign such an input with ALL. Every
 * other input defaults to SIGHASH_ALL. Both commit to every input and every output.
 */
export function resolvePsbtSighashType(
  explicitSighashType?: number,
  embeddedSighashType?: number,
  spendsTaproot = false,
): number {
  return explicitSighashType ?? embeddedSighashType ?? (spendsTaproot ? SigHash.DEFAULT : SigHash.ALL);
}

/** Whether a decoded PSBT input spends a Taproot output, which sets its default sighash. */
export const spendsTaprootOutput = (input?: { scriptType?: string }): boolean => input?.scriptType === 'p2tr';

/** The sighash type without its ANYONECANPAY bit: DEFAULT, ALL, NONE or SINGLE. */
export const sighashBase = (sighashType: number): number => sighashType & 0x1f;

/**
 * Sighash flags a dApp PSBT signing request may use. Excludes SIGHASH_NONE
 * (commits to no outputs) and bare SIGHASH_SINGLE without ANYONECANPAY, so a
 * PSBT-embedded sighash cannot obtain a signature over outputs the approval
 * screen did not reflect.
 */
export const ALLOWED_PSBT_SIGHASH_TYPES: ReadonlySet<number> = new Set([
  SigHash.DEFAULT,               // 0x00 (taproot key-path)
  SigHash.ALL,                   // 0x01
  SigHash.ALL_ANYONECANPAY,      // 0x81
  SigHash.SINGLE_ANYONECANPAY,   // 0x83 (marketplace listings)
]);

/**
 * Which output indices a set of signatures commits to. `null` means every output is committed, so
 * the outputs cannot change without invalidating a signature.
 *
 * A signature binds only transactions that contain its own input. Without ANYONECANPAY it commits
 * to the whole input set, so the reviewed transaction is the only broadcastable one. ANYONECANPAY
 * lifts that restriction: such an input can be moved into a transaction built by whoever holds the
 * PSBT, and the signatures left behind go with their inputs.
 *
 * Any one detachable input can therefore be kept while the rest are dropped, so only the outputs
 * every detachable input covers on its own are guaranteed. SINGLE|ANYONECANPAY covers the output
 * sharing its input's index and nothing when there is no such output; ALL|ANYONECANPAY covers
 * every output.
 */
export function committedOutputIndices(
  signedInputs: Array<{ index: number; sighashType: number }>,
  outputCount: number
): Set<number> | null {
  if (signedInputs.length === 0) return null;

  const isDetachable = (sighashType: number) => (sighashType & 0x80) !== 0;
  const commitsToEveryOutput = (sighashType: number) => {
    const base = sighashBase(sighashType);
    return base === SigHash.DEFAULT || base === SigHash.ALL;
  };

  /** Outputs one signature covers alone: SINGLE takes the output at its index, NONE takes none. */
  const ownCommitment = ({ index, sighashType }: { index: number; sighashType: number }) =>
    sighashBase(sighashType) === SigHash.SINGLE && index < outputCount
      ? new Set([index])
      : new Set<number>();

  const detachable = signedInputs.filter(({ sighashType }) => isDetachable(sighashType));

  // With nothing detachable the whole input set has to be kept, so every signature keeps binding
  // and their commitments combine.
  if (detachable.length === 0) {
    if (signedInputs.some(({ sighashType }) => commitsToEveryOutput(sighashType))) return null;
    const committed = new Set<number>();
    for (const signedInput of signedInputs) {
      for (const index of ownCommitment(signedInput)) committed.add(index);
    }
    return committed;
  }

  // Only what every detachable input covers survives. An ALL|ANYONECANPAY input covers every
  // output, so it constrains nothing; when every detachable input is of that kind, the whole
  // output set is committed.
  const constraining = detachable.filter(({ sighashType }) => !commitsToEveryOutput(sighashType));
  if (constraining.length === 0) return null;
  return constraining
    .map(ownCommitment)
    .reduce((intersection, own) => new Set([...intersection].filter((index) => own.has(index))));
}

/**
 * Normalize PSBT string to hex format.
 *
 * PSBTs can be provided in either hex or base64 format:
 * - Hex: starts with "70736274" (ASCII "psbt")
 * - Base64: starts with "cHNidP" (base64 of "psbt")
 *
 * The Counterparty API returns PSBTs in base64 format, while our internal
 * functions expect hex. This normalizes to hex.
 *
 * @param psbt - PSBT in either hex or base64 format
 * @returns PSBT in hex format
 */
export function normalizePsbtToHex(psbt: string): string {
  if (!psbt || typeof psbt !== 'string') {
    throw new ValidationError('INVALID_PSBT', 'PSBT must be a non-empty string');
  }

  // Check if it's already hex (starts with PSBT magic bytes in hex)
  // PSBT magic: 0x70736274 = "psbt" in ASCII
  if (psbt.startsWith('70736274')) {
    assertPsbtEncodedSize(psbt.length, 'hex');
    return psbt;
  }

  // Check if it looks like base64 (PSBT magic in base64 is "cHNidP")
  if (psbt.startsWith('cHNidP')) {
    try {
      assertPsbtEncodedSize(psbt.length, 'base64');
      // Decode base64 to bytes, then convert to hex
      const binary = atob(psbt);
      assertPsbtEncodedSize(binary.length * 2, 'hex');
      let hex = '';
      for (let i = 0; i < binary.length; i++) {
        hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      throw new ValidationError('INVALID_PSBT', 'Failed to decode base64 PSBT');
    }
  }

  // Try to determine format by checking if it's valid hex with PSBT magic
  if (/^[0-9a-fA-F]*$/.test(psbt) && psbt.length % 2 === 0) {
    assertPsbtEncodedSize(psbt.length, 'hex');
    const lowercased = psbt.toLowerCase();
    // Must start with PSBT magic bytes
    if (lowercased.startsWith('70736274')) {
      return lowercased;
    }
    // Valid hex but not a PSBT - fall through to error
  }

  // Last resort: try base64 decode
  try {
    assertPsbtEncodedSize(psbt.length, 'base64');
    const binary = atob(psbt);
    assertPsbtEncodedSize(binary.length * 2, 'hex');
    let hex = '';
    for (let i = 0; i < binary.length; i++) {
      hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
    }
    // Verify it starts with PSBT magic
    if (hex.startsWith('70736274')) {
      return hex;
    }
  } catch {
    // Not valid base64
  }

  throw new ValidationError('INVALID_PSBT', 'PSBT must be in hex or base64 format');
}

/**
 * Decoded output from a transaction
 */
export interface DecodedOutput {
  index: number;
  value: number;           // in satoshis
  address?: string;
  type: 'p2pkh' | 'p2wpkh' | 'p2sh' | 'p2tr' | 'op_return' | 'unknown';
  script: string;          // hex
  /** For OP_RETURN outputs, the data payload (without opcode) */
  opReturnData?: string;
}

/**
 * Decoded input from a transaction
 */
export interface DecodedInput {
  index: number;
  txid: string;
  vout: number;
  sequence?: number;
  address?: string;
  value?: number;          // in satoshis, if known from witnessUtxo
  /** Script type of the output this input spends, from the embedded prevout; sizes its signature. */
  scriptType?: DecodedOutput['type'];
  sighashType?: number;    // sighash type from PSBT input (e.g. 0x83 for SINGLE|ANYONECANPAY)
  /** Existing signature/finalization material, used to prove marketplace placeholder slots empty. */
  hasSignatures?: boolean;
  /**
   * Tapleaf scripts this input would reveal, hex, leaf-version byte stripped. An inscription
   * reveal carries its ord envelope — and therefore its Counterparty message — here rather than
   * in any output, so approval-side decoding needs the leaves the signature will commit to.
   */
  tapLeafScripts?: string[];
}

/**
 * Basic PSBT details extracted via pure Bitcoin parsing
 */
export interface PsbtDetails {
  /** Unsigned transaction id computed locally from the PSBT transaction bytes. */
  transactionId: string;
  /** Bitcoin transaction version committed to by the PSBT. */
  transactionVersion: number;
  /** Bitcoin transaction locktime committed to by the PSBT. */
  lockTime: number;
  /** Raw transaction hex (if extractable) */
  rawTxHex: string;
  inputs: DecodedInput[];
  outputs: DecodedOutput[];
  /** Total input value from embedded witness or non-witness prevout data */
  totalInputValue: number;
  /** Total output value */
  totalOutputValue: number;
  /** Calculated fee (inputs - outputs), 0 if input values are unknown or the outputs exceed them */
  fee: number;
  /**
   * Outputs exceed inputs, so `fee` is not yet knowable. Normal for a marketplace listing, where the
   * counterparty supplies the funding inputs.
   */
  unfunded: boolean;
  /** True if any output contains OP_RETURN */
  hasOpReturn: boolean;
}

/**
 * Sign PSBT request parameters
 */
export interface SignPsbtParams {
  /** PSBT in hex format */
  hex: string;
  /**
   * Optional: Map of address → input indices to sign
   * If omitted, wallet will sign all inputs it can (has private key for)
   */
  signInputs?: Record<string, number[]>;
  /**
   * Optional: Sighash types per input index
   * For atomic swaps, use SIGHASH_ALL | SIGHASH_ANYONECANPAY (0x81)
   * Default: SIGHASH_ALL (0x01) for all inputs
   */
  sighashTypes?: number[];
}

function assertPsbtComplexity(transaction: Transaction): void {
  if (transaction.inputsLength > MAX_PSBT_INPUTS) {
    throw new Error(`PSBT has too many inputs (${transaction.inputsLength}; maximum ${MAX_PSBT_INPUTS})`);
  }
  if (transaction.outputsLength > MAX_PSBT_OUTPUTS) {
    throw new Error(`PSBT has too many outputs (${transaction.outputsLength}; maximum ${MAX_PSBT_OUTPUTS})`);
  }
  for (let index = 0; index < transaction.inputsLength; index += 1) {
    const input = transaction.getInput(index);
    if ((input.tapLeafScript?.length ?? 0) > MAX_TAPLEAVES_PER_INPUT) {
      throw new Error(`PSBT input ${index} has too many Taproot leaves`);
    }
    const scripts = [
      input.redeemScript,
      input.witnessScript,
    ];
    if (scripts.some((script) => (script?.length ?? 0) > MAX_PSBT_SCRIPT_BYTES)) {
      throw new Error(`PSBT input ${index} contains an oversized script`);
    }
    // PSBT tapLeafScript values append one leaf-version byte to the script.
    if (input.tapLeafScript?.some(([, script]) => script.length > MAX_PSBT_TAPSCRIPT_BYTES + 1)) {
      throw new Error(`PSBT input ${index} contains an oversized Taproot script`);
    }
  }
}

/**
 * Parse a PSBT string and return Transaction object.
 * Accepts both hex and base64 formats - normalizes internally.
 *
 * @param psbt - PSBT in hex or base64 format
 * @returns Parsed Transaction object
 */
export function parsePSBT(psbt: string): Transaction {
  try {
    // Normalize to hex (handles both hex and base64 input)
    const psbtHex = normalizePsbtToHex(psbt);
    const psbtBytes = hexToBytes(psbtHex);
    const transaction = Transaction.fromPSBT(psbtBytes, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      allowLegacyWitnessUtxo: true,
      // BIP370 treats an absent transaction-modifiable field as immutable. Do not inherit the
      // library's legacy compatibility mode when a website supplies a new PSBTv2.
      allowMissingTxModifiable: false,
      // A website controls these bytes. Keep redeem/witness wrapper and Taproot commitment
      // validation enabled, and do not return opaque fingerprinting/exfiltration fields.
      unknown: 'strip',
      proprietary: 'strip',
    });
    assertPsbtComplexity(transaction);
    return transaction;
  } catch (err) {
    throw new ValidationError(
      'INVALID_TRANSACTION',
      `Failed to parse PSBT: ${err instanceof Error ? err.message : 'Unknown error'}`
    );
  }
}

/**
 * Determine output script type from script hex
 */
export function getScriptType(scriptHex: string): DecodedOutput['type'] {
  if (scriptHex.startsWith('6a')) {
    return 'op_return';
  } else if (scriptHex.startsWith('76a914') && scriptHex.endsWith('88ac')) {
    return 'p2pkh';
  } else if (scriptHex.startsWith('0014') && scriptHex.length === 44) {
    return 'p2wpkh';
  } else if (scriptHex.startsWith('a914') && scriptHex.endsWith('87')) {
    return 'p2sh';
  } else if (scriptHex.startsWith('5120') && scriptHex.length === 68) {
    return 'p2tr';
  }
  return 'unknown';
}

/**
 * Extract raw data from an OP_RETURN script.
 *
 * OP_RETURN scripts have the structure:
 *   6a [push_opcode] [data]
 *
 * Where push_opcode can be:
 *   - 0x01-0x4b: Direct push (opcode IS the length)
 *   - 0x4c (OP_PUSHDATA1): Next 1 byte is length
 *   - 0x4d (OP_PUSHDATA2): Next 2 bytes are length (little-endian)
 *   - 0x4e (OP_PUSHDATA4): Next 4 bytes are length (little-endian)
 *
 * This function strips the OP_RETURN opcode and push operation,
 * returning only the raw data bytes.
 *
 * @param scriptHex - Full OP_RETURN script in hex (starting with 6a)
 * @returns Raw data bytes in hex (without opcodes)
 */
function extractOpReturnData(scriptHex: string): string {
  // Remove OP_RETURN opcode (6a)
  const afterOpReturn = scriptHex.slice(2);

  if (afterOpReturn.length < 2) {
    return '';
  }

  // Parse the push opcode
  const pushOpcode = parseInt(afterOpReturn.slice(0, 2), 16);

  if (pushOpcode >= 0x01 && pushOpcode <= 0x4b) {
    // Direct push: opcode IS the length, data follows immediately
    return afterOpReturn.slice(2);
  } else if (pushOpcode === 0x4c) {
    // OP_PUSHDATA1: next 1 byte is length, then data
    return afterOpReturn.slice(4); // Skip 4c + 1 byte length
  } else if (pushOpcode === 0x4d) {
    // OP_PUSHDATA2: next 2 bytes are length (little-endian), then data
    return afterOpReturn.slice(6); // Skip 4d + 2 byte length
  } else if (pushOpcode === 0x4e) {
    // OP_PUSHDATA4: next 4 bytes are length (little-endian), then data
    return afterOpReturn.slice(10); // Skip 4e + 4 byte length
  }

  // Unknown format - return as-is (shouldn't happen for valid scripts)
  return afterOpReturn;
}

/**
 * Extract details from a PSBT using pure Bitcoin parsing
 * Does not call any external APIs - just parses the PSBT structure
 */
export function extractPsbtDetails(psbtHex: string): PsbtDetails {
  const tx = parsePSBT(psbtHex);

  // Try to extract raw tx hex
  let rawTxHex = '';
  try {
    rawTxHex = tx.hex;
  } catch {
    // PSBT might not be complete enough to extract unsigned tx
  }

  // Decode inputs
  const inputs: DecodedInput[] = [];
  let totalInputValue = 0;

  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    if (input?.txid) {
      const txidHex = bytesToHex(input.txid);
      // Prefer the full prev tx (authoritative for legacy); fall back to
      // witnessUtxo for SegWit.
      const prevout = (input.index !== undefined ? input.nonWitnessUtxo?.outputs[input.index] : undefined)
        ?? input.witnessUtxo;
      const value = prevout?.amount !== undefined ? Number(prevout.amount) : undefined;
      const prevoutScriptHex = prevout?.script ? bytesToHex(prevout.script) : undefined;
      const address = prevoutScriptHex
        ? decodeAddressFromScript(prevoutScriptHex) ?? undefined
        : undefined;

      if (value !== undefined) {
        totalInputValue += value;
      }

      // The PSBT stores each leaf as script bytes with the leaf version appended.
      const tapLeafScripts = input.tapLeafScript?.map(([, scriptWithVersion]) =>
        bytesToHex(scriptWithVersion.subarray(0, -1))
      );

      inputs.push({
        index: i,
        txid: txidHex,
        vout: input.index ?? 0,
        sequence: input.sequence ?? 0xffffffff,
        address,
        value,
        ...(prevoutScriptHex ? { scriptType: getScriptType(prevoutScriptHex) } : {}),
        sighashType: input.sighashType,
        hasSignatures: Boolean(
          input.tapKeySig
          || input.partialSig?.length
          || input.finalScriptSig?.length
          || input.finalScriptWitness?.length
        ),
        ...(tapLeafScripts && tapLeafScripts.length > 0 ? { tapLeafScripts } : {}),
      });
    }
  }

  // Decode outputs
  const outputs: DecodedOutput[] = [];
  let totalOutputValue = 0;
  let hasOpReturn = false;

  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    if (!output) continue;

    const scriptHex = output.script ? bytesToHex(output.script) : '';
    const value = output.amount ? (toSafeInteger(output.amount) ?? 0) : 0;
    const type = getScriptType(scriptHex);

    totalOutputValue += value;

    if (type === 'op_return') {
      hasOpReturn = true;
      // Extract raw data bytes (strip OP_RETURN opcode AND push operation)
      const opReturnData = extractOpReturnData(scriptHex);
      outputs.push({
        index: i,
        value,
        type,
        script: scriptHex,
        opReturnData,
      });
    } else {
      outputs.push({
        index: i,
        value,
        // Resolved from the script, as inputs are. Callers may still enrich from an indexer, but the
        // approval summary needs to tell your change from someone else's output without a network
        // round-trip that can fail.
        address: decodeAddressFromScript(scriptHex) ?? undefined,
        type,
        script: scriptHex,
      });
    }
  }

  // A fee only exists once the inputs cover the outputs.
  const unfunded = totalInputValue > 0 && totalOutputValue > totalInputValue;
  const fee = totalInputValue > 0 && !unfunded ? totalInputValue - totalOutputValue : 0;

  return {
    transactionId: tx.id,
    transactionVersion: tx.version,
    lockTime: tx.lockTime,
    rawTxHex,
    inputs,
    outputs,
    totalInputValue,
    totalOutputValue,
    fee,
    unfunded,
    hasOpReturn,
  };
}

/**
 * The address a tapleaf-bearing input is spendable by, when that can be read from the PSBT.
 *
 * An inscription reveal spends a P2TR commit whose *address* belongs to nobody — it is derived
 * from the envelope — but whose single leaf ends in `<key> OP_CHECKSIG`. The address whose
 * witness program is that key is the leaf's owner: the spending condition names it directly.
 * Ownership validation uses this so a reveal counts as the signer's own input, without any
 * blanket exemption — a declared leaf that is not really in the commit's tree yields a signature
 * that finalizes into an unbroadcastable transaction, never someone else's coins.
 *
 * Only single-leaf inputs resolve: with several leaves the one that will be revealed is unknown,
 * and no ownership claim can be made.
 */
export function tapLeafOwnerAddress(input: DecodedInput): string | undefined {
  if (input.tapLeafScripts?.length !== 1) return undefined;
  const script = input.tapLeafScripts[0]!;
  // The leaf must end `20 <32-byte key> ac` — a push of the x-only key, then OP_CHECKSIG.
  if (script.length < 68 || !script.endsWith('ac')) return undefined;
  if (script.slice(-68, -66) !== '20') return undefined;
  try {
    const key = hexToBytes(script.slice(-66, -2));
    return Address().encode({ type: 'tr', pubkey: key });
  } catch {
    return undefined;
  }
}

/**
 * Whether a tapleaf script names any of `keys` as a push, wherever in the script it sits, or
 * cannot be read at all. The PSBT signer finds its key in a leaf the same way (any push equal to
 * it, from the same parser), so a leaf this answers no for is one it would not sign.
 */
export function leafNamesAnyKey(leaf: Uint8Array, keys: readonly Uint8Array[]): boolean {
  let instructions: ReadonlyArray<unknown>;
  try {
    instructions = Script.decode(leaf);
  } catch {
    return true;
  }
  return instructions.some((instruction) => instruction instanceof Uint8Array
    && keys.some((key) => key.length === instruction.length
      && key.every((byte, index) => byte === instruction[index])));
}

/**
 * The x-only keys a signer's script-path signature can verify against: the key's own x-only form
 * (every address format; the parity is not part of it), and for a Taproot signer also its output
 * key, which the signer retries with below.
 */
function signerScriptPathKeys(pubkey: Uint8Array, addressFormat: AddressFormat): Uint8Array[] {
  const xOnly = pubkey.slice(1, 33);
  return addressFormat === AddressFormat.P2TR
    ? [xOnly, taprootTweakPubkey(xOnly, new Uint8Array(0))[0]]
    : [xOnly];
}

/**
 * Refuse a script-path signature the approval did not show the message of.
 *
 * A Counterparty envelope leaf (`OP_FALSE OP_IF <pushes> OP_ENDIF <key> OP_CHECKSIG`) spent by
 * its key's owner publishes the envelope's message from that owner's address, so signing such a
 * leaf is signing its message. The wallet signs a leaf naming one of its keys only when it is the
 * one leaf whose message the approval decoded and showed (`shownEnvelopeLeaf`); any other leaf
 * naming its key, and any leaf it cannot read, is refused before a signature exists.
 */
function assertScriptPathSignable(
  tx: Transaction,
  inputIdx: number,
  keys: readonly Uint8Array[],
  shownEnvelopeLeaf: string | undefined,
): void {
  const leaves = tx.getInput(inputIdx).tapLeafScript ?? [];
  for (const [, scriptWithVersion] of leaves) {
    const leaf = scriptWithVersion.subarray(0, -1);
    if (!leafNamesAnyKey(leaf, keys)) continue;
    const shown = shownEnvelopeLeaf !== undefined && inputIdx === 0 && leaves.length === 1
      && bytesToHex(leaf) === shownEnvelopeLeaf.toLowerCase();
    if (!shown) {
      throw new ValidationError(
        'INVALID_PSBT',
        `Refusing to sign input ${inputIdx}: its script path publishes a message signed by this key that the approval did not show`,
      );
    }
  }
}

/** Options for signPSBT beyond the key and inputs. */
export interface PsbtSigningOptions {
  /**
   * The tapleaf script, hex, whose Counterparty message the approval decoded and showed (see
   * core/bitcoin/envelopeLeafGuard.ts). Only this leaf, on input 0 as the only leaf, may be
   * signed by script path with this key; without it no leaf naming the key is signed.
   */
  shownEnvelopeLeaf?: string;
}

/**
 * Sign one input with an uncompressed key. The PSBT signer handles compressed keys only, so this
 * makes the checks it would make and then signs the legacy digest itself. Only a P2PKH prevout
 * paying hash160 of this uncompressed key is signable (no other script type is valid for an
 * uncompressed key); a legacy input must carry its full previous transaction; the input's own
 * sighash must be the resolved one (so an embedded or requested DEFAULT is refused, as the PSBT
 * signer refuses it on a legacy input); and SIGHASH_SINGLE needs an output at the same index.
 */
function signP2pkhInputWithUncompressedKey(
  tx: Transaction,
  inputIdx: number,
  privateKey: Uint8Array,
  uncompressedPubkey: Uint8Array,
  sighashType: number,
): void {
  // Throws for a legacy input carrying only a witnessUtxo, exactly as the PSBT signer does.
  const inputType = getInputType(tx.getInput(inputIdx), false);
  const last = inputType.last as { type: string; hash?: Uint8Array };
  const ownHash = hash160(uncompressedPubkey);
  if (
    inputType.type !== 'pkh' || !last.hash || last.hash.length !== ownHash.length
    || last.hash.some((byte, index) => byte !== ownHash[index])
  ) {
    throw new Error(`Input script doesn't have pubKey: ${bytesToHex(inputType.lastScript)}`);
  }
  if (inputType.sighash !== sighashType) {
    throw new Error(`Input with not allowed sigHash=${inputType.sighash}. Allowed: ${sighashType}`);
  }
  if (sighashBase(sighashType) === SigHash.SINGLE && inputIdx >= tx.outputsLength) {
    throw new Error(`Input with sighash SINGLE, but there is no output with corresponding index=${inputIdx}`);
  }
  signInputWithUncompressedKey(tx, inputIdx, privateKey, uncompressedPubkey, inputType.lastScript, sighashType);
}

/**
 * Sign specified inputs of a PSBT
 *
 * @param psbt - PSBT in hex or base64 format
 * @param privateKeyHex - Private key to sign with
 * @param inputIndices - Which input indices to sign (if empty, tries all)
 * @param addressFormat - Address format for the signing key
 * @param sighashTypes - Optional sighash type per input (for atomic swaps use 0x81 = ALL|ANYONECANPAY)
 * @param compressed - Whether the key's public key is compressed. An uncompressed key (an imported
 *   uncompressed WIF) owns only P2PKH outputs and signs only those.
 * @param options - See PsbtSigningOptions: the one envelope leaf, if any, the approval showed.
 * @returns Signed PSBT hex (not finalized - caller can finalize or pass to next signer)
 */
export function signPSBT(
  psbt: string,
  privateKeyHex: string,
  inputIndices: number[],
  addressFormat: AddressFormat,
  sighashTypes?: number[],
  compressed = true,
  options: PsbtSigningOptions = {},
): string {
  // Normalize to hex (handles both hex and base64 input)
  const psbtHex = normalizePsbtToHex(psbt);
  const psbtBytes = hexToBytes(psbtHex);
  const tx = Transaction.fromPSBT(psbtBytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    // Require the full prev tx for legacy inputs: a bare witnessUtxo lets a
    // dApp declare a false amount and drain the real UTXO to fees.
    allowLegacyWitnessUtxo: false,
    unknown: 'strip',
    proprietary: 'strip',
    allowMissingTxModifiable: false,
    lowR: true,
  });
  assertPsbtComplexity(tx);

  const privateKeyBytes = hexToBytes(privateKeyHex);
  if (!compressed && addressFormat !== AddressFormat.P2PKH) {
    privateKeyBytes.fill(0);
    throw new ValidationError('INVALID_PSBT', 'An uncompressed key can sign only P2PKH inputs');
  }
  // The key's own public key: an uncompressed key's P2PKH address hashes the 65-byte encoding.
  const pubkeyBytes = secp256k1.getPublicKey(privateKeyBytes, compressed);
  const scriptPathKeys = signerScriptPathKeys(pubkeyBytes, addressFormat);

  // If no specific indices provided, try to sign all inputs
  const indicesToSign = inputIndices.length > 0
    ? inputIndices
    : Array.from({ length: tx.inputsLength }, (_, i) => i);

  // When specific indices are requested, failures are real errors.
  // When trying all inputs (no signInputs specified), gracefully skip
  // inputs that don't belong to us (e.g., other party's input in an atomic swap).
  const bestEffort = inputIndices.length === 0;

  // In best-effort mode, restrict signing to the active address's OWN inputs. This key can also
  // sign a paired address's inputs — Counterwallet/Freewallet legacy and SegWit are one key in two
  // encodings (derivation m/0'/0) — but signing those must go through the explicit signInputs path,
  // which alone gates on paired-address permission. Without this scope a PSBT that omits signInputs
  // would sign a paired UTXO with no permission check and no at-risk pricing (the paired input is
  // dropped from the approval summary). Deriving the address here fails closed: if it throws, the
  // whole sign throws and nothing is signed. The check is strictly subtractive — it can only skip
  // inputs, never sign one that was not already going to be signed.
  const ownScopeAddress = bestEffort
    ? normalizeAddressForComparison(encodeAddress(pubkeyBytes, addressFormat))
    : null;
  const belongsToActiveAddress = (inputIdx: number): boolean => {
    const input = tx.getInput(inputIdx);
    const prevout = (input.index !== undefined ? input.nonWitnessUtxo?.outputs[input.index] : undefined)
      ?? input.witnessUtxo;
    const inputAddress = prevout?.script
      ? decodeAddressFromScript(bytesToHex(prevout.script))
      : undefined;
    // An input whose script can't be attributed is not provably ours, so skip it (fail closed).
    return inputAddress != null && normalizeAddressForComparison(inputAddress) === ownScopeAddress;
  };

  // The signer's own taproot address, for completing tapInternalKey below. Encoding it tweaks the
  // key (a point multiplication), and it is the same for every input, so it is computed once.
  const ownTaprootAddress = addressFormat === AddressFormat.P2TR
    ? normalizeAddressForComparison(encodeAddress(pubkeyBytes, addressFormat))
    : null;

  let signedCount = 0;

  try {
    for (const inputIdx of indicesToSign) {
      // Best-effort mode signs only the active address's own inputs; a paired or foreign input is
      // silently skipped, exactly as a co-signer's input in an atomic swap is.
      if (bestEffort && !belongsToActiveAddress(inputIdx)) continue;
      // Before anything is signed or completed: a script path naming this key must be the leaf
      // whose message was shown. Refused even in best-effort mode, never skipped silently.
      assertScriptPathSignable(tx, inputIdx, scriptPathKeys, options.shownEnvelopeLeaf);

      // For P2SH-P2WPKH, we may need to add the redeem script
      if (addressFormat === AddressFormat.P2SH_P2WPKH) {
        const input = tx.getInput(inputIdx);
        if (input && !input.redeemScript) {
          const redeemScript = p2wpkh(pubkeyBytes).script;
          if (redeemScript) {
            tx.updateInput(inputIdx, { redeemScript });
          }
        }
      }

      // A key-path taproot input can only be matched to a key via tapInternalKey, and dApp PSBTs
      // routinely omit it (a site cannot know the internal key behind an address). When the
      // prevout provably pays this signer's own taproot address, supplying the key is completion,
      // not trust: the signer re-derives tweak(internalKey) and refuses to sign unless it equals
      // the prevout's witness program, so a wrong or foreign input stays unsigned.
      if (addressFormat === AddressFormat.P2TR) {
        const input = tx.getInput(inputIdx);
        const prevout = (input.index !== undefined ? input.nonWitnessUtxo?.outputs[input.index] : undefined)
          ?? input.witnessUtxo;
        const prevoutAddress = prevout?.script
          ? decodeAddressFromScript(bytesToHex(prevout.script))
          : undefined;
        if (
          input && !input.tapInternalKey && prevoutAddress
          && normalizeAddressForComparison(prevoutAddress) === ownTaprootAddress
        ) {
          tx.updateInput(inputIdx, { tapInternalKey: pubkeyBytes.slice(1, 33) });
        }
      }

      // Determine sighash: use the explicit sighashTypes param if provided, then fall back to the
      // sighash embedded in the PSBT input, then to the input's default (DEFAULT for a Taproot
      // prevout, ALL otherwise)
      const input = tx.getInput(inputIdx);
      const inputPrevout = (input.index !== undefined ? input.nonWitnessUtxo?.outputs[input.index] : undefined)
        ?? input.witnessUtxo;
      const spendsTaproot = inputPrevout?.script !== undefined
        && getScriptType(bytesToHex(inputPrevout.script)) === 'p2tr';
      const requestedSighashType = sighashTypes?.[inputIdx];
      const sighashType = resolvePsbtSighashType(requestedSighashType, input.sighashType, spendsTaproot);
      // Enforce the allowlist on the EFFECTIVE sighash, so an embedded
      // SIGHASH_NONE/SINGLE can't bypass the explicit-parameter check. In
      // best-effort mode the input may be a co-signer's, so skip it; with
      // explicit indices the caller asked to sign it, so fail closed.
      if (!ALLOWED_PSBT_SIGHASH_TYPES.has(sighashType)) {
        if (bestEffort) continue;
        throw new ValidationError(
          'INVALID_PSBT',
          `Refusing to sign input ${inputIdx} with unsupported sighash type 0x${sighashType.toString(16)}`
        );
      }
      if (requestedSighashType !== undefined) {
        tx.updateInput(inputIdx, { sighashType: requestedSighashType });
      }

      try {
        if (compressed) {
          tx.signIdx(privateKeyBytes, inputIdx, [sighashType]);
        } else {
          signP2pkhInputWithUncompressedKey(tx, inputIdx, privateKeyBytes, pubkeyBytes, sighashType);
        }
        signedCount++;
      } catch (inputErr) {
        // A tapscript spend of this signer's own taproot address — an inscription reveal — names
        // the address's *output* key in the leaf, and that key is the tweak of the private key
        // held here. The signer only matches raw keys against leaf scripts, so retry with the
        // tweaked key. This can only produce a signature verifying against the signer's own
        // tweaked key; a leaf naming anyone else's key still finds no match and stays unsigned.
        const input = tx.getInput(inputIdx);
        if (addressFormat === AddressFormat.P2TR && input?.tapLeafScript?.length) {
          const tweakedKey = taprootTweakPrivKey(privateKeyBytes);
          try {
            tx.signIdx(tweakedKey, inputIdx, [sighashType]);
            signedCount++;
          } catch (leafErr) {
            if (!bestEffort) throw leafErr;
          } finally {
            tweakedKey.fill(0);
          }
        } else if (!bestEffort) {
          throw inputErr;
        }
        // Best-effort mode: skip inputs we can't sign (e.g., other party's UTXO)
      }
    }

    if (signedCount === 0) {
      throw new Error('No inputs could be signed with the provided key');
    }

    // Return as PSBT (not finalized - allows chaining for multi-sig)
    return bytesToHex(tx.toPSBT());
  } catch (err) {
    throw new SigningError(
      `Failed to sign PSBT: ${err instanceof Error ? err.message : 'Unknown error'}`,
      {
        userMessage: 'Failed to sign the transaction. Please try again.',
        cause: err instanceof Error ? err : undefined,
      }
    );
  } finally {
    // Zero out private key bytes after use (defense in depth)
    // See the memory-clearing note in sessionManager.ts for JS memory limitation context
    privateKeyBytes.fill(0);
  }
}

/**
 * Type-safe signing boundary for production callers: accepts only a `VerifiedPsbtHex` produced by
 * `verifyPsbtPrevouts`, making it a compile-time error to sign unverified PSBT bytes.
 * Partial signatures preserve the verified prevouts, so the returned hex retains the brand for
 * multi-address signing loops.
 */
export function signVerifiedPSBT(
  psbt: VerifiedPsbtHex,
  privateKeyHex: string,
  inputIndices: number[],
  addressFormat: AddressFormat,
  sighashTypes?: number[],
  compressed = true,
  options: PsbtSigningOptions = {},
): VerifiedPsbtHex {
  return signPSBT(
    psbt,
    privateKeyHex,
    inputIndices,
    addressFormat,
    sighashTypes,
    compressed,
    options,
  ) as VerifiedPsbtHex;
}

/**
 * Finalize a fully-signed PSBT and extract the raw transaction
 *
 * @param psbt - Signed PSBT in hex or base64 format
 * @returns Raw transaction hex ready for broadcast
 */
export function finalizePSBT(psbt: string): string {
  // Normalize to hex (handles both hex and base64 input)
  const psbtHex = normalizePsbtToHex(psbt);
  const psbtBytes = hexToBytes(psbtHex);
  const tx = Transaction.fromPSBT(psbtBytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    allowLegacyWitnessUtxo: true,
    unknown: 'strip',
    proprietary: 'strip',
    allowMissingTxModifiable: false,
  });
  assertPsbtComplexity(tx);

  tx.finalize();
  return tx.hex;
}

/**
 * Complete a PSBT by adding witnessUtxo data for each input.
 *
 * The Counterparty API returns PSBTs without witnessUtxo data embedded.
 * Instead, it provides `inputs_values` (amounts) and `lock_scripts` (scriptPubKeys)
 * separately. This function combines them into the PSBT so hardware wallets
 * can properly verify and display transaction details.
 *
 * @param psbt - PSBT in hex or base64 format
 * @param inputValues - Array of satoshi values for each input (from inputs_values)
 * @param lockScripts - Array of scriptPubKey hex strings for each input (from lock_scripts)
 * @returns Completed PSBT in hex format with witnessUtxo data added
 */
export function completePsbtWithInputValues(
  psbt: string,
  inputValues: number[],
  lockScripts: string[]
): string {
  // Normalize to hex
  const psbtHex = normalizePsbtToHex(psbt);
  const psbtBytes = hexToBytes(psbtHex);
  const tx = Transaction.fromPSBT(psbtBytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    allowLegacyWitnessUtxo: true,
    unknown: 'strip',
    proprietary: 'strip',
    allowMissingTxModifiable: false,
  });
  assertPsbtComplexity(tx);

  // Validate arrays match input count
  if (inputValues.length !== tx.inputsLength) {
    throw new ValidationError(
      'INVALID_PSBT',
      `Input values count (${inputValues.length}) doesn't match PSBT inputs (${tx.inputsLength})`
    );
  }
  if (lockScripts.length !== tx.inputsLength) {
    throw new ValidationError(
      'INVALID_PSBT',
      `Lock scripts count (${lockScripts.length}) doesn't match PSBT inputs (${tx.inputsLength})`
    );
  }

  // Add witnessUtxo to each input
  for (let i = 0; i < tx.inputsLength; i++) {
    const amount = BigInt(inputValues[i]!);
    const script = hexToBytes(lockScripts[i]!);

    tx.updateInput(i, {
      witnessUtxo: {
        amount,
        script,
      },
    });
  }

  // Return updated PSBT as hex
  return bytesToHex(tx.toPSBT());
}

/**
 * Validate signInputs and bind each requested index to its actual prevout address
 */
export function validateSignInputs(
  signInputs: Record<string, number[]>,
  walletAddresses: string[],
  inputCount?: number,
  inputAddresses?: Array<string | undefined>
): { valid: boolean; error?: string } {
  if (Object.keys(signInputs).length === 0) {
    return { valid: false, error: 'signInputs must identify at least one input' };
  }

  const walletAddressSet = new Set(walletAddresses.map(normalizeAddressForComparison));
  const seenIndices = new Set<number>();

  for (const address of Object.keys(signInputs)) {
    if (!walletAddressSet.has(normalizeAddressForComparison(address))) {
      return {
        valid: false,
        error: `Address ${address} is not in this wallet`,
      };
    }

    const indices = signInputs[address];
    if (!Array.isArray(indices) || indices.length === 0) {
      return { valid: false, error: `No input indices provided for address ${address}` };
    }
    for (const index of indices) {
      if (!Number.isSafeInteger(index) || index < 0 || (inputCount !== undefined && index >= inputCount)) {
        return { valid: false, error: `Invalid input index ${index} for address ${address}` };
      }
      if (seenIndices.has(index)) {
        return { valid: false, error: `Input index ${index} was requested more than once` };
      }
      if (inputAddresses) {
        const inputAddress = inputAddresses[index];
        if (!inputAddress || normalizeAddressForComparison(inputAddress) !== normalizeAddressForComparison(address)) {
          return { valid: false, error: `Input index ${index} does not belong to address ${address}` };
        }
      }
      seenIndices.add(index);
    }
  }

  return { valid: true };
}
