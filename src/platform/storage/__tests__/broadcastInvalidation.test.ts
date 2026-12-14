import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { storage } from '#imports';
import * as balanceCache from '@/core/bitcoin/balance';
import * as utxoCache from '@/core/bitcoin/utxo';
import {
  type ApiCacheBacking,
  clearSharedApiCache,
  getCachedApiValue,
  setApiCacheBacking,
  setCachedApiValue,
} from '@/core/counterparty/apiCache';
import * as zeldApi from '@/core/zeld/api';
import {
  BROADCAST_EPOCH_KEY,
  type BroadcastSignal,
  clearLocalRuntimeCaches,
  signalBroadcastSettled,
  watchBroadcastInvalidation,
} from '@/platform/storage/broadcastInvalidation';

describe('broadcastInvalidation', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    clearSharedApiCache();
    setApiCacheBacking(null);
  });

  afterEach(() => {
    setApiCacheBacking(null);
    vi.restoreAllMocks();
  });

  it('uses local storage only and never attaches a session storage listener', () => {
    const sessionWatchSpy = vi.spyOn(fakeBrowser.storage.session.onChanged, 'addListener');
    const localWatchSpy = vi.spyOn(fakeBrowser.storage.local.onChanged, 'addListener');

    const unwatch = watchBroadcastInvalidation();
    try {
      expect(sessionWatchSpy).not.toHaveBeenCalled();
      expect(localWatchSpy).toHaveBeenCalled();
    } finally {
      unwatch();
    }
  });

  it('flushes in-memory runtime caches without rewriting the shared storage backing when another context signals broadcast', async () => {
    const backing: ApiCacheBacking = {
      get: vi.fn(async () => null),
      set: vi.fn(),
      clear: vi.fn(),
      clearMatching: vi.fn(),
    };
    setApiCacheBacking(backing);
    setCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qtest/balances', { ok: true });

    const clearBitcoinSpy = vi.spyOn(utxoCache, 'clearBitcoinCaches');
    const clearBalanceSpy = vi.spyOn(balanceCache, 'clearBalanceCache');
    const clearZeldSpy = vi.spyOn(zeldApi, 'clearZeldCaches');

    const unwatch = watchBroadcastInvalidation(clearLocalRuntimeCaches);
    try {
      // Simulate another extension context (e.g., background worker) signaling a settled broadcast.
      await storage.setItem<BroadcastSignal>(BROADCAST_EPOCH_KEY, {
        epoch: Date.now() + 10_000,
        writer: 'other-context-id',
      });

      await vi.waitFor(() => {
        expect(clearBitcoinSpy).toHaveBeenCalledTimes(1);
      });
      expect(clearBalanceSpy).toHaveBeenCalledTimes(1);
      expect(clearZeldSpy).toHaveBeenCalledTimes(1);
      // In-memory entry was dropped without calling backing.clear() (which would race with fresh writes).
      expect(backing.clear).not.toHaveBeenCalled();
      expect(await getCachedApiValue('https://api.counterparty.io/v2/addresses/bc1qtest/balances', { persist: false })).toBeNull();
    } finally {
      unwatch();
    }
  });

  it('writes a strictly monotonic writer-tagged local epoch without self-flushing, while still invalidating on a same-epoch write from another context', async () => {
    const onInvalidated = vi.fn();
    const unwatch = watchBroadcastInvalidation(onInvalidated);
    try {
      await signalBroadcastSettled();
      const first = await storage.getItem<BroadcastSignal>(BROADCAST_EPOCH_KEY);
      await signalBroadcastSettled();
      const second = await storage.getItem<BroadcastSignal>(BROADCAST_EPOCH_KEY);

      expect(typeof first?.epoch).toBe('number');
      expect(typeof second?.epoch).toBe('number');
      expect(second!.epoch).toBeGreaterThan(first!.epoch);
      expect(second!.writer).toBe(first!.writer);
      expect(onInvalidated).not.toHaveBeenCalled();

      // Even if another context writes the exact same epoch in the same millisecond, a distinct
      // writer id still triggers invalidation.
      await storage.setItem<BroadcastSignal>(BROADCAST_EPOCH_KEY, {
        epoch: second!.epoch,
        writer: 'peer-context-writer',
      });
      await vi.waitFor(() => {
        expect(onInvalidated).toHaveBeenCalledTimes(1);
      });
    } finally {
      unwatch();
    }
  });
});
