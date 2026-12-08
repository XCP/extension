import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearApiCache,
  clearApiCacheMatching,
} from '@/core/counterparty/api';
import {
  getCachedApiValue,
  setApiCacheBacking,
  setCachedApiValue,
} from '@/core/counterparty/apiCache';
import { createSessionApiCache } from '@/platform/storage/sessionApiCache';

describe('sessionApiCache', () => {
  let store: Record<string, unknown>;
  let originalChrome: typeof globalThis.chrome;

  beforeEach(() => {
    store = {};
    originalChrome = globalThis.chrome;
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(store, items);
          }),
        },
      },
    });
    clearApiCache();
    setApiCacheBacking(null);
  });

  afterEach(() => {
    setApiCacheBacking(null);
    clearApiCache();
    vi.stubGlobal('chrome', originalChrome);
    vi.restoreAllMocks();
  });

  it('persists entries across memory cache resets (simulating popup close/reopen)', async () => {
    const backing = createSessionApiCache();
    setApiCacheBacking(backing);

    setCachedApiValue('https://api.counterparty.io/v2/assets/XCP', { asset: 'XCP', divisible: true }, 60_000);
    // Let the serialized storage write settle
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Detach, clear in-memory cache (simulating a fresh popup document), then reattach
    setApiCacheBacking(null);
    clearApiCache();
    setApiCacheBacking(createSessionApiCache());

    const hit = await getCachedApiValue<{ asset: string; divisible: boolean }>(
      'https://api.counterparty.io/v2/assets/XCP'
    );
    expect(hit).toEqual({ asset: 'XCP', divisible: true });
  });

  it('respects TTL expiration and drops expired persisted entries', async () => {
    const backing = createSessionApiCache();
    backing.set('expired-key', { data: { ok: true }, timestamp: Date.now() - 120_000, ttlMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(await backing.get('expired-key')).toBeNull();
  });

  it('clears matching keys from both memory and session storage on invalidation', async () => {
    const backing = createSessionApiCache();
    setApiCacheBacking(backing);

    setCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qabc/balances', [1], 60_000);
    setCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qxyz/balances', [2], 60_000);
    await new Promise((resolve) => setTimeout(resolve, 10));

    clearApiCacheMatching('bc1qabc');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Fresh reader confirms bc1qabc is evicted while bc1qxyz survives
    setApiCacheBacking(null);
    clearApiCache();
    setApiCacheBacking(createSessionApiCache());

    expect(await getCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qabc/balances')).toBeNull();
    expect(await getCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qxyz/balances')).toEqual([2]);
  });

  it('waits for pending clearMatching before answering an immediate get (refresh race)', async () => {
    const backing = createSessionApiCache();
    setApiCacheBacking(backing);

    setCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qrefresh/balances', ['stale'], 60_000);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Clear and read back immediately without waiting for storage.set to settle
    clearApiCacheMatching('bc1qrefresh');
    expect(await getCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qrefresh/balances')).toBeNull();
  });

  it('fails open when chrome.storage.session throws', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: vi.fn(async () => { throw new Error('quota exceeded'); }),
          set: vi.fn(async () => { throw new Error('quota exceeded'); }),
        },
      },
    });
    const backing = createSessionApiCache();
    backing.set('k', { data: 1, timestamp: Date.now(), ttlMs: 60_000 });
    expect(await backing.get('k')).toBeNull();
  });
});
