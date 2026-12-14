/**
 * Utilities for fetching the current Bitcoin block height with sticky Esplora failover.
 */

import { CacheTTL, TTLCache } from '@/core/api/cache';
import { apiClient } from '@/core/api/client';
import {
  ESPLORA_FALLBACK_TIMEOUT_MS,
  fetchEsplora,
  resetEsploraHealth,
  TRUSTED_ESPLORA_BASES,
} from '@/core/bitcoin/esplora';
import { DataFetchError } from '@/core/errors';

/**
 * Cache for block height with request deduplication.
 * 10 minute TTL - block height changes slowly (~10 min per block).
 * Prevents duplicate API calls when multiple components request block height simultaneously.
 */
const blockHeightCache = new TTLCache<number>(CacheTTL.VERY_LONG);
let inflightRequest: Promise<number> | null = null;

function parsePositiveBlockHeight(data: unknown): number | null {
  const raw = typeof data === 'number' ? String(data) : typeof data === 'string' ? data.trim() : '';
  if (!/^\d+$/.test(raw)) return null;
  const height = Number.parseInt(raw, 10);
  return Number.isSafeInteger(height) && height > 0 ? height : null;
}

/**
 * Clears the block height cache. Useful for testing.
 */
export function clearBlockHeightCache(): void {
  blockHeightCache.invalidate();
  inflightRequest = null;
  resetEsploraHealth();
}

/**
 * Fetch block height from Blockstream API
 */
export async function fetchFromBlockstream(): Promise<number> {
  const response = await apiClient.get<string>('https://blockstream.info/api/blocks/tip/height', {
    retries: 0,
    reportStatus: false,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
  });
  const height = parsePositiveBlockHeight(response.data);
  if (height === null) {
    throw new DataFetchError('Invalid block height data', 'blockstream.info', {
      endpoint: '/api/blocks/tip/height',
    });
  }
  return height;
}

/**
 * Fetch block height from Mempool.space API
 */
export async function fetchFromMempoolSpace(): Promise<number> {
  const response = await apiClient.get<string>('https://mempool.space/api/blocks/tip/height', {
    retries: 0,
    reportStatus: false,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
  });
  const height = parsePositiveBlockHeight(response.data);
  if (height === null) {
    throw new DataFetchError('Invalid block height data', 'mempool.space', {
      endpoint: '/api/blocks/tip/height',
    });
  }
  return height;
}

/**
 * Fetch block height from Blockchain.info API
 */
export async function fetchFromBlockchainInfo(): Promise<number> {
  const response = await apiClient.get<string>('https://blockchain.info/q/getblockcount', {
    retries: 0,
    reportStatus: false,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
  });
  const height = parsePositiveBlockHeight(response.data);
  if (height === null) {
    throw new DataFetchError('Invalid block height data', 'blockchain.info', {
      endpoint: '/q/getblockcount',
    });
  }
  return height;
}

/**
 * Internal fetch function with sticky Esplora failover and blockchain.info fallback.
 * Avoids uncanceled multi-host racing and duplicate sequential replays.
 */
async function fetchBlockHeightWithFallback(): Promise<number> {
  const rawEsplora = await fetchEsplora<string | number>('/blocks/tip/height', {
    bases: TRUSTED_ESPLORA_BASES,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
    validate: (data): data is string | number => parsePositiveBlockHeight(data) !== null,
  });
  if (rawEsplora !== null) {
    const height = parsePositiveBlockHeight(rawEsplora);
    if (height !== null) return height;
  }

  try {
    return await fetchFromBlockchainInfo();
  } catch (error) {
    console.error('All block height fetching methods failed:', error);
    throw new DataFetchError('Failed to fetch current block height', 'block-height');
  }
}

/**
 * Gets the current block height, using cache if available and not expired.
 * Deduplicates concurrent requests - only one API call when multiple callers request simultaneously.
 *
 * @param forceRefresh - If true, ignores cache and fetches fresh data
 * @returns The current block height
 */
export async function getCurrentBlockHeight(forceRefresh = false): Promise<number> {
  // Invalidate cache if forced refresh
  if (forceRefresh) {
    blockHeightCache.invalidate();
  }

  // Check cache first (TTLCache handles expiry)
  const cached = blockHeightCache.get();
  if (cached !== null) {
    return cached;
  }

  // Deduplicate concurrent requests - share the same promise
  if (inflightRequest !== null) {
    return inflightRequest;
  }

  // Execute fetch and cache result
  inflightRequest = fetchBlockHeightWithFallback();
  try {
    const height = await inflightRequest;
    blockHeightCache.set(height);
    return height;
  } finally {
    inflightRequest = null;
  }
}