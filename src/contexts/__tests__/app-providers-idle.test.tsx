import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/core/settings';

const mockLockKeychain = vi.fn().mockResolvedValue(undefined);
const mockExpireSessionIfNeeded = vi.fn().mockResolvedValue(false);
const mockSetLastActiveTime = vi.fn().mockResolvedValue(undefined);

vi.mock('@/contexts/wallet-context', () => ({
  WalletProvider: ({ children }: { children: React.ReactNode }) => children,
  useWallet: () => ({
    setLastActiveTime: mockSetLastActiveTime,
    lockKeychain: mockLockKeychain,
    expireSessionIfNeeded: mockExpireSessionIfNeeded,
    isLoading: false,
    authState: 'UNLOCKED',
    keychainLocked: false,
    hardwareOperationInProgress: false,
  }),
}));

vi.mock('@/contexts/settings-context', () => ({
  SettingsProvider: ({ children }: { children: React.ReactNode }) => children,
  useSettings: () => ({
    settings: { ...DEFAULT_SETTINGS, autoLockTimer: '1m' as const },
    isLoading: false,
    refreshSettings: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { AppProviders } from '@/contexts/app-providers';

describe('IdleTimerWrapper multi-surface idle handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockExpireSessionIfNeeded.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the background to expire the session instead of unconditionally locking', async () => {
    render(
      <AppProviders>
        <div>active surface</div>
      </AppProviders>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(mockExpireSessionIfNeeded).toHaveBeenCalledTimes(1);
    expect(mockLockKeychain).not.toHaveBeenCalled();
  });

  it('keeps reporting activity after a non-locking idle check when another surface kept the session alive', async () => {
    render(
      <AppProviders>
        <div>active surface</div>
      </AppProviders>,
    );

    // Local timer fires, background sees another surface was active and returns false.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockExpireSessionIfNeeded).toHaveBeenCalledTimes(1);
    mockSetLastActiveTime.mockClear();

    // User returns to this surface: activity must resume reporting to the background.
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousedown'));
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(mockSetLastActiveTime).toHaveBeenCalledTimes(1);
  });
});
