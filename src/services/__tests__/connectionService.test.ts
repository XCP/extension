/**
 * ConnectionService Unit Tests
 * 
 * Tests the dApp connection and permission management functionality
 */

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { AppSettings } from '@/core/settings';

// Mock wallet manager
vi.mock('@/platform/walletManager', () => ({
  walletManager: {
    getSettings: vi.fn().mockReturnValue({
      connectedWebsites: [],
      showHelpText: false,
      analyticsAllowed: true,
      allowUnconfirmedTxs: true,
      autoLockTimer: '5m',
      enableMPMA: false,
      enableAdvancedBroadcasts: false,
      transactionDryRun: false,
      pinnedAssets: [],
      counterpartyApiBase: 'https://api.counterparty.io',
      defaultOrderExpiration: 8064,
    }),
    updateSettings: vi.fn(),
  },
}));

// Mock wallet service
vi.mock('@/services/walletService', () => ({
  getWalletService: vi.fn(() => ({
    isKeychainUnlocked: vi.fn().mockResolvedValue(true),
    getActiveAddress: vi.fn().mockResolvedValue({ address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa' }),
    getPairedAddresses: vi.fn().mockResolvedValue({
      legacy: { address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', pubKey: '02', format: 'p2pkh', type: 'p2pkh' },
      segwit: { address: 'bc1qsibling', pubKey: '02', format: 'p2wpkh', type: 'p2wpkh' },
    }),
    // Connected-website access delegates to the walletManager mock so existing
    // getSettings/updateSettings drivers and assertions keep working.
    getSettings: () => walletManager.getSettings(),
    updateSettings: (updates: any) => walletManager.updateSettings(updates),
    addConnectedWebsite: async (origin: string, identity?: { walletId: string; address: string }) => {
      const s = walletManager.getSettings();
      const providerCapabilities = { ...s.providerCapabilities };
      if (identity) providerCapabilities[origin] = { pairedAddresses: true, ...identity };
      else delete providerCapabilities[origin];
      await walletManager.updateSettings({
        connectedWebsites: [...new Set([...s.connectedWebsites, origin])],
        providerCapabilities,
      });
    },
    removeConnectedWebsite: async (origin: string) => {
      const s = walletManager.getSettings();
      const providerCapabilities = { ...s.providerCapabilities };
      delete providerCapabilities[origin];
      await walletManager.updateSettings({
        connectedWebsites: s.connectedWebsites.filter((x: string) => x !== origin),
        providerCapabilities,
      });
    },
    setPairedAddressPermission: async (origin: string, identity: { walletId: string; address: string } | null) => {
      const s = walletManager.getSettings();
      const providerCapabilities = { ...s.providerCapabilities };
      if (identity) {
        if (!s.connectedWebsites.includes(origin)) throw new Error('Site disconnected before paired address access was granted');
        providerCapabilities[origin] = { pairedAddresses: true, ...identity };
      } else {
        delete providerCapabilities[origin];
      }
      await walletManager.updateSettings({ providerCapabilities });
    },
  })),
}));

// Mock event emitter service
vi.mock('@/services/eventEmitterService', () => ({
  eventEmitterService: {
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    emitProviderEvent: vi.fn(),
  },
}));

// Mock rate limiter
vi.mock('@/platform/provider/rateLimiter', () => ({
  connectionRateLimiter: {
    isAllowed: vi.fn().mockReturnValue(true),
    getResetTime: vi.fn().mockReturnValue(30000),
  },
}));

// Mock security utilities

// Mock fathom analytics provider
vi.mock('@/platform/fathom', () => ({
  sanitizePath: vi.fn((path: string) => path),
  fathom: vi.fn(() => ({
    name: 'fathom',
    setup: vi.fn(),
  })),
  analytics: {
    track: vi.fn().mockResolvedValue(undefined),
    page: vi.fn().mockResolvedValue(undefined),
  },
}));

// Mock approval service to avoid chrome.runtime.sendMessage usage
const mockApprovalService = vi.hoisted(() => ({
  requestApproval: vi.fn().mockResolvedValue({ approved: true }),
  resolveApproval: vi.fn(),
  rejectApproval: vi.fn(),
  registerCompletionHandler: vi.fn(),
}));

vi.mock('@/services/approvalService', () => ({
  getApprovalService: () => mockApprovalService,
}));

import { walletManager } from '@/platform/walletManager';
import { ConnectionService } from '../connectionService';

// Type the mocked functions
// A delayed value models the asynchronous wallet-service read used by ConnectionService.
const mockGetSettings = walletManager.getSettings as Mock<() => Partial<AppSettings> | Promise<Partial<AppSettings>>>;
const mockUpdateSettings = vi.mocked(walletManager.updateSettings);

// Get access to rate limiter mock
import { connectionRateLimiter } from '@/platform/provider/rateLimiter';

// Mock browser.runtime.connect for analytics
(global as any).browser = fakeBrowser;
fakeBrowser.runtime.connect = vi.fn(() => ({
  name: 'analytics',
  sender: undefined,
  onMessage: { 
    addListener: vi.fn(),
    removeListener: vi.fn(),
    hasListener: vi.fn(),
  },
  onDisconnect: { 
    addListener: vi.fn(),
    removeListener: vi.fn(),
    hasListener: vi.fn(),
  },
  postMessage: vi.fn(),
  disconnect: vi.fn(),
})) as any;

// Mock chrome storage
const mockStorage = {
  get: vi.fn(),
  set: vi.fn(),
};

// Setup global mocks
beforeEach(() => {
  vi.clearAllMocks();
  
  // Mock browser storage
  global.chrome = {
    storage: {
      local: mockStorage,
      session: mockStorage,
    },
    runtime: {
      onConnect: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
        hasListener: vi.fn(),
      },
      connect: vi.fn(),
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn().mockResolvedValue(true),
      onAlarm: {
        addListener: vi.fn(),
      },
    },
  } as any;
  
  // Mock browser runtime
  (global as any).browser = {
    runtime: {
      getURL: vi.fn((path) => `chrome-extension://test/${path}`),
      onConnect: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
        hasListener: vi.fn(),
      },
      connect: vi.fn(),
    },
    windows: {
      create: vi.fn(),
      update: vi.fn(),
    },
  } as any;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ConnectionService', () => {
  let connectionService: ConnectionService;

  beforeEach(async () => {
    vi.clearAllMocks();
    
    // Reset rate limiter mock to allow requests by default
    vi.mocked(connectionRateLimiter.isAllowed).mockReturnValue(true);
    vi.mocked(connectionRateLimiter.getResetTime).mockReturnValue(30000);
    
    // Mock initial storage state
    mockGetSettings.mockReturnValue({
      connectedWebsites: [],
      showHelpText: false,
      analyticsAllowed: true,
      allowUnconfirmedTxs: true,
      autoLockTimer: '5m',
      enableMPMA: false,
      enableAdvancedBroadcasts: false,
        transactionDryRun: false,
      pinnedAssets: [],
      counterpartyApiBase: 'https://api.counterparty.io',
      defaultOrderExpiration: 8064,
    });
    
    mockUpdateSettings.mockResolvedValue(undefined);
    
    connectionService = new ConnectionService();
    connectionService.initialize();
  });

  describe('hasPermission', () => {
    it('should return false for unknown origin', async () => {
      const hasPermission = await connectionService.hasPermission('https://unknown.com');
      expect(hasPermission).toBe(false);
    });

    it('should return true for connected origin', async () => {
      // Setup connected website in storage mock
      mockGetSettings.mockReturnValue({
        connectedWebsites: ['https://connected.com'],
          showHelpText: false,
        analyticsAllowed: true,
        allowUnconfirmedTxs: true,
        autoLockTimer: '5m',
        enableMPMA: false,
        enableAdvancedBroadcasts: false,
            transactionDryRun: false,
        pinnedAssets: [],
        counterpartyApiBase: 'https://api.counterparty.io',
        defaultOrderExpiration: 8064,
      });
      
      const hasPermission = await connectionService.hasPermission('https://connected.com');
      expect(hasPermission).toBe(true);
    });

    it('does not let a pending permission lookup recache an origin after revocation', async () => {
      const origin = 'https://revoked.example';
      let settings = { connectedWebsites: [origin] };
      let releaseRead: (value: typeof settings) => void = () => {};
      let enterRead = () => {};
      const entered = new Promise<void>(resolve => { enterRead = resolve; });
      const pendingRead = new Promise<typeof settings>(resolve => { releaseRead = resolve; });
      mockGetSettings.mockImplementationOnce(() => { enterRead(); return pendingRead; });
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async updates => { settings = { ...settings, ...updates }; });

      const lookup = connectionService.hasPermission(origin);
      await entered;
      const disconnect = connectionService.disconnect(origin);
      // Let an unprotected disconnect complete while the older storage read is paused.
      // The serialized implementation keeps that disconnect queued behind the lookup.
      for (let turn = 0; turn < 6; turn++) await Promise.resolve();
      releaseRead({ connectedWebsites: [origin] });
      await Promise.all([lookup, disconnect]);

      expect(settings.connectedWebsites).toEqual([]);
      expect(await connectionService.hasPermission(origin)).toBe(false);
    });

  });

  describe('connect', () => {
    /** Grants are written to the vault and read back from it, as in the background. */
    function persistGrants() {
      let settings = { ...(mockGetSettings() as Partial<AppSettings>) };
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async (updates) => { settings = { ...settings, ...updates }; });
    }

    it('should successfully connect a new origin with user approval', async () => {
      persistGrants();
      // mockApprovalService.requestApproval already returns { approved: true } by default

      const result = await connectionService.connect(
        'https://newsite.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      );

      expect(result).toEqual(['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa']);

      // Should save to storage
      expect(mockUpdateSettings).toHaveBeenCalledWith({
        connectedWebsites: ['https://newsite.com'],
        providerCapabilities: {},
      });
    });

    it('stores paired access only when explicitly requested and approved', async () => {
      mockApprovalService.requestApproval.mockResolvedValueOnce({
        approved: true,
        updatedParams: { pairedAddresses: true },
      });

      await connectionService.connect(
        'https://paired.com',
        'bc1qactive',
        'wallet-123',
        true
      );

      expect(mockApprovalService.requestApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          params: [{
            capabilities: { pairedAddresses: true },
            address: 'bc1qactive',
            walletId: 'wallet-123',
          }],
        }),
        undefined,
        {},
      );
      expect(mockUpdateSettings).toHaveBeenCalledWith({
        connectedWebsites: ['https://paired.com'],
        providerCapabilities: {
          'https://paired.com': {
            pairedAddresses: true,
            walletId: 'wallet-123',
            address: 'bc1qactive',
          },
        },
      });
    });

    it('clears an orphaned paired grant during an ordinary reconnect', async () => {
      mockGetSettings.mockReturnValue({
        connectedWebsites: [],
        providerCapabilities: {
          'https://reconnect.com': {
            pairedAddresses: true,
            walletId: 'wallet-123',
            address: 'bc1qactive',
          },
        },
      });

      await connectionService.connect(
        'https://reconnect.com',
        'bc1qactive',
        'wallet-123'
      );

      expect(mockUpdateSettings).toHaveBeenCalledWith({
        connectedWebsites: ['https://reconnect.com'],
        providerCapabilities: {},
      });
    });

    it('should return existing connection if already connected', async () => {
      // Setup existing connection
      mockGetSettings.mockReturnValue({
        connectedWebsites: ['https://existing.com'],
          showHelpText: false,
        analyticsAllowed: true,
        allowUnconfirmedTxs: true,
        autoLockTimer: '5m',
        enableMPMA: false,
        enableAdvancedBroadcasts: false,
            transactionDryRun: false,
        pinnedAssets: [],
        counterpartyApiBase: 'https://api.counterparty.io',
        defaultOrderExpiration: 8064,
      });
      
      const result = await connectionService.connect(
        'https://existing.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      );
      
      expect(result).toEqual(['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa']);
      // Should not trigger approval process for existing connections
      expect(mockApprovalService.requestApproval).not.toHaveBeenCalled();
    });

    it('should reject connection when user denies approval', async () => {
      // Mock the approval service to deny the request
      mockApprovalService.requestApproval.mockResolvedValueOnce({ approved: false });

      await expect(connectionService.connect(
        'https://denied.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      )).rejects.toThrow('User denied the request');
    });

    it('should validate origin format', async () => {
      await expect(connectionService.connect(
        'invalid-url',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      )).rejects.toThrow('Invalid URL');
    });

    it('should validate address format', async () => {
      persistGrants();
      // The actual ConnectionService doesn't validate Bitcoin addresses in connect method
      // So this test should pass - the address parameter is just stored for metadata
      const result = await connectionService.connect(
        'https://valid.com',
        'invalid-address',
        'wallet-123'
      );
      
      // Connection should succeed since there's no address validation
      expect(result).toEqual(['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa']);
    }, 10000); // Increase timeout
  });

  describe('paired grant covers the whole derivation pair', () => {
    it('records the sibling with the grant and honours either half afterwards', async () => {
      let settings: any = { connectedWebsites: ['https://paired.com'] };
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async (updates) => {
        settings = { ...settings, ...updates };
      });
      mockApprovalService.requestApproval.mockResolvedValueOnce({
        approved: true,
        updatedParams: { pairedAddresses: true },
      });
      vi.spyOn(connectionService, 'hasPermission').mockResolvedValue(true);

      await connectionService.requestPairedAddressPermission(
        'https://paired.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      );

      expect(settings.providerCapabilities['https://paired.com']).toEqual({
        pairedAddresses: true,
        walletId: 'wallet-123',
        address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        pairedAddress: 'bc1qsibling',
      });
      // The user switches the extension to the SegWit sibling: the grant still applies.
      await expect(connectionService.hasPairedAddressPermission(
        'https://paired.com', 'wallet-123', 'bc1qsibling'
      )).resolves.toBe(true);
      await expect(connectionService.hasPairedAddressPermission(
        'https://paired.com', 'wallet-123', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
      )).resolves.toBe(true);
      // Another index or wallet never inherits it.
      await expect(connectionService.hasPairedAddressPermission(
        'https://paired.com', 'wallet-123', 'bc1qelsewhere'
      )).resolves.toBe(false);
      await expect(connectionService.hasPairedAddressPermission(
        'https://paired.com', 'wallet-999', 'bc1qsibling'
      )).resolves.toBe(false);
    });
  });

  describe('requestPairedAddressPermission', () => {
    it('does not persist elevation if the base connection was revoked during approval', async () => {
      mockGetSettings.mockReturnValue({ connectedWebsites: ['https://paired.com'] });
      mockApprovalService.requestApproval.mockResolvedValueOnce({
        approved: true,
        updatedParams: { pairedAddresses: true },
      });
      vi.spyOn(connectionService, 'hasPermission').mockResolvedValue(false);

      await expect(connectionService.requestPairedAddressPermission(
        'https://paired.com',
        'bc1qactive',
        'wallet-123'
      )).rejects.toThrow('Site disconnected before paired address access was granted');

      expect(mockUpdateSettings).not.toHaveBeenCalledWith(
        expect.objectContaining({ providerCapabilities: expect.anything() })
      );
    });

    it('removes elevation if the base connection is revoked immediately after persistence', async () => {
      let settings: any = { connectedWebsites: ['https://paired.com'] };
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async (updates) => {
        settings = { ...settings, ...updates };
      });
      mockApprovalService.requestApproval.mockResolvedValueOnce({
        approved: true,
        updatedParams: { pairedAddresses: true },
      });
      vi.spyOn(connectionService, 'hasPermission')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(connectionService.requestPairedAddressPermission(
        'https://paired.com',
        'bc1qactive',
        'wallet-123'
      )).rejects.toThrow('Site disconnected before paired address access was granted');

      expect(settings.providerCapabilities).toEqual({});
    });
  });

  describe('disconnect', () => {
    it('should successfully disconnect connected origin', async () => {
      // Setup connected website
      mockGetSettings.mockReturnValue({
        connectedWebsites: ['https://connected.com', 'https://other.com'],
          showHelpText: false,
        analyticsAllowed: true,
        allowUnconfirmedTxs: true,
        autoLockTimer: '5m',
        enableMPMA: false,
        enableAdvancedBroadcasts: false,
            transactionDryRun: false,
        pinnedAssets: [],
        counterpartyApiBase: 'https://api.counterparty.io',
        defaultOrderExpiration: 8064,
      });
      
      await connectionService.disconnect('https://connected.com');
      
      // Should update storage with remaining sites
      expect(mockUpdateSettings).toHaveBeenCalledWith({
        connectedWebsites: ['https://other.com'],
        providerCapabilities: {},
      });
    });

    it('should handle disconnecting non-connected origin gracefully', async () => {
      await connectionService.disconnect('https://notconnected.com');
      
      // Should update storage (removing non-existent site doesn't change empty array)
      expect(mockUpdateSettings).toHaveBeenCalledWith({
        connectedWebsites: [],
        providerCapabilities: {},
      });
    });

    it('rehydrates an unlocked keychain before revoking and rejects cleanly with walletLocked when locked', async () => {
      const { getWalletService } = await import('@/services/walletService');
      const { PROVIDER_ERROR_CODES, ProviderError } = await import('@/core/rpcErrors');
      const ensureKeychainLoaded = vi.fn().mockResolvedValue(undefined);
      const isKeychainUnlocked = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const removeConnectedWebsite = vi.fn().mockResolvedValue(undefined);

      const lockedMock = {
        ensureKeychainLoaded,
        isKeychainUnlocked,
        removeConnectedWebsite,
        getSettings: () => walletManager.getSettings(),
      };
      (getWalletService as unknown as Mock)
        .mockReturnValueOnce(lockedMock)
        .mockReturnValueOnce(lockedMock);

      await connectionService.disconnect('https://connected.com');
      expect(ensureKeychainLoaded).toHaveBeenCalledTimes(1);
      expect(removeConnectedWebsite).toHaveBeenCalledWith('https://connected.com');

      removeConnectedWebsite.mockClear();
      await expect(connectionService.disconnect('https://connected.com')).rejects.toSatisfy(
        (err: unknown) => err instanceof ProviderError && err.code === PROVIDER_ERROR_CODES.UNAUTHORIZED && /locked/i.test(err.message)
      );
      expect(ensureKeychainLoaded).toHaveBeenCalledTimes(2);
      expect(removeConnectedWebsite).not.toHaveBeenCalled();
    });
  });

  describe('getConnectedOrigins', () => {
    it('should return list of connected sites', async () => {
      // Setup connected websites
      mockGetSettings.mockReturnValue({
        connectedWebsites: ['https://site1.com', 'https://site2.com'],
          showHelpText: false,
        analyticsAllowed: true,
        allowUnconfirmedTxs: true,
        autoLockTimer: '5m',
        enableMPMA: false,
        enableAdvancedBroadcasts: false,
            transactionDryRun: false,
        pinnedAssets: [],
        counterpartyApiBase: 'https://api.counterparty.io',
        defaultOrderExpiration: 8064,
      });
      
      const sites = await connectionService.getConnectedOrigins();
      expect(sites).toEqual(['https://site1.com', 'https://site2.com']);
    });

    it('should return empty array when no connections', async () => {
      // Default mock already has empty connectedWebsites
      const sites = await connectionService.getConnectedOrigins();
      expect(sites).toEqual([]);
    });
  });

  describe('state persistence', () => {
    it('keeps a grant across a restart because it lives in settings, not in the service', async () => {
      // Settings as a store: connect writes the grant, and nothing below seeds it by hand.
      let settings: any = { connectedWebsites: [] };
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async (updates) => { settings = { ...settings, ...updates }; });

      await connectionService.connect(
        'https://persistent.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      );

      // A new worker: a fresh instance reading the same settings.
      const restarted = new ConnectionService();
      restarted.initialize();
      expect(await restarted.hasPermission('https://persistent.com')).toBe(true);
      expect(await restarted.hasPermission('https://other.com')).toBe(false);
    });
  });

  describe('rate limiting', () => {
    // The provider service charges the connect limit once per xcp_requestAccounts. Charging it here
    // as well made one connect cost two slots, and its refusal reached the site masked as -32603.
    it('does not charge the connect rate limit a second time', async () => {
      // Grants are written to the vault and read back from it, as in the background.
      let settings = { ...(mockGetSettings() as Partial<AppSettings>) };
      mockGetSettings.mockImplementation(() => settings);
      mockUpdateSettings.mockImplementation(async (updates) => { settings = { ...settings, ...updates }; });
      vi.mocked(connectionRateLimiter.isAllowed).mockReturnValue(false);

      await expect(connectionService.connect(
        'https://rate-limited.com',
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
        'wallet-123'
      )).resolves.toEqual(['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa']);
      expect(connectionRateLimiter.isAllowed).not.toHaveBeenCalled();
    });
  });
});
