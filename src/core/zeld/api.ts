/**
 * Read-only client for a ZeldHash indexer (`zeldhash-api`), the public one by default.
 *
 * The indexer answers which outpoints carry ZELD and how much, and which rewards an address has
 * earned. Nothing here is trusted for anything that moves money: balances are display and
 * selection hints, and every spend of a ZELD-bearing output is laid out so a wrong or stale
 * balance cannot lose ZELD (see `sendCompose.ts` and `protection.ts`).
 */

import { apiClient, isApiError } from '@/core/api/client';
import { fetchUTXOs } from '@/core/bitcoin/utxo';
import { isRecord } from '@/core/isRecord';
import { asDisplayUnits, type DisplayUnits, fromSatoshis } from '@/core/numeric';

/** The public ZeldHash indexer. Not a setting: there is one, and it is read-only. */
export const ZELD_API_BASE = 'https://api.zeldhash.com';

/**
 * The balance list's key for ZELD. A lowercase prefix with a colon can never be a Counterparty
 * asset name, and there is a real Counterparty asset called ZELD, so the row must not be keyed by
 * the bare name.
 */
export const ZELD_WALLET_ASSET = 'zeldhash:ZELD';
export const ZELD_DISPLAY_NAME = 'ZELD';

export interface ZeldUtxo {
  txid: string;
  vout: number;
  /** ZELD base units (8 decimals) on this outpoint. */
  balance: bigint;
}

export interface ZeldReward {
  txid: string;
  vout: number;
  block_index: number;
  reward: bigint;
  zero_count: number;
}

export interface ZeldAddressBalance {
  baseUnits: bigint;
  utxos: ZeldUtxo[];
}

const CACHE_MS = 30_000;
/** Bound optional ZELD indexer calls so an outage fails fast without blocking wallet screens. */
const ZELD_REQUEST_TIMEOUT_MS = 5_000;
/** Brief host cooldown after direct rate-limit/outage failures so we stop hammering a down host. */
const ZELD_OUTAGE_COOLDOWN_MS = 30_000;

interface CachedZeldRead {
  expires: number;
  promise: Promise<ZeldUtxo[]>;
  token: object;
  controller: AbortController;
  activeCallers: number;
}

const utxoCache = new Map<string, CachedZeldRead>();
let outageCooldownUntil = 0;

export function clearZeldCaches(address?: string): void {
  outageCooldownUntil = 0;
  if (address === undefined) utxoCache.clear();
  else utxoCache.delete(address);
}

function isAbortError(error: unknown): boolean {
  return (isApiError(error) && error.code === 'CANCELLED')
    || (error instanceof DOMException && error.name === 'AbortError');
}

function isDirectHostFailure(error: unknown): boolean {
  return isApiError(error) && (error.code === 'NETWORK_ERROR' || error.status === 429);
}

function isHostOutageError(error: unknown): boolean {
  return isApiError(error) && (
    error.code === 'NETWORK_ERROR'
    || error.code === 'TIMEOUT'
    || error.status === 429
    || (error.status !== undefined && error.status >= 500)
  );
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function awaitWithCallerAbort(key: string, entry: CachedZeldRead, signal?: AbortSignal): Promise<ZeldUtxo[]> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  entry.activeCallers += 1;
  return new Promise<ZeldUtxo[]>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const releaseCaller = (reason?: unknown) => {
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
      // Only cancel the shared underlying request when no caller still wants its result.
      if (entry.activeCallers === 0 && !entry.controller.signal.aborted) {
        if (utxoCache.get(key)?.token === entry.token) utxoCache.delete(key);
        entry.controller.abort(reason);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const reason = abortReason(signal!);
      releaseCaller(reason);
      reject(reason);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    entry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.activeCallers = Math.max(0, entry.activeCallers - 1);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.activeCallers = Math.max(0, entry.activeCallers - 1);
        reject(error);
      },
    );
  });
}

/** A non-negative integer the indexer serialised as a JSON number, as a bigint. */
function toBaseUnits(value: unknown): bigint | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

function toTxid(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
}

/** Every well-formed entry, dropping malformed ones rather than failing the whole read. */
export function parseZeldUtxos(payload: unknown): ZeldUtxo[] {
  if (!Array.isArray(payload)) throw new Error('ZELD indexer returned an unexpected shape');
  const utxos: ZeldUtxo[] = [];
  for (const entry of payload) {
    if (!isRecord(entry)) continue;
    const txid = toTxid(entry.txid);
    const balance = toBaseUnits(entry.balance);
    const vout = entry.vout;
    if (!txid || balance === null || typeof vout !== 'number' || !Number.isInteger(vout) || vout < 0) continue;
    if (balance === 0n) continue;
    utxos.push({ txid, vout, balance });
  }
  return utxos;
}

export function parseZeldRewards(payload: unknown): ZeldReward[] {
  if (!Array.isArray(payload)) throw new Error('ZELD indexer returned an unexpected shape');
  const rewards: ZeldReward[] = [];
  for (const entry of payload) {
    if (!isRecord(entry)) continue;
    const txid = toTxid(entry.txid);
    const reward = toBaseUnits(entry.reward);
    if (!txid || reward === null || typeof entry.block_index !== 'number' || typeof entry.vout !== 'number') continue;
    rewards.push({
      txid,
      vout: entry.vout,
      block_index: entry.block_index,
      reward,
      zero_count: typeof entry.zero_count === 'number' ? entry.zero_count : 0,
    });
  }
  return rewards;
}

type ZeldUtxoReadListener = (address: string, utxos: ZeldUtxo[]) => void;
let utxoReadListener: ZeldUtxoReadListener | null = null;

/**
 * Be told of every fresh indexer answer for an address, so the wallet can keep its own record of
 * its ZELD outputs for when the indexer is down (`knownOutpoints.ts`). The composition root of
 * each extension context installs one; nothing else does. Pass null to remove it.
 */
export function setZeldUtxoReadListener(listener: ZeldUtxoReadListener | null): void {
  utxoReadListener = listener;
}

/** Query only named outpoints, in the indexer's maximum batches of 100. Never return a partial balance. */
export async function fetchZeldOutpointBalances(
  inputs: ReadonlyArray<{ txid: string; vout: number }>,
  signal?: AbortSignal,
): Promise<ZeldUtxo[]> {
  const outpoints = [...new Set(inputs.map(({ txid, vout }) => {
    const normalized = toTxid(txid);
    if (!normalized || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) {
      throw new Error('Invalid ZELD outpoint');
    }
    return `${normalized}:${vout}`;
  }))];
  const holdings: ZeldUtxo[] = [];
  // Sequential batches keep a large wallet from flooding the public indexer.
  for (let offset = 0; offset < outpoints.length; offset += 100) {
    signal?.throwIfAborted();
    const batch = outpoints.slice(offset, offset + 100);
    const response = await apiClient.post<unknown>(`${ZELD_API_BASE}/utxos`, { utxos: batch }, {
      timeout: ZELD_REQUEST_TIMEOUT_MS, retries: 0, signal, reportStatus: false,
    });
    if (!Array.isArray(response.data)) throw new Error('ZELD indexer returned an unexpected shape');
    const remaining = new Set(batch);
    for (const entry of response.data) {
      if (!isRecord(entry)) throw new Error('Invalid ZELD batch response');
      const txid = toTxid(entry.txid);
      const balance = toBaseUnits(entry.balance);
      const vout = entry.vout;
      if (!txid || balance === null || typeof vout !== 'number' || !Number.isSafeInteger(vout)
        || !remaining.delete(`${txid}:${vout}`)) throw new Error('Invalid ZELD batch response');
      if (balance > 0n) holdings.push({ txid, vout, balance });
    }
    if (remaining.size) throw new Error('Incomplete ZELD batch response');
  }
  return holdings;
}

async function readAddressUtxos(address: string, signal?: AbortSignal): Promise<ZeldUtxo[]> {
  signal?.throwIfAborted();
  if (Date.now() < outageCooldownUntil) {
    throw new Error('ZELD indexer temporarily unavailable');
  }
  try {
    const response = await apiClient.get<unknown>(
      `${ZELD_API_BASE}/addresses/${encodeURIComponent(address)}/utxos`,
      { timeout: ZELD_REQUEST_TIMEOUT_MS, retries: 0, signal, reportStatus: false },
    );
    return parseZeldUtxos(response.data);
  } catch (error) {
    signal?.throwIfAborted();
    if (isAbortError(error)) throw error;
    // When the ZeldHash host itself rate-limits or is unreachable, falling back to explorer UTXO
    // discovery + sequential POST /utxos against the same host only amplifies the outage.
    if (isDirectHostFailure(error)) {
      outageCooldownUntil = Date.now() + ZELD_OUTAGE_COOLDOWN_MS;
      throw error;
    }
    // The address route rejects >500 confirmed Bitcoin outputs and depends on its own explorer.
    // Our explorer fallback can still enumerate them; direct batches bypass both limitations.
    const bitcoin = await fetchUTXOs(address, signal);
    try {
      return await fetchZeldOutpointBalances(bitcoin.filter(coin => coin.status.confirmed), signal);
    } catch (batchError) {
      if (!isAbortError(batchError) && isHostOutageError(batchError)) {
        outageCooldownUntil = Date.now() + ZELD_OUTAGE_COOLDOWN_MS;
      }
      throw batchError;
    }
  }
}

/** Outpoints of `address` that carry ZELD, per the indexer. Cached briefly per address. */
export function fetchZeldUtxos(address: string, signal?: AbortSignal): Promise<ZeldUtxo[]> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  const key = address;
  const cached = utxoCache.get(key);
  if (cached && cached.expires > Date.now() && !cached.controller.signal.aborted) {
    return awaitWithCallerAbort(key, cached, signal);
  }
  if (cached?.controller.signal.aborted) {
    utxoCache.delete(key);
  }
  const token = {};
  const controller = new AbortController();
  const promise = (async () => {
    const utxos = await readAddressUtxos(address, controller.signal);
    try {
      // A read started before refresh must not overwrite the newer record.
      if (utxoCache.get(key)?.token === token) utxoReadListener?.(address, utxos);
    } catch {
      // Keeping the record is best effort; the answer itself is unaffected.
    }
    return utxos;
  })();
  const entry: CachedZeldRead = {
    expires: Date.now() + CACHE_MS,
    promise,
    token,
    controller,
    activeCallers: 0,
  };
  utxoCache.set(key, entry);
  promise.catch(() => {
    if (utxoCache.get(key)?.promise === promise) utxoCache.delete(key);
  });
  return awaitWithCallerAbort(key, entry, signal);
}

export async function fetchZeldBalance(address: string, signal?: AbortSignal): Promise<ZeldAddressBalance> {
  const utxos = await fetchZeldUtxos(address, signal);
  return { utxos, baseUnits: utxos.reduce((sum, utxo) => sum + utxo.balance, 0n) };
}

/** ZELD on one outpoint, or 0n when the indexer knows of none. */
export async function fetchZeldOutpointBalance(txid: string, vout: number, signal?: AbortSignal): Promise<bigint> {
  const response = await apiClient.get<unknown>(
    `${ZELD_API_BASE}/utxos/${encodeURIComponent(`${txid}:${vout}`)}`,
    { timeout: ZELD_REQUEST_TIMEOUT_MS, retries: 0, signal, reportStatus: false },
  );
  const data = response.data;
  if (!isRecord(data)) return 0n;
  return toBaseUnits(data.balance) ?? 0n;
}

/** Rewards earned by `address`, newest block first. */
export async function fetchZeldRewards(address: string, limit = 10, signal?: AbortSignal): Promise<ZeldReward[]> {
  try {
    // The indexer defaults to newest first. Its optional sort accepts only "zero_count".
    const response = await apiClient.get<unknown>(
      `${ZELD_API_BASE}/addresses/${encodeURIComponent(address)}/rewards?limit=${limit}&offset=0`,
      { timeout: ZELD_REQUEST_TIMEOUT_MS, retries: 0, signal, reportStatus: false },
    );
    return parseZeldRewards(response.data).sort((a, b) => b.block_index - a.block_index);
  } catch (error) {
    // An address with no rewards has a specific 404 response, not an unavailable history.
    if (isApiError(error) && error.status === 404 && isRecord(error.response?.data)
      && error.response.data.error === 'No rewards found for address.') return [];
    throw error;
  }
}

/** ZELD base units as a display amount with eight decimals, the same scale as satoshis. */
export function zeldBaseUnitsToDisplay(baseUnits: bigint): DisplayUnits {
  return asDisplayUnits(fromSatoshis(baseUnits.toString()));
}

/** Six leading zeros is the protocol minimum, so such a txid almost certainly carries ZELD. */
export function isLikelyZeldTxid(txid: string): boolean {
  return txid.toLowerCase().startsWith('000000');
}
