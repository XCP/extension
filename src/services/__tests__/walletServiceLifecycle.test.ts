import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/core/settings';
import { eventEmitterService } from '@/services/eventEmitterService';
import { getWalletService } from '@/services/walletService';

const mocks = vi.hoisted(() => ({
  connectedWebsites: ['https://app.example', 'https://other.example'] as string[],
  unlocked: true,
  updatePasswordImpl: null as null | ((current: string, next: string) => Promise<void>),
  resetKeychainImpl: null as null | ((password: string) => Promise<void>),
}));

vi.mock('@/platform/proxy/server', () => ({
  defineProxyServer: (_name: string, factory: () => unknown) => [factory, factory],
}));

vi.mock('@/platform/walletManager', () => ({
  walletManager: {
    getSettings: vi.fn(() => ({
      ...DEFAULT_SETTINGS,
      connectedWebsites: mocks.unlocked ? [...mocks.connectedWebsites] : [],
    })),
    isKeychainUnlocked: vi.fn(async () => mocks.unlocked),
    lockKeychain: vi.fn(async () => {
      mocks.unlocked = false;
    }),
    updatePassword: vi.fn(async (current: string, next: string) => {
      if (mocks.updatePasswordImpl) return mocks.updatePasswordImpl(current, next);
      mocks.unlocked = false;
    }),
    resetKeychain: vi.fn(async (password: string) => {
      if (mocks.resetKeychainImpl) return mocks.resetKeychainImpl(password);
      mocks.unlocked = false;
    }),
    getActiveWallet: vi.fn(() => undefined),
  },
}));

vi.mock('@/platform/auth/sessionManager', () => ({
  registerSessionExpiredHandler: vi.fn(),
  setLastActiveTime: vi.fn(async () => {}),
}));

describe('walletService password rotation and reset dApp notifications', () => {
  const emitted: Array<{ origin: string; event: string; data: unknown }> = [];

  beforeEach(() => {
    mocks.connectedWebsites = ['https://app.example', 'https://other.example'];
    mocks.unlocked = true;
    mocks.updatePasswordImpl = null;
    mocks.resetKeychainImpl = null;
    emitted.length = 0;
  });

  it('notifies connected sites with accountsChanged: [] on updatePassword', async () => {
    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      await getWalletService().updatePassword('old-password', 'new-password');
      expect(emitted).toEqual([
        { origin: 'https://app.example', event: 'accountsChanged', data: [] },
        { origin: 'https://other.example', event: 'accountsChanged', data: [] },
      ]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });

  it('still notifies connected sites if master-key clear fails after locking during updatePassword', async () => {
    mocks.updatePasswordImpl = async () => {
      mocks.unlocked = false;
      throw new Error('Injected master key clear crash');
    };
    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      await expect(
        getWalletService().updatePassword('old-password', 'new-password'),
      ).rejects.toThrow('Injected master key clear crash');
      expect(emitted).toEqual([
        { origin: 'https://app.example', event: 'accountsChanged', data: [] },
        { origin: 'https://other.example', event: 'accountsChanged', data: [] },
      ]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });

  it('does not notify connected sites when updatePassword rejects before locking', async () => {
    mocks.updatePasswordImpl = async () => {
      throw new Error('Current password is incorrect');
    };
    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      await expect(
        getWalletService().updatePassword('wrong-password', 'new-password'),
      ).rejects.toThrow('Current password is incorrect');
      expect(emitted).toEqual([]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });

  it('notifies connected sites with accountsChanged: [] on resetKeychain', async () => {
    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      await getWalletService().resetKeychain('old-password');
      expect(emitted).toEqual([
        { origin: 'https://app.example', event: 'accountsChanged', data: [] },
        { origin: 'https://other.example', event: 'accountsChanged', data: [] },
      ]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });
});
