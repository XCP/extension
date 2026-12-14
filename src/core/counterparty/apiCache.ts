/**
 * Shared response cache for Counterparty API reads (`api.ts`, `capabilities.ts`, `transaction.ts`).
 *
 * Keeps an in-memory bounded Map plus an optional cross-context backing (registered by the
 * extension's popup and background entrypoints) so closing and reopening the popup does not
 * discard short-lived responses and hammer `api.counterparty.io`.
 */

export const DEFAULT_API_CACHE_TTL_MS = 60_000; // 60 seconds
/** Longer TTL for mostly-immutable metadata (single asset details, confirmed tx details, unpack). */
export const METADATA_CACHE_TTL_MS = 10 * 60_000; // 10 minutes

const MAX_CACHE_ENTRIES = 500;

export interface ApiCacheEntry<T> {
  data: T;
  timestamp: number;
  ttlMs: number;
}

export interface ApiCacheBacking {
  get<T>(key: string): Promise<ApiCacheEntry<T> | null>;
  set<T>(key: string, entry: ApiCacheEntry<T>): void;
  clear(): void;
  clearMatching(pattern: string): void;
}

const memoryCache = new Map<string, ApiCacheEntry<unknown>>();
let cacheBacking: ApiCacheBacking | null = null;

/**
 * Register an optional cross-context cache backing.
 * Pass `null` to detach (e.g. in tests).
 */
export function setApiCacheBacking(backing: ApiCacheBacking | null): void {
  cacheBacking = backing;
}

function getEntryFromMemory<T>(key: string): ApiCacheEntry<T> | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > entry.ttlMs) {
    memoryCache.delete(key);
    return null;
  }
  return entry as ApiCacheEntry<T>;
}

function setInMemory<T>(key: string, entry: ApiCacheEntry<T>): void {
  // Re-setting an existing key must not count as growth, so delete first: Map preserves insertion
  // order, and deleting then setting also moves the entry to the newest position.
  memoryCache.delete(key);
  if (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next();
    if (!oldest.done) memoryCache.delete(oldest.value);
  }
  memoryCache.set(key, entry);
}

export async function getCachedApiEntry<T>(
  key: string,
  options?: { persist?: boolean },
): Promise<ApiCacheEntry<T> | null> {
  const inMem = getEntryFromMemory<T>(key);
  if (inMem !== null) return inMem;
  if (options?.persist === false || !cacheBacking) return null;
  const persisted = await cacheBacking.get<T>(key);
  if (!persisted || Date.now() - persisted.timestamp > persisted.ttlMs) return null;
  setInMemory(key, persisted);
  return persisted;
}

export async function getCachedApiValue<T>(
  key: string,
  options?: { persist?: boolean },
): Promise<T | null> {
  const entry = await getCachedApiEntry<T>(key, options);
  return entry ? entry.data : null;
}

export function setCachedApiValue<T>(
  key: string,
  data: T,
  ttlMs: number = DEFAULT_API_CACHE_TTL_MS,
  options?: { persist?: boolean },
): void {
  const entry: ApiCacheEntry<T> = { data, timestamp: Date.now(), ttlMs };
  setInMemory(key, entry);
  if (options?.persist !== false) {
    cacheBacking?.set(key, entry);
  }
}

export function clearSharedApiCache(): void {
  memoryCache.clear();
  cacheBacking?.clear();
}

/**
 * Drop only this context's in-memory cache entries without rewriting the shared storage backing.
 * Used when another context (e.g., background broadcast settlement) already cleared the backing
 * and signaled this document to drop its own stale heap entries.
 */
export function clearMemoryApiCache(): void {
  memoryCache.clear();
}

export function clearSharedApiCacheMatching(pattern: string): void {
  for (const key of memoryCache.keys()) {
    if (key.includes(pattern)) {
      memoryCache.delete(key);
    }
  }
  cacheBacking?.clearMatching(pattern);
}
