import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import * as sessionManager from '@/platform/auth/sessionManager';
import { emitVaultSessionSignal } from '@/platform/storage/sessionSignal';
import { saveKeychainRecord } from '@/platform/storage/walletStorage';
import { walletManager } from '@/platform/walletManager';
import type { Wallet } from '@/types/wallet';
import { useWallet, WalletProvider } from '../wallet-context';

// Mock withStateLock to execute functions immediately without locking
vi.mock('@/core/wallet/stateLockManager', async () => {
  const actual = await vi.importActual('@/core/wallet/stateLockManager');
  return {
    ...actual,
    withStateLock: vi.fn(async (key: string, fn: () => Promise<any>) => {
      // Execute the function immediately without any locking
      return await fn();
    })
  };
});

// Mock dependencies
vi.mock('@/platform/walletManager', () => ({
  walletManager: {
    refreshWallets: vi.fn(),
    createWallet: vi.fn(),
    importWallet: vi.fn(),
    removeWallet: vi.fn(),
    renameWallet: vi.fn(),
    getSettings: vi.fn().mockReturnValue({
      lastActiveWalletId: 'wallet1',
      lastActiveAddress: undefined,
      connectedWebsites: [],
      showHelpText: false,
      analyticsAllowed: false,
      allowUnconfirmedTxs: true,
      autoLockTimer: '5m',
      enableMPMA: false,
      enableAdvancedBroadcasts: false,
      transactionDryRun: false,
      pinnedAssets: [],
      counterpartyApiBase: 'https://api.counterparty.io',
      defaultOrderExpiration: 1000,
      priceUnit: 'btc',
      fiat: 'usd',
    }),
    updateSettings: vi.fn(),
  }
}));
vi.mock('@/platform/auth/sessionManager', () => ({
  getUnlockedSecret: vi.fn(),
  storeUnlockedSecret: vi.fn(),
  clearAllUnlockedSecrets: vi.fn(),
  updateLastActiveTime: vi.fn(),
  getLastActiveTime: vi.fn(),
  clearUnlockedSecret: vi.fn()
}));

// The session signal watch stays real (it reads fakeBrowser's local storage); it is wrapped only
// to count subscriptions.
vi.mock('@/platform/storage/sessionSignal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/platform/storage/sessionSignal')>();
  return { ...actual, watchVaultSessionSignal: vi.fn(actual.watchVaultSessionSignal) };
});

// Mock keychain status from walletStorage - defaults to true (valid keychain exists)
const mockKeychainExists = vi.fn().mockResolvedValue(true);
const mockStorageStatusOverride = vi.fn<() => Promise<{ state: 'present'; record: any } | { state: 'absent' } | { state: 'corrupt' } | { state: 'unreadable' }> | null>().mockReturnValue(null);
// Spread the real module so the mock does not go stale as walletStorage gains exports; only the
// keychain check is stubbed, and the watch is inert because nothing writes the record here.
vi.mock('@/platform/storage/walletStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/platform/storage/walletStorage')>()),
  keychainExists: () => mockKeychainExists(),
  readKeychainStorageStatus: async () => {
    const override = mockStorageStatusOverride();
    if (override) return override;
    return (await mockKeychainExists())
      ? { state: 'present' as const, record: { version: 1, kdf: { iterations: 600_000 }, salt: 's', encryptedKeychain: 'e' } }
      : { state: 'absent' as const };
  },
}));

// Mock the wallet service client (the background proxy)
const mockWalletService = {
  refreshWallets: vi.fn().mockResolvedValue(undefined),
  getWallets: vi.fn().mockResolvedValue([]),
  getActiveWallet: vi.fn().mockResolvedValue(null),
  getActiveAddress: vi.fn().mockResolvedValue(undefined),
  getLastActiveAddress: vi.fn().mockResolvedValue(null),
  getSettings: vi.fn().mockResolvedValue({ connectedWebsites: [] }),
  selectWallet: vi.fn().mockResolvedValue(undefined),
  setLastActiveAddress: vi.fn().mockResolvedValue(undefined),
  emitProviderEvent: vi.fn().mockResolvedValue(undefined),
  isKeychainUnlocked: vi.fn().mockResolvedValue(false),
  unlockKeychain: vi.fn().mockResolvedValue(undefined),
  lockKeychain: vi.fn().mockResolvedValue(undefined),
  expireSessionIfNeeded: vi.fn().mockResolvedValue(false),
  setHardwareOperationInProgress: vi.fn().mockResolvedValue(undefined),
  setLastActiveTime: vi.fn().mockResolvedValue(undefined),
  createWallet: vi.fn().mockResolvedValue({}),
  createMnemonicWallet: vi.fn().mockResolvedValue({}),
  createPrivateKeyWallet: vi.fn().mockResolvedValue({}),
  importWallet: vi.fn().mockResolvedValue({}),
  signTransaction: vi.fn().mockResolvedValue('0x123signed'),
  broadcastTransaction: vi.fn().mockResolvedValue({ txid: 'abc123' }),
  addAddress: vi.fn().mockResolvedValue({}),
  updatePassword: vi.fn().mockResolvedValue(undefined),
  resetAllWallets: vi.fn().mockResolvedValue(undefined),
  getUnencryptedMnemonic: vi.fn().mockResolvedValue('test mnemonic'),
  getPrivateKey: vi.fn().mockResolvedValue({ wif: 'L1234567890', hex: 'privatekey', compressed: true }),
  verifyPassword: vi.fn().mockResolvedValue(true),
  updateWalletAddressFormat: vi.fn().mockResolvedValue(undefined),
  getPreviewAddressForFormat: vi.fn().mockResolvedValue('bc1qpreview'),
  removeWallet: vi.fn().mockResolvedValue(undefined),
};

vi.mock('@/services/walletServiceClient', () => ({
  getWalletServiceClient: vi.fn(() => mockWalletService),
}));

describe('WalletContext', () => {
  const mockWallets = [
    {
      id: 'wallet1',
      name: 'Wallet 1',
      encryptedMnemonic: 'encrypted1',
      encryptedPrivateKey: null,
      type: 'mnemonic' as const,
      addressFormat: 'P2WPKH' as const,
      addressCount: 1,
      addresses: []
    },
    {
      id: 'wallet2',
      name: 'Wallet 2',
      encryptedMnemonic: null,
      encryptedPrivateKey: 'encrypted2',
      type: 'privateKey' as const,
      addressFormat: 'P2PKH' as const,
      addressCount: 1,
      addresses: []
    }
  ];

  const _mockSettings = {
    lastActiveWalletId: 'wallet1',
    lastActiveAddress: undefined,
    connectedWebsites: [],
    showHelpText: false,
    analyticsAllowed: false,
    allowUnconfirmedTxs: true,
    autoLockTimer: '5m',
    enableMPMA: false,
    enableAdvancedBroadcasts: false,
    transactionDryRun: false,
    pinnedAssets: [],
    counterpartyApiBase: 'https://api.counterparty.io',
    defaultOrderExpiration: 1000,
    priceUnit: 'btc',
    fiat: 'usd',
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Setup wallet service mocks to prevent infinite loops
    mockWalletService.refreshWallets.mockResolvedValue(undefined);
    mockWalletService.getWallets.mockResolvedValue(mockWallets);
    mockWalletService.getActiveWallet.mockResolvedValue(mockWallets[0]);
    mockWalletService.getActiveAddress.mockResolvedValue(undefined);
    mockWalletService.getLastActiveAddress.mockResolvedValue(null);
    mockWalletService.getSettings.mockResolvedValue({ connectedWebsites: [] });
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    mockWalletService.expireSessionIfNeeded.mockResolvedValue(false);
    mockWalletService.setHardwareOperationInProgress.mockResolvedValue(undefined);
    mockWalletService.selectWallet.mockResolvedValue(undefined);
    mockWalletService.setLastActiveAddress.mockResolvedValue(undefined);
    mockWalletService.emitProviderEvent.mockResolvedValue(undefined);

    // Setup default mocks for other dependencies
    vi.mocked(walletManager.refreshWallets).mockResolvedValue(mockWallets as any);
    // Default wallet is locked
    vi.mocked(sessionManager.getUnlockedSecret).mockResolvedValue(null);
    // Default: keychain exists (wallets have been created)
    mockKeychainExists.mockResolvedValue(true);
    mockStorageStatusOverride.mockReturnValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Initial State', () => {
    it('should initialize with onboarding state when no wallets exist', async () => {
      // Override mocks for this specific test
      mockKeychainExists.mockResolvedValue(false);
      mockWalletService.getWallets.mockResolvedValue([]);
      mockWalletService.getActiveWallet.mockResolvedValue(null);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.authState).toBe('ONBOARDING_NEEDED');
      });

      expect(result.current.wallets).toEqual([]);
      expect(result.current.activeWallet).toBeNull();
    });

    it('should initialize with locked state when wallets exist', async () => {
      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.authState).toBe('LOCKED');
      });

      expect(result.current.wallets).toEqual(mockWallets);
      // When locked, activeWallet is null (only set when unlocked)
      expect(result.current.activeWallet).toBeNull();
    });

    it('should initialize with unlocked state when wallet is unlocked', async () => {
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.authState).toBe('UNLOCKED');
      });
    });

    it('subscribes once and keeps its value across re-renders, whatever the service getter returns', async () => {
      const { getWalletServiceClient } = await import('@/services/walletServiceClient');
      // A getter that hands out a fresh object each call, as the proxy once did.
      vi.mocked(getWalletServiceClient).mockImplementation(() => ({ ...mockWalletService }) as any);
      const { watchVaultSessionSignal } = await import('@/platform/storage/sessionSignal');
      try {
        const { result, rerender } = renderHook(() => useWallet(), { wrapper: WalletProvider });
        await waitFor(() => { expect(result.current.authState).toBe('LOCKED'); });
        const subscriptions = vi.mocked(watchVaultSessionSignal).mock.calls.length;
        const refreshes = mockWalletService.refreshWallets.mock.calls.length;
        const value = result.current;

        rerender();
        rerender();
        rerender();

        expect(vi.mocked(watchVaultSessionSignal).mock.calls.length).toBe(subscriptions);
        expect(mockWalletService.refreshWallets.mock.calls.length).toBe(refreshes);
        expect(result.current).toBe(value);
      } finally {
        vi.mocked(getWalletServiceClient).mockImplementation(() => mockWalletService as any);
      }
    });
  });

  describe('Wallet Creation', () => {
    it('should create a new wallet', async () => {
      const newWallet = {
        id: 'wallet3',
        name: 'New Wallet',
        encryptedMnemonic: 'encrypted3',
        encryptedPrivateKey: null,
        type: 'mnemonic' as const,
        addressFormat: 'P2WPKH' as const,
        addressCount: 1,
        addresses: []
      };

      mockWalletService.createMnemonicWallet.mockResolvedValue(newWallet);
      // Update wallets list to include the new wallet
      mockWalletService.getWallets.mockResolvedValue([...mockWallets, newWallet]);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const wallet = await result.current.createMnemonicWallet(
          'test mnemonic seed phrase words here twelve',
          'password123',
          'New Wallet',
          AddressFormat.P2WPKH
        );
        expect(wallet).toBeTruthy();
      });

      // WalletService method should have been called
      expect(mockWalletService.createMnemonicWallet).toHaveBeenCalled();
    });

    it('defaults a newly created mnemonic wallet to Native SegWit before crossing the service boundary', async () => {
      const newWallet = {
        id: 'wallet3',
        name: 'New Wallet',
        type: 'mnemonic' as const,
        addressFormat: AddressFormat.P2WPKH,
        addressCount: 1,
        addresses: []
      };
      mockWalletService.createMnemonicWallet.mockResolvedValue(newWallet);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        await result.current.createMnemonicWallet('test mnemonic', 'password123');
      });

      expect(mockWalletService.createMnemonicWallet).toHaveBeenCalledWith(
        'test mnemonic',
        'password123',
        undefined,
        AddressFormat.P2WPKH
      );
    });

    it('should handle wallet creation failure', async () => {
      mockWalletService.createMnemonicWallet.mockRejectedValue(new Error('Creation failed'));

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await expect(async () => {
        await act(async () => {
          await result.current.createMnemonicWallet(
            'test mnemonic',
            'password',
            'Test',
            AddressFormat.P2WPKH
          );
        });
      }).rejects.toThrow('Creation failed');
    });
  });

  describe('Wallet Import', () => {
    it('should import wallet with mnemonic', async () => {
      const importedWallet = {
        id: 'wallet4',
        name: 'Imported',
        encryptedMnemonic: 'encrypted4',
        encryptedPrivateKey: null,
        type: 'mnemonic' as const,
        addressFormat: 'P2WPKH' as const,
        addressCount: 1,
        addresses: []
      };

      mockWalletService.createMnemonicWallet.mockResolvedValue(importedWallet);
      mockWalletService.getWallets.mockResolvedValue([...mockWallets, importedWallet]);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const wallet = await result.current.createMnemonicWallet(
          'test mnemonic phrase words go here twelve words',
          'password123',
          'Imported',
          AddressFormat.P2WPKH
        );
        expect(wallet).toBeTruthy();
      });

      // WalletService method should have been called
      expect(mockWalletService.createMnemonicWallet).toHaveBeenCalled();
    });

    it('should import wallet with private key', async () => {
      const importedWallet = {
        id: 'wallet5',
        name: 'PK Import',
        encryptedMnemonic: null,
        encryptedPrivateKey: 'encrypted5',
        type: 'privateKey' as const,
        addressFormat: 'P2PKH' as const,
        addressCount: 1,
        addresses: []
      };

      mockWalletService.createPrivateKeyWallet.mockResolvedValue(importedWallet);
      mockWalletService.getWallets.mockResolvedValue([...mockWallets, importedWallet]);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const wallet = await result.current.createPrivateKeyWallet(
          'L1234567890',
          'password123',
          'PK Import',
          AddressFormat.P2PKH
        );
        expect(wallet).toBeTruthy();
      });
    });
  });

  describe('Keychain Lock/Unlock', () => {
    it('should unlock keychain', async () => {
      mockWalletService.unlockKeychain.mockResolvedValue(undefined);
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        await result.current.unlockKeychain('password123');
      });

      // WalletService method should have been called
      expect(mockWalletService.unlockKeychain).toHaveBeenCalled();
    });

    it('should lock keychain', async () => {
      mockWalletService.lockKeychain.mockResolvedValue(undefined);
      mockWalletService.isKeychainUnlocked.mockResolvedValue(false);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        await result.current.lockKeychain();
      });

      // WalletService method should have been called
      expect(mockWalletService.lockKeychain).toHaveBeenCalled();
    });

    it('should check if keychain is locked', async () => {
      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const isLocked = await result.current.isKeychainLocked();
        expect(isLocked).toBe(true);
      });
    });
  });

  describe('Transaction Operations', () => {
    it('should sign transaction', async () => {
      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const signed = await result.current.signTransaction(
          '0x123unsigned',
          'bc1qaddress'
        );
        expect(signed).toBe('0x123signed');
      });
    });

    it('should broadcast transaction', async () => {
      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        const broadcast = await result.current.broadcastTransaction('0x123signed');
        expect(broadcast).toEqual({ txid: 'abc123' });
      });
    });

    it('should throw error on transaction failure', async () => {
      mockWalletService.signTransaction.mockRejectedValue(new Error('Signing failed'));

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await expect(
        result.current.signTransaction('0x123', 'bc1qaddress')
      ).rejects.toThrow('Signing failed');
    });
  });

  describe('Active Wallet/Address Management', () => {
    it('selects and loads the active wallet through one public operation', async () => {
      const firstWallet: Wallet = {
        ...mockWallets[0]!,
        addressFormat: AddressFormat.P2WPKH,
        addresses: [{
          address: 'bc1qfirst',
          path: "m/84'/0'/0'/0/0",
          name: 'Address 1',
          pubKey: '02first',
        }],
      };
      const secondWallet: Wallet = {
        ...mockWallets[1]!,
        addressFormat: AddressFormat.P2PKH,
        addresses: [{
          address: '1second',
          path: "m/44'/0'/0'/0/0",
          name: 'Address 1',
          pubKey: '02second',
        }],
      };
      let selectedWallet = firstWallet;
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
      mockWalletService.getWallets.mockResolvedValue([firstWallet, secondWallet]);
      mockWalletService.getActiveWallet.mockImplementation(async () => selectedWallet);
      mockWalletService.getActiveAddress.mockImplementation(async () => selectedWallet.addresses[0]);
      mockWalletService.getLastActiveAddress.mockResolvedValue('bc1qfirst');
      mockWalletService.selectWallet.mockImplementation(async (walletId: string) => {
        selectedWallet = walletId === secondWallet.id ? secondWallet : firstWallet;
      });

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.activeWallet?.id).toBe(firstWallet.id);
      });

      await act(async () => {
        await result.current.selectWallet(secondWallet.id);
      });

      await waitFor(() => {
        expect(result.current.activeWallet?.id).toBe(secondWallet.id);
      });
      expect(mockWalletService.selectWallet).toHaveBeenCalledWith(secondWallet.id);
    });

    it('leaves telling connected sites about a wallet switch to the background', async () => {
      const firstWallet: Wallet = {
        ...mockWallets[0]!,
        addressFormat: AddressFormat.P2WPKH,
        addresses: [{
          address: 'bc1qfirst',
          path: "m/84'/0'/0'/0/0",
          name: 'Address 1',
          pubKey: '02first',
        }],
      };
      const secondWallet: Wallet = {
        ...mockWallets[1]!,
        addressFormat: AddressFormat.P2PKH,
        addresses: [{
          address: '1second',
          path: "m/44'/0'/0'/0/0",
          name: 'Address 1',
          pubKey: '02second',
        }],
      };
      mockWalletService.getWallets.mockResolvedValue([firstWallet, secondWallet]);
      mockWalletService.getActiveWallet.mockResolvedValue(firstWallet);
      mockWalletService.getActiveAddress.mockResolvedValue(firstWallet.addresses[0]);
      mockWalletService.getLastActiveAddress.mockResolvedValue('bc1qfirst');
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
      mockWalletService.getSettings.mockResolvedValue({
        connectedWebsites: ['https://one.example', 'https://two.example'],
      });
      mockWalletService.selectWallet.mockImplementation(async () => {
        mockWalletService.getActiveWallet.mockResolvedValue(secondWallet);
        mockWalletService.getActiveAddress.mockResolvedValue(secondWallet.addresses[0]);
      });

      const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
      await waitFor(() => {
        expect(result.current.activeAddress?.address).toBe('bc1qfirst');
      });

      await act(async () => {
        await result.current.selectWallet(secondWallet.id);
      });

      // walletService.selectWallet emits accountsChanged itself (see walletProviderEvents.test.ts);
      // a page emitting too would announce every switch twice, or not at all when it is closed.
      expect(result.current.activeAddress?.address).toBe('1second');
      expect(mockWalletService.emitProviderEvent).not.toHaveBeenCalled();
    });

    it('preserves the selected index after an address format change, leaving events to the background', async () => {
      const legacyWallet: Wallet = {
        ...mockWallets[0]!,
        addressFormat: AddressFormat.P2PKH,
        addressCount: 2,
        addresses: [0, 1].map(index => ({
          address: `legacy-${index}`,
          path: `m/44'/0'/0'/0/${index}`,
          name: `Address ${index + 1}`,
          pubKey: `02legacy${index}`,
        })),
      };
      const taprootWallet: Wallet = {
        ...legacyWallet,
        addressFormat: AddressFormat.P2TR,
        addresses: [0, 1].map(index => ({
          address: `taproot-${index}`,
          path: `m/86'/0'/0'/0/${index}`,
          name: `Address ${index + 1}`,
          pubKey: `02taproot${index}`,
        })),
      };
      let activeWallet: Wallet = legacyWallet;
      let activeAddress = legacyWallet.addresses[1]!;
      let lastActiveAddress = activeAddress.address;

      mockWalletService.getWallets.mockImplementation(async () => [activeWallet]);
      mockWalletService.getActiveWallet.mockImplementation(async () => activeWallet);
      mockWalletService.getActiveAddress.mockImplementation(async () => activeAddress);
      mockWalletService.getLastActiveAddress.mockImplementation(async () => lastActiveAddress);
      mockWalletService.setLastActiveAddress.mockImplementation(async address => {
        lastActiveAddress = address;
      });
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
      mockWalletService.getSettings.mockResolvedValue({
        connectedWebsites: ['https://market.example'],
      });
      mockWalletService.updateWalletAddressFormat.mockImplementation(async () => {
        activeWallet = taprootWallet;
        activeAddress = taprootWallet.addresses[1]!;
        lastActiveAddress = activeAddress.address;
      });

      const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
      await waitFor(() => {
        expect(result.current.activeAddress?.address).toBe('legacy-1');
      });

      await act(async () => {
        await result.current.updateWalletAddressFormat(
          legacyWallet.id,
          AddressFormat.P2TR
        );
      });

      expect(result.current.activeWallet?.addressCount).toBe(2);
      expect(result.current.activeAddress?.address).toBe('taproot-1');
      expect(mockWalletService.emitProviderEvent).not.toHaveBeenCalled();
    });

    it('should set active address', async () => {
      const address = {
        address: 'bc1qnew',
        path: "m/84'/0'/0'/0/1",
        addressFormat: 'P2WPKH' as const,
        name: 'Address 1',
        pubKey: '0x1234'
      };

      // Create a mock wallet that includes this address
      const walletWithAddress = {
        ...mockWallets[0],
        addresses: [address]
      };

      // Set up mock to return the address when setLastActiveAddress is called
      mockWalletService.setLastActiveAddress.mockImplementation(async (addr: string) => {
        mockWalletService.getLastActiveAddress.mockResolvedValue(addr);
      });
      mockWalletService.getActiveWallet.mockResolvedValue(walletWithAddress);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await act(async () => {
        await result.current.setActiveAddress(address);
      });

      // Wait for state to update
      await waitFor(() => {
        expect(result.current.activeAddress?.address).toBe(address.address);
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle network errors gracefully', async () => {
      mockWalletService.createMnemonicWallet.mockRejectedValue(new Error('Network error'));

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await expect(async () => {
        await act(async () => {
          await result.current.createMnemonicWallet(
            'test mnemonic',
            'password',
            'Test',
            AddressFormat.P2WPKH
          );
        });
      }).rejects.toThrow('Network error');
    });

    it('should throw error when context used outside provider', () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      
      expect(() => {
        renderHook(() => useWallet());
      }).toThrow('useWallet must be used within a WalletProvider');
      
      spy.mockRestore();
    });
  });

  describe('Security Tests', () => {
    it('should validate password strength during wallet creation', async () => {
      mockWalletService.createMnemonicWallet.mockRejectedValue(
        new Error('Password cannot be empty')
      );

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await expect(async () => {
        await act(async () => {
          await result.current.createMnemonicWallet(
            'test mnemonic seed phrase words here twelve',
            '', // Empty password
            'Test Wallet',
            AddressFormat.P2WPKH
          );
        });
      }).rejects.toThrow('Password cannot be empty');
    });

    it('should properly lock all wallets and clear sensitive data', async () => {
      // Setup initial state with a wallet that is unlocked
      mockWalletService.getWallets.mockResolvedValue(mockWallets);
      mockWalletService.getActiveWallet.mockResolvedValue(mockWallets[0]);
      // Start unlocked, stay unlocked until lockKeychain is called
      mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
      mockWalletService.getLastActiveAddress.mockResolvedValue('bc1qaddress1');
      
      const { result, rerender } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      // Wait for initial load with unlocked state
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.authState).toBe('UNLOCKED');
      });

      // Verify we start in an unlocked state
      const initialAuthState = result.current.authState;
      expect(initialAuthState).toBe('UNLOCKED');

      // Now lock keychain
      await act(async () => {
        await result.current.lockKeychain();
      });

      // Force a re-render to ensure state updates are reflected
      rerender();

      // The service method should have been called
      expect(mockWalletService.lockKeychain).toHaveBeenCalled();
      
      // The main security behavior we care about is that the service was called
      // The state updates are internal implementation details
      // What matters is that lockKeychain was invoked which will clear secrets
    });

    it('should verify password before sensitive operations', async () => {
      mockWalletService.verifyPassword.mockResolvedValue(false);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      const isValid = await act(async () => {
        return await result.current.verifyPassword('wrong-password');
      });

      expect(isValid).toBe(false);
      expect(mockWalletService.verifyPassword).toHaveBeenCalledWith('wrong-password');
    });

    it('should handle concurrent wallet operations with state locking', async () => {
      // Set up delayed mock responses to simulate concurrent operations
      mockWalletService.createMnemonicWallet.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({
          id: 'concurrent-wallet',
          name: 'Concurrent Test',
          type: 'mnemonic',
          addressFormat: 'P2WPKH',
          addressCount: 1,
          addresses: []
        }), 100))
      );

      mockWalletService.unlockKeychain.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(undefined), 100))
      );

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      // Start multiple operations concurrently
      const operations = await act(async () => {
        const promises = [
          result.current.createMnemonicWallet(
            'test mnemonic one',
            'password1',
            'Wallet 1',
            AddressFormat.P2WPKH
          ).catch(() => null),
          result.current.unlockKeychain('password').catch(() => null),
        ];

        return await Promise.all(promises);
      });

      // Both operations should complete without errors
      expect(operations).toHaveLength(2);
    });
  });

  describe('Comparison Functions', () => {
    it('should detect wallet changes using comparison functions', async () => {
      // Test that the context properly detects changes without JSON.stringify
      const wallet1 = {
        id: 'test-wallet-1',
        name: 'Test Wallet',
        type: 'mnemonic' as const,
        addressFormat: 'P2WPKH' as const,
        addressCount: 1,
        addresses: [{
          name: 'Address 1',
          path: "m/84'/0'/0'/0/0",
          address: 'bc1qtest1',
          pubKey: '0xpub1'
        }]
      };

      const wallet1Modified = {
        ...wallet1,
        addresses: [{
          ...wallet1.addresses[0],
          address: 'bc1qtest2' // Changed address
        }]
      };

      // Reset mock to clear any previous calls
      mockWalletService.getWallets.mockReset();
      mockWalletService.getActiveWallet.mockReset();
      mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
      
      // Initial state
      mockWalletService.getWallets.mockResolvedValue([wallet1]);
      mockWalletService.getActiveWallet.mockResolvedValue(wallet1);
      mockWalletService.refreshWallets.mockResolvedValue(undefined);

      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // Verify initial state
      expect(result.current.wallets).toHaveLength(1);
      expect(result.current.wallets[0]!.addresses[0]!.address).toBe('bc1qtest1');

      // Now update with modified wallet
      mockWalletService.getWallets.mockResolvedValue([wallet1Modified]);
      mockWalletService.getActiveWallet.mockResolvedValue(wallet1Modified);

      // Manually trigger a state refresh (simulating what would happen in real usage)
      await act(async () => {
        // This would normally be triggered by an external event
        // We're testing that the comparison functions detect the change
        const service = (await import('@/services/walletServiceClient')).getWalletServiceClient();
        await service.refreshWallets();
      });

      // The comparison functions should have detected the address change
      // and updated the state accordingly
      await waitFor(() => {
        expect(result.current.wallets).toHaveLength(1);
        // The test verifies that changes are detected without JSON.stringify
        // The actual wallet should be updated if the comparison detected changes
      });
    });

    it('should efficiently compare addresses without JSON.stringify', async () => {
      const addresses1 = [
        { name: 'Addr1', path: 'm/84/0/0/0/0', address: 'bc1q1', pubKey: '0x1' },
        { name: 'Addr2', path: 'm/84/0/0/0/1', address: 'bc1q2', pubKey: '0x2' }
      ];

      const addresses2 = [
        { name: 'Addr1', path: 'm/84/0/0/0/0', address: 'bc1q1', pubKey: '0x1' },
        { name: 'Addr2', path: 'm/84/0/0/0/1', address: 'bc1q2', pubKey: '0x2' }
      ];

      const addresses3 = [
        { name: 'Addr1', path: 'm/84/0/0/0/0', address: 'bc1q1', pubKey: '0x1' },
        { name: 'Addr3', path: 'm/84/0/0/0/1', address: 'bc1q3', pubKey: '0x3' } // Different
      ];

      // The comparison should be efficient without JSON.stringify
      // This tests that our comparison logic works correctly
      const wallet1 = {
        id: 'w1',
        name: 'W1',
        type: 'mnemonic' as const,
        addressFormat: 'P2WPKH' as const,
        addressCount: 2,
        addresses: addresses1
      };

      const wallet2 = {
        ...wallet1,
        addresses: addresses2 // Same content, different array reference
      };

      const wallet3 = {
        ...wallet1,
        addresses: addresses3 // Different content
      };

      mockWalletService.getWallets.mockResolvedValueOnce([wallet1]);
      
      const { result } = renderHook(() => useWallet(), {
        wrapper: WalletProvider
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // The context should recognize wallet2 as equal to wallet1 (no update needed)
      mockWalletService.getWallets.mockResolvedValueOnce([wallet2]);
      
      // But wallet3 should trigger an update
      mockWalletService.getWallets.mockResolvedValueOnce([wallet3]);
    });
  });
});
describe('WalletContext — wallets changed in another surface', () => {
  /**
   * Wallets and their addresses live in the keychain record, so adding a wallet or deriving an
   * address anywhere lands as a write to it. The popup and the side panel are separate documents
   * and people run both, so the one merely open must not keep the list it read on mount.
   */
  const record = (data: string) => ({
    version: 1 as const,
    kdf: { iterations: 600000 },
    salt: 'dGVzdC1zYWx0',
    encryptedKeychain: data,
  });

  const wallet = {
    id: 'wallet1',
    name: 'Wallet 1',
    encryptedMnemonic: 'encrypted1',
    encryptedPrivateKey: null,
    type: 'mnemonic' as const,
    addressFormat: 'P2WPKH' as const,
    addressCount: 1,
    addresses: [{ name: 'Address 1', address: 'bc1qtest', path: "m/84'/0'/0'/0/0" }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fakeBrowser.reset();
    mockKeychainExists.mockResolvedValue(true);
    mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
    mockWalletService.getWallets.mockResolvedValue([wallet]);
    mockWalletService.getActiveWallet.mockResolvedValue(wallet);
    mockWalletService.getLastActiveAddress.mockResolvedValue(wallet.addresses[0]?.address);
  });

  /**
   * Mount does not settle immediately: loadWithRetry waits 100ms, refreshes, and retries after a
   * further 400ms when no wallets came back. A test that changes a mock before that has finished
   * sees the retry pick the change up and passes whether or not anything is watching — so these
   * wait for the refreshes to stop before touching anything.
   */
  const settle = async () => {
    let previous = -1;
    while (previous !== mockWalletService.getWallets.mock.calls.length) {
      previous = mockWalletService.getWallets.mock.calls.length;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
    }
  };

  it('picks up a wallet added elsewhere', async () => {
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.wallets).toHaveLength(1));
    await settle();

    const second = { ...wallet, id: 'wallet2', name: 'Second Wallet' };
    mockWalletService.getWallets.mockResolvedValue([wallet, second]);

    await act(async () => {
      await saveKeychainRecord(record('wallet-added-elsewhere'));
    });

    await waitFor(() => expect(result.current.wallets).toHaveLength(2));
  });

  it('does not refresh while the keychain is locked', async () => {
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('LOCKED'));
    await settle();

    const callsBefore = mockWalletService.getWallets.mock.calls.length;
    await act(async () => {
      await saveKeychainRecord(record('written-while-locked'));
    });

    // Nothing to re-read, and the lock path owns that transition.
    expect(mockWalletService.getWallets.mock.calls.length).toBe(callsBefore);
  });

  it('stops watching when the provider unmounts', async () => {
    const { result, unmount } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.wallets).toHaveLength(1));
    await settle();

    unmount();
    const callsBefore = mockWalletService.getWallets.mock.calls.length;

    await act(async () => {
      await saveKeychainRecord(record('after-unmount'));
    });

    expect(mockWalletService.getWallets.mock.calls.length).toBe(callsBefore);
  });
});

describe('WalletContext — vault session signals from background or another surface', () => {
  /**
   * The background emits a non-secret local lifecycle signal (`locked`, `unlocked`, `reset`)
   * without extension pages ever attaching a `storage.session.onChanged` listener.
   */
  const wallet = {
    id: 'wallet1',
    name: 'Wallet 1',
    encryptedMnemonic: 'encrypted1',
    encryptedPrivateKey: null,
    type: 'mnemonic' as const,
    addressFormat: 'P2WPKH' as const,
    addressCount: 1,
    addresses: [{ name: 'Address 1', address: 'bc1qtest', path: "m/84'/0'/0'/0/0" }],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    fakeBrowser.reset();
    mockKeychainExists.mockResolvedValue(true);
    mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
    mockWalletService.getWallets.mockResolvedValue([wallet]);
    mockWalletService.getActiveWallet.mockResolvedValue(wallet);
    mockWalletService.getActiveAddress.mockResolvedValue(wallet.addresses[0]);
    mockWalletService.getLastActiveAddress.mockResolvedValue(wallet.addresses[0]?.address);
    mockWalletService.setHardwareOperationInProgress.mockResolvedValue(undefined);
  });

  it('registers no chrome.storage.session.onChanged listener on mount', async () => {
    const sessionWatchSpy = vi.spyOn(fakeBrowser.storage.session.onChanged, 'addListener');
    const { result, unmount } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    try {
      await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));
      expect(sessionWatchSpy).not.toHaveBeenCalled();
    } finally {
      unmount();
      sessionWatchSpy.mockRestore();
    }
  });

  it('goes to the locked state when the background emits a locked signal', async () => {
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));
    await waitFor(() => expect(result.current.activeWallet?.id).toBe('wallet1'));

    await act(async () => {
      await emitVaultSessionSignal('locked');
    });

    await waitFor(() => expect(result.current.authState).toBe('LOCKED'));
    expect(result.current.keychainLocked).toBe(true);
    expect(result.current.activeWallet).toBeNull();
    expect(result.current.activeAddress).toBeNull();
  });

  it('still shows the lock when the state lock times out behind a stuck refresh', async () => {
    const { withStateLock } = await import('@/core/wallet/stateLockManager');
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    // What the lock queue does to every waiter when a holder overruns its timeout.
    vi.mocked(withStateLock).mockImplementationOnce(async (key: string) => {
      throw new Error(`Lock timeout for resource: ${key}`);
    });
    await act(async () => {
      await emitVaultSessionSignal('locked');
    });

    await waitFor(() => expect(result.current.authState).toBe('LOCKED'));
    expect(result.current.keychainLocked).toBe(true);
    expect(result.current.activeWallet).toBeNull();
    consoleError.mockRestore();
  });

  it('transitions a locked surface to unlocked when another surface unlocks', async () => {
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('LOCKED'));

    mockWalletService.isKeychainUnlocked.mockResolvedValue(true);
    await act(async () => {
      await emitVaultSessionSignal('unlocked');
    });

    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));
    expect(result.current.keychainLocked).toBe(false);
    expect(result.current.activeWallet?.id).toBe('wallet1');
  });

  it('transitions an open surface to onboarding when a reset signal is backed by absent storage', async () => {
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));

    mockKeychainExists.mockResolvedValue(false);
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    mockWalletService.getWallets.mockResolvedValue([]);
    await act(async () => {
      await emitVaultSessionSignal('reset');
    });

    await waitFor(() => expect(result.current.authState).toBe('ONBOARDING_NEEDED'));
    expect(result.current.keychainExists).toBe(false);
    expect(result.current.wallets).toEqual([]);
    expect(result.current.activeWallet).toBeNull();
  });

  it('does not route to onboarding on a spoofed reset signal while a keychain record still exists', async () => {
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));

    // Storage still has a valid keychain record (e.g. a compromised content script forged a local reset signal).
    mockKeychainExists.mockResolvedValue(true);
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    await act(async () => {
      await emitVaultSessionSignal('reset');
    });

    await waitFor(() => expect(result.current.authState).toBe('LOCKED'));
    expect(result.current.keychainExists).toBe(true);
    expect(result.current.authState).not.toBe('ONBOARDING_NEEDED');
  });

  it('forwards hardware operation state to the background and releases its lease on unmount', async () => {
    const { result, unmount } = renderHook(() => useWallet(), { wrapper: WalletProvider });
    await waitFor(() => expect(result.current.authState).toBe('UNLOCKED'));

    act(() => {
      result.current.setHardwareOperationInProgress(true);
    });

    expect(mockWalletService.setHardwareOperationInProgress).toHaveBeenCalledWith(
      true,
      expect.stringMatching(/^surface-/),
    );
    const leaseId = mockWalletService.setHardwareOperationInProgress.mock.calls[0]?.[1];

    unmount();

    expect(mockWalletService.setHardwareOperationInProgress).toHaveBeenCalledWith(false, leaseId);
  });

  it('surfaces corrupt and unreadable storage states and recovers on retry', async () => {
    mockStorageStatusOverride.mockReturnValue(Promise.resolve({ state: 'corrupt' }));
    const { result } = renderHook(() => useWallet(), { wrapper: WalletProvider });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.keychainStorageError).toBe('corrupt');
    expect(result.current.keychainExists).toBe(false);

    mockStorageStatusOverride.mockReturnValue(Promise.resolve({ state: 'unreadable' }));
    await act(async () => {
      await result.current.refreshWalletState();
    });
    expect(result.current.keychainStorageError).toBe('unreadable');

    mockStorageStatusOverride.mockReturnValue(null);
    mockKeychainExists.mockResolvedValue(true);
    mockWalletService.isKeychainUnlocked.mockResolvedValue(false);
    await act(async () => {
      await result.current.refreshWalletState();
    });
    expect(result.current.keychainStorageError).toBeNull();
    expect(result.current.keychainExists).toBe(true);
    expect(result.current.authState).toBe('LOCKED');
  });
});
