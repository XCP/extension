import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { deliverProviderEvent, recordProviderTab, resetProviderTabsCache } from '@/platform/browser';
import { eventEmitterService } from '@/services/eventEmitterService';
import { announceReadinessToConnectedTabs } from '../announceReadiness';

const state = vi.hoisted(() => ({
  unlocked: false,
  activeAddress: 'bc1qactive' as string | undefined,
  connectedOrigins: [] as string[],
}));

vi.mock('@/services/walletService', () => ({
  getWalletService: () => ({
    isKeychainUnlocked: vi.fn(async () => state.unlocked),
    getActiveAddress: vi.fn(async () => (state.activeAddress ? { address: state.activeAddress } : undefined)),
  }),
}));

vi.mock('@/services/connectionService', () => ({
  getConnectionService: () => ({
    getConnectedOrigins: vi.fn(async () => state.connectedOrigins),
  }),
}));

describe('announceReadinessToConnectedTabs', () => {
  const emitted: Array<{ origin: string; event: string; data: unknown }> = [];
  const runtime: { lastError?: { message: string } } = {};
  const sendMessage = vi.fn((_tabId: number, _msg: unknown, cb: (res: unknown) => void) => {
    runtime.lastError = undefined;
    cb({ received: true });
  });

  beforeEach(() => {
    fakeBrowser.reset();
    resetProviderTabsCache();
    state.unlocked = false;
    state.activeAddress = 'bc1qactive';
    state.connectedOrigins = [];
    emitted.length = 0;
    sendMessage.mockClear();
    vi.stubGlobal('chrome', { storage: fakeBrowser.storage, tabs: { sendMessage }, runtime });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('announces accountsChanged: [] on locked wake to origins that still hold announced accounts, then stays silent', async () => {
    await recordProviderTab(1, 'https://dapp.example');
    await deliverProviderEvent('https://dapp.example', 'accountsChanged', ['bc1qold']);
    await recordProviderTab(2, 'https://already-empty.example');
    await deliverProviderEvent('https://already-empty.example', 'accountsChanged', []);

    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
      void deliverProviderEvent(payload.origin, payload.event, payload.data);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      state.unlocked = false;
      await announceReadinessToConnectedTabs();
      expect(emitted).toEqual([
        { origin: 'https://dapp.example', event: 'accountsChanged', data: [] },
      ]);

      // Wait for async deliverProviderEvent to record [] in session storage.
      await new Promise((resolve) => setTimeout(resolve, 10));
      emitted.length = 0;

      // Subsequent locked wake must send nothing.
      await announceReadinessToConnectedTabs();
      expect(emitted).toEqual([]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });

  it('re-announces active account on unlocked wake only when it differs from last announcement', async () => {
    await deliverProviderEvent('https://stale.example', 'accountsChanged', []);
    await deliverProviderEvent('https://current.example', 'accountsChanged', ['bc1qactive']);
    state.unlocked = true;
    state.connectedOrigins = ['https://stale.example', 'https://current.example'];

    const handler = (payload: { origin: string; event: string; data: unknown }) => {
      emitted.push(payload);
    };
    eventEmitterService.on('emit-provider-event', handler);
    try {
      await announceReadinessToConnectedTabs();
      expect(emitted).toEqual([
        { origin: 'https://stale.example', event: 'accountsChanged', data: ['bc1qactive'] },
      ]);
    } finally {
      eventEmitterService.off('emit-provider-event', handler);
    }
  });
});
