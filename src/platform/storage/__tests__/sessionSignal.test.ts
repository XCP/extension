import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { storage } from '#imports';
import {
  emitVaultSessionSignal,
  VAULT_SESSION_SIGNAL_KEY,
  type VaultSessionEvent,
  type VaultSessionSignal,
  watchVaultSessionSignal,
} from '@/platform/storage/sessionSignal';

describe('sessionSignal', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses local storage only and never attaches a session storage listener', () => {
    const sessionWatchSpy = vi.spyOn(fakeBrowser.storage.session.onChanged, 'addListener');
    const localWatchSpy = vi.spyOn(fakeBrowser.storage.local.onChanged, 'addListener');

    const unwatch = watchVaultSessionSignal(() => {});
    try {
      expect(sessionWatchSpy).not.toHaveBeenCalled();
      expect(localWatchSpy).toHaveBeenCalled();
    } finally {
      unwatch();
    }
  });

  it('delivers monotonic locked, unlocked, and reset signals even within the same millisecond', async () => {
    const events: VaultSessionEvent[] = [];
    const epochs: number[] = [];
    const unwatch = watchVaultSessionSignal((event) => {
      events.push(event);
    });

    try {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

      await emitVaultSessionSignal('unlocked');
      epochs.push((await storage.getItem<VaultSessionSignal>(VAULT_SESSION_SIGNAL_KEY))!.epoch);
      await emitVaultSessionSignal('locked');
      epochs.push((await storage.getItem<VaultSessionSignal>(VAULT_SESSION_SIGNAL_KEY))!.epoch);
      await emitVaultSessionSignal('reset');
      epochs.push((await storage.getItem<VaultSessionSignal>(VAULT_SESSION_SIGNAL_KEY))!.epoch);

      await vi.waitFor(() => {
        expect(events).toEqual(['unlocked', 'locked', 'reset']);
      });
      expect(epochs[1]!).toBeGreaterThan(epochs[0]!);
      expect(epochs[2]!).toBeGreaterThan(epochs[1]!);
    } finally {
      unwatch();
    }
  });
});
