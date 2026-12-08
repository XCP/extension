/**
 * Attached balances the Counterparty ledger cannot show yet.
 *
 * The per-input asset lookup asks Counterparty's ledger, which is built from parsed blocks. An
 * output created by an unconfirmed attach — or by an unconfirmed transaction that spends an
 * attached UTXO and so moves its balances onto its first non-OP_RETURN output — reads as empty
 * until that transaction confirms and Core parses its block. Reading that emptiness as "clean"
 * lets a site ask for a plain-looking spend of an asset the user attached a minute ago; once
 * both confirm, Core moves the asset to whatever the spend's first output pays.
 *
 * So an empty ledger answer is accepted only when the transaction that created the output could
 * not have put anything on it, or when the ledger has provably already parsed that transaction.
 * Everything else is reported as pending (retry after it confirms) or unknown — never as clean.
 *
 * Which outputs of a transaction can receive attached balances, from Core's rules:
 *
 * - `attach` (101) credits its destination vout, or the first non-OP_RETURN output by default.
 * - Any transaction spending an attached UTXO moves those balances to its first non-OP_RETURN
 *   output (`move_assets`), unless it carries a `detach` (102), which credits an address instead.
 * - The legacy `utxo` move (100), an unreadable payload, or a taproot-reveal marker whose envelope
 *   is not read here could credit any output, so every output is treated as exposed.
 *
 * The distinction matters for the marketplace. Its preparation chains spend unconfirmed attach
 * CHANGE (output 1+, never the asset output 0) and unconfirmed plain-BTC fan-out / offer-funding
 * outputs. Those remain clean without waiting for a confirmation: the change is not an attach
 * destination, and a plain parent's first output is exposed only when the parent itself spends
 * something that carries (or may carry) attached balances, which is checked recursively.
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { probeEsplora, TRUSTED_ESPLORA_BASES } from '@/core/bitcoin/esplora';
import { computeTransactionId } from '@/core/bitcoin/localTransactionParse';
import { parseConsensusTransaction } from '@/core/bitcoin/rawTransaction';
import {
  fetchPreviousRawTransaction,
  fetchTransactionChainStatus,
  getCachedConfirmedBlockHeight,
} from '@/core/bitcoin/utxo';
import {
  fetchBackendTransaction,
  fetchLedgerHeights,
  fetchUtxoBalances,
  fetchUtxosWithBalances,
  type UtxoBalance,
} from '@/core/counterparty/api';
import { unpackCounterpartyMessage } from '@/core/counterparty/unpack';
import type { AttachData } from '@/core/counterparty/unpack/messages/attach';
import { COUNTERPARTY_PREFIX_HEX } from '@/core/counterparty/unpack/messageTypes';
import { extractOpReturnPayload, extractPayloadFromOutputs } from '@/core/counterparty/unpack/opReturn';

/** Confirmation state for a previous transaction, without requiring raw transaction bytes. */
export interface TransactionChainStatus {
  confirmed: boolean;
  /** Height of the containing block, where the source reports it. */
  blockHeight?: number;
  /** Confirmations at the time of the lookup, where the source reports them instead. */
  confirmations?: number;
}

/** A previous transaction and whether it is in a block. */
export interface ParentTransaction extends TransactionChainStatus {
  rawTxHex: string;
}

/** The chain and ledger reads this check needs; injectable so tests never touch the network. */
export interface AttachmentEvidenceSource {
  /** Balances attached to `txid:vout` per the Counterparty ledger. `fresh` bypasses any cache. */
  balances(utxo: string, fresh: boolean): Promise<UtxoBalance[]>;
  /** Which of these outpoints hold any balance, asked in batches; optional, uncached. */
  withBalances?(utxos: string[]): Promise<Set<string>>;
  /**
   * Optional lightweight confirmation status without downloading raw transaction bytes.
   * When confirmed in a block already parsed by the ledger, no parent download or parse is needed.
   */
  chainStatus?(txid: string): Promise<TransactionChainStatus | null>;
  /**
   * Optional zero-network lookup of a recently observed confirmed block height (e.g. from UTXO
   * selection seconds earlier). Only trusted when buried at least 2 blocks beneath the ledger tip.
   */
  cachedBlockHeight?(txid: string): number | null;
  /** The transaction and its confirmation state, or null when no source knows it. */
  parent(txid: string): Promise<ParentTransaction | null>;
  /** Current tip and ledger heights. Must be read after any `confirmations`-based parent it is compared against. */
  ledgerHeights(): Promise<{ backendHeight: number; counterpartyHeight: number }>;
}

async function liveChainStatus(txid: string): Promise<TransactionChainStatus | null> {
  const status = await fetchTransactionChainStatus(txid);
  if (!status) return null;
  if (!status.confirmed) return { confirmed: false };
  // A confirmed status without a height cannot be compared against the ledger.
  if (!Number.isSafeInteger(status.block_height)) return null;
  return { confirmed: true, blockHeight: status.block_height };
}

async function liveParent(txid: string): Promise<ParentTransaction | null> {
  let backendHex: string | undefined;
  try {
    const tx = await fetchBackendTransaction(txid);
    backendHex = tx.hex;
    if (tx.confirmations !== undefined) {
      return tx.confirmations > 0
        ? { rawTxHex: tx.hex, confirmed: true, confirmations: tx.confirmations }
        : { rawTxHex: tx.hex, confirmed: false };
    }
  } catch {
    // The node's backend may not have seen a just-relayed transaction. Try the explorer.
  }
  const [rawTxHex, status] = await Promise.all([
    backendHex ?? fetchPreviousRawTransaction(txid),
    fetchTransactionChainStatus(txid),
  ]);
  if (!rawTxHex || !status) return null;
  if (!status.confirmed) return { rawTxHex, confirmed: false };
  // A confirmed status without a height cannot be compared against the ledger.
  if (!Number.isSafeInteger(status.block_height)) return null;
  return { rawTxHex, confirmed: true, blockHeight: status.block_height };
}

export const liveAttachmentEvidenceSource: AttachmentEvidenceSource = {
  balances: async (utxo, fresh) => (await fetchUtxoBalances(utxo, { fresh })).result ?? [],
  withBalances: utxos => fetchUtxosWithBalances(utxos),
  chainStatus: liveChainStatus,
  cachedBlockHeight: txid => getCachedConfirmedBlockHeight(txid),
  parent: liveParent,
  ledgerHeights: () => fetchLedgerHeights(),
};

/**
 * Whether the network affirmatively does not know a transaction: the explorer's raw-hex endpoint
 * answers 404. (Its `/status` endpoint is useless for this: it answers `{"confirmed":false}` with
 * HTTP 200 for a txid it has never seen.) Any other answer, including an outage, is false.
 */
export async function liveTransactionUnknown(txid: string): Promise<boolean> {
  const probe = await probeEsplora<string>(`/tx/${txid}/hex`, {
    bases: TRUSTED_ESPLORA_BASES,
  });
  return probe.status === 'not_found';
}

/**
 * The same source, told about transactions of the request being reviewed that are not broadcast
 * yet (a linked bundle's earlier item: an attach whose output the listing sells, a funding
 * transaction whose output an authorization spends). Such a parent is read from its own bytes,
 * as unconfirmed, instead of from a network that has never seen it; everything below then derives
 * what its outputs can carry exactly as for any unconfirmed parent.
 *
 * A failed ledger lookup of one of its outputs reads as empty only when the network affirmatively
 * does not know the parent (no ledger can then hold anything there), and empty is only ever
 * accepted after that derivation, never as "clean" by itself. If the parent may already be on
 * chain — a request re-submitting a transaction the user signed earlier, since confirmed — the
 * failure stays a failure (a retry): its output may really hold assets its spent inputs no longer
 * show.
 *
 * The bytes must hash to the txid asked for (`resolveEmptyLedgerOutpoint` checks), so a request
 * cannot pass one transaction off as another. Only the bundle decoder supplies these, and only
 * from an item it has already proved.
 */
export function withPackageParents(
  source: AttachmentEvidenceSource,
  packageParents: ReadonlyMap<string, string>,
  transactionUnknown: (txid: string) => Promise<boolean> = liveTransactionUnknown,
): AttachmentEvidenceSource {
  const parents = new Map([...packageParents].map(([txid, raw]) => [txid.toLowerCase(), raw]));
  const unknown = new Map<string, Promise<boolean>>();
  const provablyUnbroadcast = (txid: string): Promise<boolean> => {
    let answer = unknown.get(txid);
    if (!answer) {
      answer = transactionUnknown(txid).catch(() => false);
      unknown.set(txid, answer);
    }
    return answer;
  };
  return {
    balances: async (utxo, fresh) => {
      try {
        return await source.balances(utxo, fresh);
      } catch (error) {
        const txid = utxo.split(':')[0]!.toLowerCase();
        if (parents.has(txid) && await provablyUnbroadcast(txid)) return [];
        throw error;
      }
    },
    ...(source.withBalances ? { withBalances: source.withBalances.bind(source) } : {}),
    ...(source.chainStatus ? {
      chainStatus: async (txid: string) =>
        parents.has(txid.toLowerCase()) ? { confirmed: false } : source.chainStatus!(txid),
    } : {}),
    ...(source.cachedBlockHeight ? {
      cachedBlockHeight: (txid: string) =>
        parents.has(txid.toLowerCase()) ? null : source.cachedBlockHeight!(txid),
    } : {}),
    parent: async (txid) => {
      const raw = parents.get(txid.toLowerCase());
      return raw ? { rawTxHex: raw, confirmed: false } : source.parent(txid);
    },
    ledgerHeights: () => source.ledgerHeights(),
  };
}

/** Which outputs of a transaction Counterparty could credit attached balances to. */
export interface OutputExposure {
  txid: string;
  outputCount: number;
  inputs: Array<{ txid: string; vout: number }>;
  /** Every output may receive balances (unreadable or legacy-move payload). */
  everyOutput: boolean;
  /** Outputs an attach message credits directly, whatever the inputs carry. */
  attachOutputs: number[];
  /** Core's implicit move destination, or null (no such output, or an explicit detach). */
  implicitOutput: number | null;
}

/**
 * Read which outputs of `rawTxHex` could carry attached balances once it is parsed. Returns null
 * when the bytes do not parse, so the caller reports the outpoint as unknown.
 *
 * Uses `parseConsensusTransaction` rather than `parseTransactionForSigning`: historical and
 * exchange-batched parent transactions routinely exceed the 1,000-input/output signing cap while
 * still remaining bounded by `MAX_RAW_TRANSACTION_BYTES`.
 */
export function classifyOutputExposure(rawTxHex: string): OutputExposure | null {
  let tx: ReturnType<typeof parseConsensusTransaction>;
  try {
    tx = parseConsensusTransaction(rawTxHex);
  } catch {
    return null;
  }
  if (tx.inputsLength === 0) return null;

  const inputs: Array<{ txid: string; vout: number }> = [];
  for (let index = 0; index < tx.inputsLength; index += 1) {
    const input = tx.getInput(index);
    if (!input?.txid) return null;
    inputs.push({ txid: bytesToHex(input.txid), vout: input.index ?? 0 });
  }

  let firstNonOpReturn: number | null = null;
  const scripts: string[] = [];
  const opReturnScripts: string[] = [];
  for (let index = 0; index < tx.outputsLength; index += 1) {
    const script = tx.getOutput(index)?.script;
    if (!script) {
      if (firstNonOpReturn === null) firstNonOpReturn = index;
      scripts.push('');
      continue;
    }
    const scriptHex = bytesToHex(script);
    scripts.push(scriptHex);
    if (script[0] === 0x6a) {
      opReturnScripts.push(scriptHex);
    } else if (firstNonOpReturn === null) {
      firstNonOpReturn = index;
    }
  }

  let txid: string;
  try {
    txid = computeTransactionId(tx);
  } catch {
    return null;
  }

  const base = {
    txid,
    outputCount: tx.outputsLength,
    inputs,
  };
  const everything = { ...base, everyOutput: true, attachOutputs: [], implicitOutput: firstNonOpReturn };
  const implicitOnly = { ...base, everyOutput: false, attachOutputs: [], implicitOutput: firstNonOpReturn };

  const payload = extractPayloadFromOutputs(scripts, inputs[0]!.txid);
  if (!payload) {
    // A bare CNTRPRTY marker announces a message carried in the input-0 witness envelope, which
    // this check does not read: it may be an attach to any output.
    if (opReturnScripts.some(scriptHex => extractOpReturnPayload(scriptHex) === COUNTERPARTY_PREFIX_HEX)) {
      return everything;
    }
    // No message (or a foreign OP_RETURN Core cannot parse as one): only the implicit move.
    return implicitOnly;
  }

  const message = unpackCounterpartyMessage(payload);
  if (!message.success || !message.messageType) return everything;
  switch (message.messageType) {
    case 'detach':
      // An explicit detach supersedes the implicit move: every attached input goes to an address.
      return { ...base, everyOutput: false, attachOutputs: [], implicitOutput: null };
    case 'attach': {
      const explicit = (message.data as AttachData | undefined)?.destinationVout;
      // A destination this parser cannot read as an index could be any output.
      if (explicit !== undefined && !Number.isSafeInteger(explicit)) return everything;
      const destination = explicit ?? firstNonOpReturn;
      return {
        ...base,
        everyOutput: false,
        attachOutputs: destination === null || destination === undefined ? [] : [destination],
        implicitOutput: firstNonOpReturn,
      };
    }
    case 'utxo':
    case 'utxo_move':
      return everything;
    default:
      return implicitOnly;
  }
}

/** What the ledger's empty answer for one outpoint turned out to mean. */
export type PendingEvidence =
  | { kind: 'clean' }
  | { kind: 'assets'; balances: UtxoBalance[] }
  /** An unconfirmed (or not yet parsed) transaction may attach balances to this outpoint. */
  | { kind: 'pending'; parentTxid: string }
  | { kind: 'unknown' };

/** Deepest unconfirmed ancestor examined for an implicit move before giving up as unknown. */
export const MAX_PENDING_DEPTH = 3;
/** Ancestor outpoints examined per request, past the ones being signed. */
const MAX_PENDING_ANCESTOR_LOOKUPS = 30;

/** Per-request memo and budget, so a shared parent, status, or ledger height is fetched once. */
export interface PendingEvidenceContext {
  source: AttachmentEvidenceSource;
  parents: Map<string, Promise<ParentTransaction | null>>;
  chainStatuses: Map<string, Promise<TransactionChainStatus | null>>;
  heights?: Promise<{ backendHeight: number; counterpartyHeight: number } | null>;
  ancestorBudget: number;
}

export function createPendingEvidenceContext(source: AttachmentEvidenceSource): PendingEvidenceContext {
  return {
    source,
    parents: new Map(),
    chainStatuses: new Map(),
    ancestorBudget: MAX_PENDING_ANCESTOR_LOOKUPS,
  };
}

function loadParent(context: PendingEvidenceContext, txid: string): Promise<ParentTransaction | null> {
  const key = txid.toLowerCase();
  let pending = context.parents.get(key);
  if (!pending) {
    pending = context.source.parent(key).catch(() => null);
    context.parents.set(key, pending);
  }
  return pending;
}

function loadChainStatus(
  context: PendingEvidenceContext,
  txid: string,
): Promise<TransactionChainStatus | null> {
  const key = txid.toLowerCase();
  let pending = context.chainStatuses.get(key);
  if (!pending) {
    pending = context.source.chainStatus
      ? context.source.chainStatus(key).catch(() => null)
      : Promise.resolve(null);
    context.chainStatuses.set(key, pending);
  }
  return pending;
}

/** Read and memoize ledger heights once per context for monotonic block-height comparisons. */
export function readMemoizedLedgerHeights(
  context: PendingEvidenceContext,
): Promise<{ backendHeight: number; counterpartyHeight: number } | null> {
  if (!context.heights) {
    context.heights = Promise.resolve()
      .then(() => context.source.ledgerHeights())
      .then(heights => (
        heights
        && Number.isSafeInteger(heights.backendHeight)
        && Number.isSafeInteger(heights.counterpartyHeight)
          ? heights
          : null
      ))
      .catch(() => null);
  }
  return context.heights;
}

/** Has the ledger parsed the block containing `status`? Null when that cannot be established. */
async function ledgerHasParsed(
  context: PendingEvidenceContext,
  status: TransactionChainStatus,
): Promise<boolean | null> {
  if (status.blockHeight !== undefined) {
    // counterpartyHeight is monotonic: if a cached height already passed blockHeight, no second
    // /v2/ read is needed. If it predated a newly mined block, re-read once fresh.
    const hadCached = context.heights !== undefined;
    const heights = await readMemoizedLedgerHeights(context);
    if (!heights) return null;
    if (heights.counterpartyHeight >= status.blockHeight) return true;
    if (!hadCached) return false;
    const fresh = await Promise.resolve()
      .then(() => context.source.ledgerHeights())
      .then(h => (
        h && Number.isSafeInteger(h.backendHeight) && Number.isSafeInteger(h.counterpartyHeight)
          ? h
          : null
      ))
      .catch(() => null);
    if (!fresh) return null;
    context.heights = Promise.resolve(fresh);
    return fresh.counterpartyHeight >= status.blockHeight;
  }
  if (status.confirmations !== undefined && status.confirmations > 0) {
    // Read after the parent: the tip only grows, so backend - confirmations + 1 is then an upper
    // bound on the parent's height, which keeps the comparison conservative.
    let heights: { backendHeight: number; counterpartyHeight: number };
    try {
      heights = await context.source.ledgerHeights();
    } catch {
      return null;
    }
    if (!heights || !Number.isSafeInteger(heights.backendHeight) || !Number.isSafeInteger(heights.counterpartyHeight)) {
      return null;
    }
    return heights.counterpartyHeight >= heights.backendHeight - status.confirmations + 1;
  }
  return null;
}

/**
 * Check via cached UTXO height (>= 2 blocks buried) or lightweight `chainStatus` whether `txid`
 * is confirmed in a block the Counterparty ledger has already parsed. Returns false when
 * unconfirmed, ahead of the ledger, or when status/height cannot be established.
 */
export async function isConfirmedAndParsed(
  context: PendingEvidenceContext,
  txid: string,
): Promise<boolean> {
  const cachedHeight = context.source.cachedBlockHeight?.(txid);
  if (cachedHeight !== null && cachedHeight !== undefined && Number.isSafeInteger(cachedHeight) && cachedHeight > 0) {
    const heights = await readMemoizedLedgerHeights(context);
    if (heights && heights.counterpartyHeight - cachedHeight >= 2) {
      return true;
    }
  }
  if (!context.source.chainStatus) return false;
  const status = await loadChainStatus(context, txid);
  if (!status?.confirmed) return false;
  return (await ledgerHasParsed(context, status)) === true;
}

/**
 * Confirm that an outpoint in an already-parsed block holds no attached balances with an
 * uncached `/balances` read now that the ledger is known to include this transaction.
 */
async function resolveConfirmedParsedOutpoint(
  context: PendingEvidenceContext,
  txid: string,
  vout: number,
): Promise<PendingEvidence> {
  try {
    const balances = await context.source.balances(`${txid}:${vout}`, true);
    const present = balances.filter(balance => balance.asset && balance.quantity_normalized);
    return present.length > 0 ? { kind: 'assets', balances: present } : { kind: 'clean' };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Resolve an outpoint whose ledger lookup came back empty.
 *
 * @param depth - 0 for an outpoint being signed; ancestors examined for an implicit move are deeper
 */
export async function resolveEmptyLedgerOutpoint(
  context: PendingEvidenceContext,
  txid: string,
  vout: number,
  depth = 0,
): Promise<PendingEvidence> {
  if (depth > MAX_PENDING_DEPTH) return { kind: 'unknown' };
  if (!Number.isSafeInteger(vout) || vout < 0) return { kind: 'unknown' };

  // Fast path: cached UTXO height (>= 2 blocks buried) or lightweight chain status proves this
  // parent is confirmed in a block the ledger has already parsed. No raw parent hex download or
  // exposure parse is needed.
  if (await isConfirmedAndParsed(context, txid)) {
    return resolveConfirmedParsedOutpoint(context, txid, vout);
  }

  const parent = await loadParent(context, txid);
  if (!parent) return { kind: 'unknown' };
  const exposure = classifyOutputExposure(parent.rawTxHex);
  // Bytes that do not hash to the outpoint's txid describe some other transaction.
  if (!exposure || exposure.txid.toLowerCase() !== txid.toLowerCase()) return { kind: 'unknown' };
  if (vout >= exposure.outputCount) return { kind: 'unknown' };

  const direct = exposure.everyOutput || exposure.attachOutputs.includes(vout);
  const implicit = exposure.implicitOutput === vout;
  if (!direct && !implicit) return { kind: 'clean' };

  if (parent.confirmed) {
    const parsed = await ledgerHasParsed(context, parent);
    if (parsed === null) return { kind: 'unknown' };
    if (!parsed) return { kind: 'pending', parentTxid: exposure.txid };
    return resolveConfirmedParsedOutpoint(context, txid, vout);
  }

  // Unconfirmed. An attach destination is pending whatever the inputs hold.
  if (direct) return { kind: 'pending', parentTxid: exposure.txid };

  // Only the implicit move can reach this output: it carries something exactly when the parent
  // spends something that does, including balances still pending further up the chain.
  if (context.ancestorBudget < exposure.inputs.length) return { kind: 'unknown' };
  context.ancestorBudget -= exposure.inputs.length;
  const ancestors = await Promise.all(exposure.inputs.map(async (input): Promise<PendingEvidence> => {
    try {
      const balances = (await context.source.balances(`${input.txid}:${input.vout}`, false))
        .filter(balance => balance.asset && balance.quantity_normalized);
      if (balances.length > 0) return { kind: 'assets', balances };
    } catch {
      return { kind: 'unknown' };
    }
    return resolveEmptyLedgerOutpoint(context, input.txid, input.vout, depth + 1);
  }));
  if (ancestors.some(ancestor => ancestor.kind === 'assets' || ancestor.kind === 'pending')) {
    return { kind: 'pending', parentTxid: exposure.txid };
  }
  if (ancestors.some(ancestor => ancestor.kind === 'unknown')) return { kind: 'unknown' };
  return { kind: 'clean' };
}
