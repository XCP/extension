/**
 * Session-scoped persistent cache backing for Counterparty API reads.
 *
 * Popup documents are destroyed every time the user closes the extension popup, which previously
 * wiped the in-memory `api.ts` cache on every open and re-queried `api.counterparty.io` for
 * balances, UTXO probes, asset metadata, and `/v2/` capabilities.
 *
 * Backing the API cache with `chrome.storage.session` shares short-lived responses across popup
 * opens and between the popup and background worker while clearing automatically when the browser
 * session ends. Every storage failure fails open (returns null / no-ops) so storage issues never
 * break API reads.
 */

import type { ApiCacheBacking, ApiCacheEntry } from '@/core/counterparty/apiCache';

const STORAGE_KEY = 'xcp_counterparty_api_session_cache';
const MAX_PERSISTED_ENTRIES = 120;
const MAX_ENTRY_JSON_BYTES = 32_768;

type SerializedCacheMap = Record<string, ApiCacheEntry<unknown>>;

function getSessionStorage(): chrome.storage.SessionStorageArea | null {
  if (typeof chrome !== 'undefined' && chrome.storage?.session) {
    return chrome.storage.session;
  }
  return null;
}

function isValidEntry(value: unknown): value is ApiCacheEntry<unknown> {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ApiCacheEntry<unknown>>;
  return (
    typeof entry.timestamp === 'number'
    && Number.isFinite(entry.timestamp)
    && typeof entry.ttlMs === 'number'
    && entry.ttlMs > 0
    && 'data' in entry
  );
}

/**
 * Create a `chrome.storage.session`-backed `ApiCacheBacking`.
 *
 * Reads the persisted map once per context on demand, refreshes on invalidation, and serializes
 * writes in a single promise chain so concurrent `set` / `clear` calls cannot clobber each other.
 */
export function createSessionApiCache(): ApiCacheBacking {
  let writeChain: Promise<void> = Promise.resolve();

  async function readMap(): Promise<SerializedCacheMap> {
    const storage = getSessionStorage();
    if (!storage) return {};
    try {
      const result = await storage.get(STORAGE_KEY);
      const raw = result?.[STORAGE_KEY];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      return raw as SerializedCacheMap;
    } catch {
      return {};
    }
  }

  function enqueueWrite(mutator: (current: SerializedCacheMap) => SerializedCacheMap): void {
    const storage = getSessionStorage();
    if (!storage) return;
    writeChain = writeChain
      .then(async () => {
        const current = await readMap();
        const next = mutator(current);
        await storage.set({ [STORAGE_KEY]: next });
      })
      .catch(() => {
        // Storage quota or unavailable context: fail open and rely on in-memory cache.
      });
  }

  function pruneAndBound(map: SerializedCacheMap, now: number): SerializedCacheMap {
    const fresh: Array<[string, ApiCacheEntry<unknown>]> = [];
    for (const [key, entry] of Object.entries(map)) {
      if (isValidEntry(entry) && now - entry.timestamp <= entry.ttlMs) {
        fresh.push([key, entry]);
      }
    }
    if (fresh.length > MAX_PERSISTED_ENTRIES) {
      fresh.sort((a, b) => a[1].timestamp - b[1].timestamp);
      fresh.splice(0, fresh.length - MAX_PERSISTED_ENTRIES);
    }
    return Object.fromEntries(fresh);
  }

  return {
    async get<T>(key: string): Promise<ApiCacheEntry<T> | null> {
      // Wait for any in-flight set/clear/clearMatching mutation in this context so a manual
      // refresh (`clearApiCacheMatching` followed immediately by a refetch) cannot read stale data.
      await writeChain;
      const map = await readMap();
      const entry = map[key];
      if (!isValidEntry(entry)) return null;
      if (Date.now() - entry.timestamp > entry.ttlMs) return null;
      return entry as ApiCacheEntry<T>;
    },

    set<T>(key: string, entry: ApiCacheEntry<T>): void {
      try {
        // Skip oversized payloads (e.g., huge multi-page orderbooks) so session storage stays lean.
        if (JSON.stringify(entry).length > MAX_ENTRY_JSON_BYTES) return;
      } catch {
        return;
      }
      enqueueWrite((current) => {
        const now = Date.now();
        const next = pruneAndBound(current, now);
        next[key] = entry;
        return pruneAndBound(next, now);
      });
    },

    clear(): void {
      enqueueWrite(() => ({}));
    },

    clearMatching(pattern: string): void {
      enqueueWrite((current) => {
        const next: SerializedCacheMap = {};
        for (const [key, entry] of Object.entries(current)) {
          if (!key.includes(pattern)) {
            next[key] = entry;
          }
        }
        return next;
      });
    },
  };
}
