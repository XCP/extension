import { CacheTTL, cachedFetch, KeyedTTLCache } from '@/core/api/cache';
import { apiClient } from '@/core/api/client';
import {
  EXTENDED_ESPLORA_BASES,
  fetchEsplora,
  resetEsploraHealth,
  TRUSTED_ESPLORA_BASES,
} from '@/core/bitcoin/esplora';
import { parseConsensusTransaction } from '@/core/bitcoin/rawTransaction';
import { runCounterpartyRequest } from '@/core/counterparty/api';
import { getActiveSettings } from '@/core/settings';

// UTXOs can change with each block but short cache prevents API spam
const utxoCache = new KeyedTTLCache<string, UTXO[]>(CacheTTL.MEDIUM);
const inflightUtxoRequests = new Map<string, Promise<UTXO[]>>();

// Confirmed transactions are immutable - use long TTL
const txCache = new KeyedTTLCache<string, BitcoinTransactionWithStatus | null>(CacheTTL.VERY_LONG);
const inflightTxRequests = new Map<string, Promise<BitcoinTransactionWithStatus | null>>();

// Transaction hex is immutable once fetched - use long TTL
const rawTxCache = new KeyedTTLCache<string, string | null>(CacheTTL.VERY_LONG);
const inflightRawTxRequests = new Map<string, Promise<string | null>>();

// Short-lived index of confirmed block heights observed via fetchUTXOs.
// Used only for transactions already buried >= 2 blocks beneath counterpartyHeight to avoid
// bursting per-input explorer status queries right after compose.
const confirmedBlockHeightCache = new KeyedTTLCache<string, number>(CacheTTL.MEDIUM);

// Bound concurrent explorer status lookups so multi-input transactions do not trigger 429 bursts.
const MAX_CONCURRENT_STATUS_LOOKUPS = 4;
let activeStatusLookups = 0;
const statusLookupQueue: Array<() => void> = [];

async function withStatusSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeStatusLookups >= MAX_CONCURRENT_STATUS_LOOKUPS) {
    await new Promise<void>((resolve) => {
      statusLookupQueue.push(resolve);
    });
  }
  activeStatusLookups += 1;
  try {
    return await task();
  } finally {
    activeStatusLookups -= 1;
    const next = statusLookupQueue.shift();
    if (next) next();
  }
}

function recordConfirmedBlockHeight(txid: string, blockHeight: number | undefined): void {
  if (typeof blockHeight === 'number' && Number.isSafeInteger(blockHeight) && blockHeight > 0) {
    confirmedBlockHeightCache.set(txid.toLowerCase(), blockHeight);
  }
}

/**
 * Returns a recently observed confirmed block height for `txid` without making a network request,
 * or null if not cached. Callers must still verify that the height is safely buried beneath the
 * Counterparty ledger tip before skipping a live status lookup.
 */
export function getCachedConfirmedBlockHeight(txid: string): number | null {
  return confirmedBlockHeightCache.get(txid.toLowerCase());
}

/**
 * Clears the UTXO cache for a specific address or all addresses.
 * Call this after broadcasting a transaction to ensure fresh data.
 */
export function clearUtxoCache(address?: string): void {
  if (address) {
    utxoCache.invalidate(address);
  } else {
    utxoCache.invalidateAll();
  }
  confirmedBlockHeightCache.invalidateAll();
}

/**
 * Clears all Bitcoin-related caches (UTXOs, transactions, raw tx hex).
 * Call this after broadcasting a transaction to ensure fresh data.
 */
export function clearBitcoinCaches(): void {
  utxoCache.invalidateAll();
  txCache.invalidateAll();
  rawTxCache.invalidateAll();
  confirmedBlockHeightCache.invalidateAll();
  resetEsploraHealth();
}

/**
 * Bitcoin transaction details from the Counterparty API.
 */
export interface BitcoinTransaction {
  hex: string;
  txid: string;
  version: number;
  locktime: number;
  size: number;
  vsize: number;
  weight: number;
  vin: Array<{
    txid: string;
    vout: number;
    scriptSig?: { asm: string; hex: string };
    txinwitness?: string[];
    sequence: number;
  }>;
  vout: Array<{
    value: number;
    n: number;
    scriptPubKey: {
      asm: string;
      hex: string;
      type: string;
      address?: string;
    };
  }>;
}

/**
 * Interface representing an Unspent Transaction Output (UTXO).
 */
export interface UTXO {
  txid: string;
  vout: number;
  status: {
    confirmed: boolean;
    block_height: number;
    block_hash: string;
    block_time: number;
  };
  value: number;
}

/**
 * Transaction status from mempool.space.
 */
interface MempoolTxStatus {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
}

/**
 * Extended Bitcoin transaction with status information.
 */
export interface BitcoinTransactionWithStatus extends BitcoinTransaction {
  status?: MempoolTxStatus;
  blocktime?: number;
}

/**
 * Type guard to validate UTXO array structure.
 */
function isValidUtxoArray(data: unknown): data is UTXO[] {
  if (!Array.isArray(data)) {
    return false;
  }
  // Validate first item if array is not empty (avoid checking all items for performance)
  if (data.length > 0) {
    const first = data[0];
    return (
      typeof first === 'object' &&
      first !== null &&
      typeof first.txid === 'string' &&
      typeof first.vout === 'number' &&
      typeof first.value === 'number'
    );
  }
  return true;
}

/**
 * Fetches the UTXOs for a given Bitcoin address.
 * Uses mempool.space API with fallback to blockstream.info for reliability.
 * Results are cached for 30 seconds to reduce API load.
 * Note: We use external explorers instead of the Counterparty Bitcoin proxy
 * because the proxy may not index all UTXOs (only those with Counterparty activity).
 *
 * @param address - The Bitcoin address to fetch UTXOs for.
 * @param signal - Optional AbortSignal for cancelling the request.
 *                 Note: If a cached result exists, signal is ignored (instant return).
 *                 If another request is in-flight, signal won't cancel the shared request.
 * @returns A promise that resolves to an array of UTXO objects.
 */
export async function fetchUTXOs(address: string, signal?: AbortSignal): Promise<UTXO[]> {
  return cachedFetch(
    utxoCache,
    inflightUtxoRequests,
    address,
    async () => {
      const utxos = await fetchEsplora<UTXO[]>(`/address/${address}/utxo`, {
        bases: EXTENDED_ESPLORA_BASES,
        signal,
        validate: isValidUtxoArray,
      });

      if (!utxos) {
        throw new Error('Failed to fetch UTXOs.');
      }

      for (const utxo of utxos) {
        if (utxo.status?.confirmed) {
          recordConfirmedBlockHeight(utxo.txid, utxo.status.block_height);
        }
      }

      return utxos;
    }
  );
}

/**
 * Formats the `inputs_set` parameter for the Counterparty API from a list of UTXOs.
 *
 * @param utxos - An array of UTXO objects.
 * @returns A string representing the `inputs_set`, formatted as "txid:vout,txid:vout,..."
 */
export function formatInputsSet(utxos: UTXO[]): string {
  return utxos.map((utxo) => `${utxo.txid}:${utxo.vout}`).join(',');
}

/**
 * Gets a specific UTXO by its transaction ID and output index from a list of UTXOs.
 *
 * @param utxos - Array of UTXOs to search through
 * @param txid - The transaction ID to look for
 * @param vout - The output index within the transaction
 * @returns The matching UTXO or undefined if not found
 */
export function getUtxoByTxid(utxos: UTXO[], txid: string, vout: number): UTXO | undefined {
  return utxos.find((utxo) => utxo.txid === txid && utxo.vout === vout);
}

/**
 * Fetches the raw transaction hex for a given txid.
 * Tries mempool.space first — a bare hex answer, far smaller than the node's decoded transaction,
 * and not queued behind the wallet's other Counterparty reads — then falls back to the Counterparty
 * API, paced by its gate. An answer counts only if its bytes hash to the txid asked for: a source
 * that returns anything else is passed over for the next one, and is never cached.
 * Results are cached for 10 minutes (transactions are immutable once fetched).
 *
 * @param txid - Transaction ID in hex.
 * @returns A promise that resolves to the raw transaction hex string or null if not found.
 */
export async function fetchPreviousRawTransaction(txid: string): Promise<string | null> {
  const normalizedTxid = txid.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedTxid)) return null;
  return cachedFetch(
    rawTxCache,
    inflightRawTxRequests,
    normalizedTxid,
    async () => {
      const rawHex = await fetchEsplora<string>(`/tx/${normalizedTxid}/hex`, {
        bases: EXTENDED_ESPLORA_BASES,
        validate: (data): data is string => typeof data === 'string' && hashesTo(data, normalizedTxid),
      });
      if (rawHex !== null) {
        return rawHex.trim().toLowerCase();
      }

      try {
        const settings = getActiveSettings();
        const response = await runCounterpartyRequest(() => apiClient.get<{ result: BitcoinTransaction }>(
          `${settings.counterpartyApiBase}/v2/bitcoin/transactions/${normalizedTxid}`,
          { retries: 1 }
        ));

        const hex = response.data?.result?.hex;
        if (typeof hex === 'string' && hashesTo(hex, normalizedTxid)) {
          return hex.trim().toLowerCase();
        }
      } catch {
        // All sources failed
      }

      return null;
    },
    // Only cache non-null results
    (result) => result !== null
  );
}

/** Whether `rawHex` is a transaction whose txid is `txid` (lowercase display order). */
function hashesTo(rawHex: string, txid: string): boolean {
  const trimmed = rawHex.trim();
  if (trimmed.length === 0 || !/^[0-9a-f]+$/i.test(trimmed)) return false;
  try {
    return parseConsensusTransaction(trimmed).id === txid;
  } catch {
    return false;
  }
}

/**
 * Chain status for one transaction, straight from trusted Esplora mirrors (`mempool.space` with
 * `blockstream.info` failover), uncached.
 *
 * For callers asking "has this confirmed yet" — where a cached "no" is exactly the wrong answer,
 * which rules out `fetchBitcoinTransaction`'s ten-minute cache. Null means no explorer could
 * answer; callers must treat that as unknown, never as unconfirmed.
 */
export async function fetchTransactionChainStatus(txid: string): Promise<MempoolTxStatus | null> {
  return withStatusSlot(() => fetchEsplora<MempoolTxStatus>(`/tx/${txid}/status`, {
    bases: TRUSTED_ESPLORA_BASES,
    validate: (data): data is MempoolTxStatus =>
      typeof data === 'object' && data !== null && typeof (data as MempoolTxStatus).confirmed === 'boolean',
  }));
}

/**
 * Fetches detailed Bitcoin transaction information for a given txid.
 * Includes confirmation status and block time from Esplora mirrors.
 * Results are cached for 10 minutes (transactions are immutable once confirmed).
 *
 * @param txid - Transaction ID in hex.
 * @returns A promise that resolves to the Bitcoin transaction details or null if not found.
 */
export async function fetchBitcoinTransaction(txid: string): Promise<BitcoinTransactionWithStatus | null> {
  return cachedFetch(
    txCache,
    inflightTxRequests,
    txid,
    async () => {
      try {
        const settings = getActiveSettings();

        // Fetch from both Counterparty API and Esplora status in parallel
        const [counterpartyResponse, mempoolResponse] = await Promise.all([
          runCounterpartyRequest(() => apiClient.get<{ result: BitcoinTransaction }>(
            `${settings.counterpartyApiBase}/v2/bitcoin/transactions/${txid}`,
            { retries: 1 }
          )),
          fetchTransactionChainStatus(txid).catch(() => null),
        ]);

        if (counterpartyResponse.data && counterpartyResponse.data.result) {
          const result: BitcoinTransactionWithStatus = counterpartyResponse.data.result;

          // Add status info from mempool.space if available
          if (mempoolResponse) {
            result.status = mempoolResponse;
            result.blocktime = mempoolResponse.block_time;
          }

          return result;
        } else {
          console.error(`Transaction details not found for txid: ${txid}`);
          return null;
        }
      } catch (error) {
        console.error(`Error fetching Bitcoin transaction for txid ${txid}:`, error);
        return null;
      }
    },
    // Only cache confirmed transactions (unconfirmed status can change at the next block)
    (result) => result !== null && result.status?.confirmed === true
  );
}
