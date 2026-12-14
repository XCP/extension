import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock hardware wallet module BEFORE importing WalletManager to avoid
// @trezor/connect-webextension import side effects (Browser.runtime.onConnect.addListener)
vi.mock('@/platform/hardware/trezorAdapter', () => ({
  getTrezorAdapter: vi.fn(),
  resetTrezorAdapter: vi.fn(),
  TrezorAdapter: vi.fn()
}));

import { AddressFormat } from '@/core/bitcoin/addressFormat';
import type { WalletRecord } from '@/types/wallet';
import { WalletManager } from '../walletManager';
import {
  createMultipleWallets,
  createPrivateKeyWallet,
  createTestKeychain,
  createTestKeychainRecord,
  createTestWallet,
  mockKeychainUnlocked,
  mockWalletUnlocked,
  setupMocks,
} from './helpers/testHelpers';

// Mock all external dependencies
vi.mock('@/platform/auth/sessionManager');
vi.mock('@/platform/storage/walletStorage');
vi.mock('@/core/encryption/encryption');
vi.mock('@/core/encryption/settings');
vi.mock('@/core/encryption/buffer');
vi.mock('@/core/bitcoin/address');
vi.mock('@/core/bitcoin/addressFormat');
vi.mock('@/core/bitcoin/privateKey');
vi.mock('@/core/bitcoin/messageSigner');
vi.mock('@/core/bitcoin/transactionSigner');
vi.mock('@/core/bitcoin/transactionBroadcaster');
vi.mock('@/core/bitcoin/psbt', async original => ({
  ...(await original<typeof import('@/core/bitcoin/psbt')>()),
  signPSBT: vi.fn().mockReturnValue('signed-psbt'),
  signVerifiedPSBT: vi.fn().mockReturnValue('signed-psbt'),
  parsePSBT: vi.fn(() => ({ inputsLength: 2, getInput: (index: number) => ({ txid: new Uint8Array(32), index }) })),
  extractPsbtDetails: vi.fn(),
  completePsbtWithInputValues: vi.fn((psbt: string) => psbt),
  resolvePsbtSighashType: (explicit?: number, embedded?: number) => explicit ?? embedded ?? 0x01,
}));
vi.mock('@/core/bitcoin/psbtPrevouts', () => ({
  verifyPsbtPrevouts: vi.fn(async (psbt: string) => ({ hex: psbt as VerifiedPsbtHex, prevouts: [] })),
}));
vi.mock('@/core/counterwallet/mnemonic');
vi.mock('@/core/wallet/rarePepeWallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/wallet/rarePepeWallet')>()),
  detectUtxoAddress: (...args: unknown[]) => mockDetectUtxoAddress(...args),
}));
vi.mock('@noble/hashes/sha2.js');
vi.mock('@noble/hashes/utils.js');
vi.mock('@scure/bip32');
vi.mock('@scure/bip39');

import { bytesToHex } from '@noble/hashes/utils.js';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  encodeAddress,
  getAddressFromMnemonic,
  getDerivationPathForAddressFormat,
  normalizeAddressForComparison,
} from '@/core/bitcoin/address';
import { isCounterwalletFormat } from '@/core/bitcoin/addressFormat';
import { signMessage } from '@/core/bitcoin/messageSigner';
import { getAddressFromPrivateKey } from '@/core/bitcoin/privateKey';
import { extractPsbtDetails, signVerifiedPSBT, type VerifiedPsbtHex } from '@/core/bitcoin/psbt';
import { verifyPsbtPrevouts } from '@/core/bitcoin/psbtPrevouts';
import { base64ToBuffer } from '@/core/encryption/buffer';
import { decryptJsonWithKey, decryptWithKey, deriveKey, deriveKeyForKdf, encryptJsonWithKey, isLegacyKdf } from '@/core/encryption/encryption';
import { DEFAULT_SETTINGS } from '@/core/settings';
// Import modules to get access to mocked functions
import * as sessionManager from '@/platform/auth/sessionManager';
import {
  assertNoKeychainRecord,
  getKeychainRecord,
  saveKeychainRecord,
} from '@/platform/storage/walletStorage';

const { mockDetectUtxoAddress } = vi.hoisted(() => ({ mockDetectUtxoAddress: vi.fn() }));

describe('WalletManager', () => {
  let walletManager: WalletManager;
  let mocks: ReturnType<typeof setupMocks>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks = setupMocks();

    // Mock chrome.alarms API
    global.chrome = {
      ...global.chrome,
      alarms: {
        create: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(true),
        onAlarm: {
          addListener: vi.fn(),
        },
      },
    } as any;

    // Setup the actual mocked module functions
    vi.mocked(sessionManager.setLastActiveTime).mockImplementation(mocks.sessionManager.setLastActiveTime);
    vi.mocked(sessionManager.getUnlockedSecret).mockImplementation(mocks.sessionManager.getUnlockedSecret);
    vi.mocked(sessionManager.storeUnlockedSecret).mockImplementation(mocks.sessionManager.storeUnlockedSecret);
    vi.mocked(sessionManager.clearUnlockedSecret).mockImplementation(mocks.sessionManager.clearUnlockedSecret);
    vi.mocked(sessionManager.clearAllUnlockedSecrets).mockImplementation(mocks.sessionManager.clearAllUnlockedSecrets);
    vi.mocked(sessionManager.initializeSession).mockImplementation(mocks.sessionManager.initializeSession || vi.fn().mockResolvedValue(undefined));
    vi.mocked(sessionManager.scheduleSessionExpiry).mockResolvedValue(undefined);
    vi.mocked(sessionManager.clearSessionExpiry).mockResolvedValue(undefined);
    vi.mocked(sessionManager.getKeychainMasterKey).mockImplementation(mocks.sessionManager.getKeychainMasterKey);
    vi.mocked(sessionManager.storeKeychainMasterKey).mockImplementation(mocks.sessionManager.storeKeychainMasterKey);

    vi.mocked(getKeychainRecord).mockImplementation(mocks.walletStorage.getKeychainRecord);
    vi.mocked(saveKeychainRecord).mockImplementation(mocks.walletStorage.saveKeychainRecord);
    vi.mocked(assertNoKeychainRecord).mockResolvedValue(undefined);

    vi.mocked(getAddressFromMnemonic).mockImplementation(mocks.bitcoin.getAddressFromMnemonic);
    vi.mocked(getDerivationPathForAddressFormat).mockImplementation(mocks.bitcoin.getDerivationPathForAddressFormat);
    vi.mocked(normalizeAddressForComparison).mockImplementation(address => address.toLowerCase());

    vi.mocked(deriveKey).mockImplementation(mocks.keyBased.deriveKey);
    vi.mocked(deriveKeyForKdf).mockImplementation(mocks.keyBased.deriveKey);
    vi.mocked(isLegacyKdf).mockImplementation((kdf) => kdf.algorithm !== 'argon2id');
    vi.mocked(decryptJsonWithKey).mockImplementation(mocks.keyBased.decryptJsonWithKey);
    vi.mocked(decryptWithKey).mockImplementation(mocks.keyBased.decryptWithKey);
    vi.mocked(base64ToBuffer).mockReturnValue(new Uint8Array([1, 2, 3]));

    // Mock HD key derivation
    vi.mocked(mnemonicToSeedSync).mockReturnValue(new Uint8Array(64));
    // Every node derives to the same stub, including the chain nodes addresses now hang from.
    const node: any = {
      publicKey: new Uint8Array([2, 3, 4]),
      privateKey: new Uint8Array([1, 2, 3]),
      derive: vi.fn(() => node),
    };
    vi.mocked(HDKey.fromMasterSeed).mockReturnValue({ derive: vi.fn().mockReturnValue(node) } as any);
    vi.mocked(bytesToHex).mockReturnValue('0203040506');

    walletManager = new WalletManager();
  });

  describe('Basic State', () => {
    it('should initialize with empty wallets', () => {
      expect(walletManager.getWallets()).toEqual([]);
      expect(walletManager.getActiveWallet()).toBeUndefined();
    });

    it('should update last active time', async () => {
      await walletManager.setLastActiveTime();
      expect(mocks.sessionManager.setLastActiveTime).toHaveBeenCalledOnce();
    });
  });

  describe('Settings persistence', () => {
    const originalNode = 'https://saved-node.example';
    const rejectedNode = 'https://unsaved-node.example';

    function deferredWrite() {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    }

    beforeEach(async () => {
      const keychain = createTestKeychain();
      keychain.settings.counterpartyApiBase = originalNode;
      mockKeychainUnlocked(mocks, keychain);
      vi.mocked(encryptJsonWithKey).mockReset().mockResolvedValue('settings-encrypted');
      vi.mocked(saveKeychainRecord).mockResolvedValue(undefined);
      vi.mocked(sessionManager.updateSessionTimeout).mockReset().mockResolvedValue(undefined);
      await walletManager.refreshWallets();
    });

    it.each(['encryption', 'storage'] as const)('restores confirmed settings after a failed %s step', async step => {
      const before = walletManager.getSettings();
      const failure = new Error(`${step} failed`);
      if (step === 'encryption') vi.mocked(encryptJsonWithKey).mockRejectedValueOnce(failure);
      else vi.mocked(saveKeychainRecord).mockRejectedValueOnce(failure);

      await expect(walletManager.updateSettings({
        counterpartyApiBase: rejectedNode, strictTransactionVerification: false, autoLockTimer: '1m',
      })).rejects.toBe(failure);

      expect(walletManager.getSettings()).toEqual(before);
      expect(sessionManager.updateSessionTimeout).not.toHaveBeenCalled();
      if (step === 'encryption') expect(saveKeychainRecord).not.toHaveBeenCalled();
    });

    it('does not carry a rejected node or security flag into the next queued save', async () => {
      const write = deferredWrite();
      const failure = new Error('Storage failed');
      vi.mocked(saveKeychainRecord).mockImplementationOnce(() => write.promise);
      const failed = expect(walletManager.updateSettings({
        counterpartyApiBase: rejectedNode, strictTransactionVerification: false,
      })).rejects.toBe(failure);
      const next = walletManager.updateSettings({ fiat: 'jpy' });
      await vi.waitFor(() => expect(saveKeychainRecord).toHaveBeenCalledTimes(1));
      write.reject(failure);
      await failed;
      await next;

      expect(walletManager.getSettings()).toMatchObject({
        counterpartyApiBase: originalNode, strictTransactionVerification: true, fiat: 'jpy',
      });
      expect(saveKeychainRecord).toHaveBeenCalledTimes(2);
      expect(vi.mocked(encryptJsonWithKey).mock.calls[1]![0]).toMatchObject({ settings: {
        counterpartyApiBase: originalNode, strictTransactionVerification: true, fiat: 'jpy',
      } });
    });

    it('does not restore pre-lock settings when a pending storage write rejects', async () => {
      const write = deferredWrite();
      const failure = new Error('Storage failed after lock');
      vi.mocked(saveKeychainRecord).mockImplementationOnce(() => write.promise);
      const failed = expect(walletManager.updateSettings({ counterpartyApiBase: rejectedNode })).rejects.toBe(failure);
      await vi.waitFor(() => expect(saveKeychainRecord).toHaveBeenCalledTimes(1));
      await walletManager.lockKeychain();
      write.reject(failure);
      await failed;

      expect(walletManager.getSettings()).toEqual(DEFAULT_SETTINGS);
      expect(walletManager['keychain']).toBeNull();
    });

    it('retains committed keychain settings if the later session timeout update fails', async () => {
      const failure = new Error('Session timeout storage failed');
      vi.mocked(sessionManager.updateSessionTimeout).mockRejectedValueOnce(failure);
      await expect(walletManager.updateSettings({ autoLockTimer: '1m' })).rejects.toBe(failure);

      expect(saveKeychainRecord).toHaveBeenCalledTimes(1);
      expect(vi.mocked(encryptJsonWithKey).mock.calls[0]![0]).toMatchObject({ settings: { autoLockTimer: '1m' } });
      expect(walletManager.getSettings()).toMatchObject({ counterpartyApiBase: originalNode, autoLockTimer: '1m' });
      expect(sessionManager.updateSessionTimeout).toHaveBeenCalledWith(60_000);
    });
  });

  describe('Wallet Refresh (Service Worker Restart)', () => {
    it('should reload wallets from session when master key is available', async () => {
      const testWallet = createTestWallet();
      const keychain = createTestKeychain([testWallet]);

      // Mock that keychain is unlocked (master key in session)
      mockKeychainUnlocked(mocks, keychain);

      await walletManager.refreshWallets();

      const wallets = walletManager.getWallets();
      expect(wallets).toHaveLength(1);
      expect(wallets[0]!.name).toBe(testWallet.name);
      expect(wallets[0]!.type).toBe(testWallet.type);
    });

    it('should handle no master key gracefully (keychain locked)', async () => {
      // No master key in session (keychain locked)
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue(null);

      await walletManager.refreshWallets();

      expect(walletManager.getWallets()).toEqual([]);
    });

    it('should handle missing keychain record gracefully', async () => {
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue({} as CryptoKey);
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(null);

      await walletManager.refreshWallets();

      expect(walletManager.getWallets()).toEqual([]);
    });

    it('should call selectWallet to restore addresses after SW restart', async () => {
      const testWallet = createTestWallet();
      const keychain = createTestKeychain([testWallet]);

      // Mock that keychain is unlocked (master key in session) but no secrets in memory
      mockKeychainUnlocked(mocks, keychain);
      // decryptWithKey returns the wallet secret (needed by selectWallet)
      mocks.keyBased.decryptWithKey.mockResolvedValue('test mnemonic');

      await walletManager.refreshWallets();

      // selectWallet should have been called, which stores the unlocked secret
      expect(mocks.sessionManager.storeUnlockedSecret).toHaveBeenCalledWith(
        testWallet.id,
        'test mnemonic'
      );
      // The active wallet should be set and have derived addresses
      const active = walletManager.getActiveWallet();
      expect(active).toBeDefined();
      expect(active!.id).toBe(testWallet.id);
      expect(active!.addresses.length).toBeGreaterThan(0);
    });
  });

  describe('Wallet Management', () => {
    it('should get wallet by ID', () => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];

      const found = walletManager.getWalletById(wallet.id);
      expect(found).toEqual(wallet);
    });

    it('finds an address\'s public key however its bech32 is cased', () => {
      const address = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
      const pubKey = '02' + 'ab'.repeat(32);
      walletManager['wallets'] = [{ ...createTestWallet(), addresses: [{ address, pubKey, path: "m/84'/0'/0'/0/0", name: 'Address 1' }] }] as never;

      expect(walletManager.findAddressPubkey(address.toUpperCase())).toBe(pubKey);
      expect(walletManager.findAddressPubkey(address)).toBe(pubKey);
    });

    it('should return undefined for non-existent wallet', () => {
      const found = walletManager.getWalletById('non-existent');
      expect(found).toBeUndefined();
    });

    it('selects a wallet by decrypting its secret and deriving its addresses', async () => {
      const wallet = createTestWallet({ addressCount: 1 });
      const keychain = createTestKeychain([wallet]);
      walletManager['wallets'] = [wallet];
      walletManager['keychain'] = keychain;
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue({} as CryptoKey);
      mocks.keyBased.decryptWithKey.mockResolvedValue('test mnemonic');
      const node: any = { publicKey: new Uint8Array([2, 3, 4]), derive: vi.fn(() => node) };
      vi.mocked(HDKey.fromMasterSeed).mockReturnValue({ derive: vi.fn().mockReturnValue(node) } as any);
      vi.mocked(encodeAddress).mockReturnValue('bc1qselected');

      await walletManager.selectWallet(wallet.id);

      expect(walletManager.getActiveWallet()).toEqual(wallet);
      expect(wallet.addresses).toHaveLength(1);
      expect(mocks.sessionManager.storeUnlockedSecret).toHaveBeenCalledWith(
        wallet.id,
        'test mnemonic'
      );
    });
  });

  describe('Address Format Changes', () => {
    it('preserves the wallet address count and selected derivation index', async () => {
      const wallet = createTestWallet({
        addressFormat: AddressFormat.P2PKH,
        addressCount: 3,
        addresses: [0, 1, 2].map(index => ({
          name: `Address ${index + 1}`,
          address: `legacy-${index}`,
          path: `m/44'/0'/0'/0/${index}`,
          pubKey: `02legacy${index}`,
        })),
      });
      const keychain = createTestKeychain([wallet]);
      keychain.settings.lastActiveAddress = 'legacy-2';
      walletManager['wallets'] = [wallet];
      walletManager['keychain'] = keychain;
      walletManager['activeWalletId'] = wallet.id;
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue('test mnemonic');
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue({} as CryptoKey);
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(createTestKeychainRecord());
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/86'/0'/0'/0");
      // A node's key names the last step of the path that reached it, from the master key or from
      // the chain node the addresses are taken from.
      const nodeAt = (path: string): any => ({
        publicKey: new Uint8Array([2, Number(path.split('/').at(-1))]),
        derive: (next: string) => nodeAt(next),
      });
      vi.mocked(HDKey.fromMasterSeed).mockReturnValue({ derive: vi.fn(nodeAt) } as any);
      vi.mocked(encodeAddress).mockImplementation(
        publicKey => `taproot-${publicKey[1]}`
      );

      await walletManager.updateWalletAddressFormat(wallet.id, AddressFormat.P2TR);

      expect(wallet.addressFormat).toBe(AddressFormat.P2TR);
      expect(wallet.addressCount).toBe(3);
      expect(wallet.addresses.map(address => address.address)).toEqual([
        'taproot-0',
        'taproot-1',
        'taproot-2',
      ]);
      // The saved keychain replaces the live one, so read it back rather than the object passed in.
      const saved = walletManager['keychain']!;
      expect(saved.wallets[0]!.addressCount).toBe(3);
      expect(saved.wallets[0]!.addressFormat).toBe(AddressFormat.P2TR);
      expect(saved.settings.lastActiveAddress).toBe('taproot-2');
    });
  });

  describe('Wallet Locking', () => {
    it('should clear specific wallet secret', () => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];

      mockWalletUnlocked(mocks, wallet.id);

      walletManager.clearWalletSecret(wallet.id);

      expect(vi.mocked(sessionManager.clearUnlockedSecret)).toHaveBeenCalledWith(wallet.id);
    });

    it('should lock entire keychain', async () => {
      const wallets = createMultipleWallets(3);
      walletManager['wallets'] = wallets;

      await walletManager.lockKeychain();

      expect(vi.mocked(sessionManager.clearAllUnlockedSecrets)).toHaveBeenCalled();
    });

    it('clears in-memory keychain state and the alarm even when storage cleanup fails', async () => {
      walletManager['keychain'] = createTestKeychain();
      vi.mocked(sessionManager.clearAllUnlockedSecrets)
        .mockRejectedValueOnce(new Error('session storage failed'));

      await expect(walletManager.lockKeychain()).rejects.toThrow('session storage failed');

      expect(walletManager['keychain']).toBeNull();
      expect(sessionManager.clearSessionExpiry).toHaveBeenCalled();
    });
  });

  describe('UTXO Addresses', () => {
    const MNEMONIC = 'test mnemonic phrase';
    /** The live keychain record: a saved change replaces the keychain rather than editing it. */
    const liveRecord = () => walletManager['keychain']!.wallets[0]!;

    /** An unlocked Counterwallet mnemonic wallet with two sequential addresses. */
    function setupCounterwalletWallet() {
      const wallet = createTestWallet({
        addressFormat: AddressFormat.Counterwallet,
        addressCount: 2,
      });
      const record: WalletRecord = {
        id: wallet.id,
        name: wallet.name,
        type: 'mnemonic',
        addressFormat: AddressFormat.Counterwallet,
        addressCount: 2,
        previewAddress: '',
        encryptedSecret: 'encrypted-test-secret',
      };
      walletManager['wallets'] = [wallet];
      walletManager['keychain'] = { version: 1, wallets: [record], settings: {} as never };
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue(MNEMONIC);
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue({} as CryptoKey);
      vi.mocked(isCounterwalletFormat).mockReturnValue(true);
      return { wallet };
    }

    beforeEach(() => {
      mockDetectUtxoAddress.mockResolvedValue({ status: 'none' });
    });

    it('keeps a funded UTXO address on the record, so it survives the next unlock', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });

      const added = await walletManager.addUtxoAddress(wallet.id, 1);

      expect(added).toMatchObject({ name: 'UTXO Address 2', path: "m/0'/1/1" });
      expect(liveRecord().extraPaths).toEqual(["m/0'/1/1"]);
      expect(mocks.walletStorage.saveKeychainRecord).toHaveBeenCalled();
    });

    it('reports an empty change address as nothing found, and keeps nothing', async () => {
      const { wallet } = setupCounterwalletWallet();

      await expect(walletManager.addUtxoAddress(wallet.id, 0)).resolves.toBeNull();
      expect(liveRecord().extraPaths).toBeUndefined();
      expect(mocks.walletStorage.saveKeychainRecord).not.toHaveBeenCalled();
    });

    it('refuses to call an unreachable lookup an empty address', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'unavailable' });

      await expect(walletManager.addUtxoAddress(wallet.id, 0)).rejects.toThrow(
        'Could not check for a UTXO address'
      );
      expect(liveRecord().extraPaths).toBeUndefined();
    });

    it('does not add the same path twice', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });

      await walletManager.addUtxoAddress(wallet.id, 1);
      mockDetectUtxoAddress.mockClear();
      await walletManager.addUtxoAddress(wallet.id, 1);

      expect(liveRecord().extraPaths).toEqual(["m/0'/1/1"]);
      expect(mockDetectUtxoAddress).not.toHaveBeenCalled();
    });

    it('leaves the sequential run alone when a UTXO address is added', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });

      await walletManager.addUtxoAddress(wallet.id, 1);

      // The sequential run is untouched and the UTXO address is appended after it.
      expect(wallet.addresses).toHaveLength(3);
      expect(wallet.addresses.at(-1)).toMatchObject({ path: "m/0'/1/1" });
    });

    it('forgets a kept UTXO address on request', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });
      await walletManager.addUtxoAddress(wallet.id, 1);

      await walletManager.removeUtxoAddress(wallet.id, "m/0'/1/1");

      expect(liveRecord().extraPaths).toEqual([]);
      expect(wallet.addresses).toHaveLength(2);
      expect(wallet.addresses.some((address) => address.path === "m/0'/1/1")).toBe(false);
    });

    it('sweeps every address in one pass, writing the keychain once', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });

      const found = await walletManager.sweepUtxoAddresses(wallet.id);

      expect(found).toHaveLength(2);
      expect(liveRecord().extraPaths).toEqual(["m/0'/1/0", "m/0'/1/1"]);
      expect(mockDetectUtxoAddress).toHaveBeenCalledTimes(2);
      // One persist for the pass, not one per address.
      expect(mocks.walletStorage.saveKeychainRecord).toHaveBeenCalledTimes(1);
    });

    it('checks only the indexes it is given', async () => {
      const { wallet } = setupCounterwalletWallet();

      await walletManager.sweepUtxoAddresses(wallet.id, [1]);

      expect(mockDetectUtxoAddress).toHaveBeenCalledTimes(1);
      expect(mockDetectUtxoAddress).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1);
    });

    it('does not re-ask about an address it already keeps', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'found', value: '1utxo' });
      await walletManager.sweepUtxoAddresses(wallet.id, [0]);
      mockDetectUtxoAddress.mockClear();

      await walletManager.sweepUtxoAddresses(wallet.id, [0, 1]);

      expect(mockDetectUtxoAddress).toHaveBeenCalledTimes(1);
      expect(mockDetectUtxoAddress).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1);
    });

    it('writes nothing and stays quiet when a sweep finds nothing', async () => {
      const { wallet } = setupCounterwalletWallet();

      await expect(walletManager.sweepUtxoAddresses(wallet.id)).resolves.toEqual([]);
      expect(liveRecord().extraPaths).toBeUndefined();
      expect(mocks.walletStorage.saveKeychainRecord).not.toHaveBeenCalled();
    });

    it('swallows an unreachable sweep, unlike the deliberate check', async () => {
      const { wallet } = setupCounterwalletWallet();
      mockDetectUtxoAddress.mockResolvedValue({ status: 'unavailable' });

      await expect(walletManager.sweepUtxoAddresses(wallet.id)).resolves.toEqual([]);
      await expect(walletManager.addUtxoAddress(wallet.id, 0)).rejects.toThrow(
        'Could not check for a UTXO address'
      );
    });

    it('sweeps nothing for a wallet that cannot have one, rather than throwing', async () => {
      const { wallet } = setupCounterwalletWallet();
      vi.mocked(isCounterwalletFormat).mockReturnValue(false);

      await expect(walletManager.sweepUtxoAddresses(wallet.id)).resolves.toEqual([]);
      expect(mockDetectUtxoAddress).not.toHaveBeenCalled();
    });

    it('turns away formats that cannot have one', async () => {
      const { wallet } = setupCounterwalletWallet();
      vi.mocked(isCounterwalletFormat).mockReturnValue(false);

      await expect(walletManager.addUtxoAddress(wallet.id, 0)).rejects.toThrow(
        'UTXO addresses exist only for Counterwallet address formats'
      );
    });

    it('turns away private key wallets, which have no branch to look on', async () => {
      const wallet = createPrivateKeyWallet();
      walletManager['wallets'] = [wallet];

      await expect(walletManager.addUtxoAddress(wallet.id, 0)).rejects.toThrow(
        'Only mnemonic wallets have UTXO addresses'
      );
    });
  });

  describe('Address Preview', () => {
    it('should get preview address for type', async () => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];

      // Mock the wallet being unlocked with a mnemonic
      const mnemonic = 'test mnemonic phrase';
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue(mnemonic);
      mocks.bitcoin.getAddressFromMnemonic.mockReturnValue('bc1qpreview');
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/84'/0'/0'");

      const preview = await walletManager.getPreviewAddressForFormat(wallet.id, AddressFormat.P2WPKH);

      expect(preview).toBe('bc1qpreview');
      expect(mocks.bitcoin.getAddressFromMnemonic).toHaveBeenCalledWith(
        mnemonic,
        "m/84'/0'/0'/0",
        AddressFormat.P2WPKH
      );
    });

    it('derives the preview at the requested address index', async () => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue('test mnemonic phrase');
      mocks.bitcoin.getAddressFromMnemonic.mockReturnValue('bc1pindex3');
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/86'/0'/0'");

      await expect(
        walletManager.getPreviewAddressForFormat(wallet.id, AddressFormat.P2TR, 3)
      ).resolves.toBe('bc1pindex3');
      expect(mocks.bitcoin.getAddressFromMnemonic).toHaveBeenCalledWith(
        'test mnemonic phrase',
        "m/86'/0'/0'/3",
        AddressFormat.P2TR
      );
    });

    it.each([-1, 1.5, Number.NaN])('refuses the preview address index %s', async (index) => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue('test mnemonic phrase');

      await expect(
        walletManager.getPreviewAddressForFormat(wallet.id, AddressFormat.P2WPKH, index)
      ).rejects.toThrow('Invalid preview address index');
      expect(mocks.bitcoin.getAddressFromMnemonic).not.toHaveBeenCalled();
    });

    it('uses the stored hex field for a private-key wallet preview', async () => {
      const wallet = createPrivateKeyWallet();
      walletManager['wallets'] = [wallet];
      const privateKeyHex = '11'.repeat(32);
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue(JSON.stringify({
        wif: 'Ltest',
        hex: privateKeyHex,
        compressed: true,
      }));
      vi.mocked(getAddressFromPrivateKey).mockReturnValue('1preview');

      await expect(
        walletManager.getPreviewAddressForFormat(wallet.id, AddressFormat.P2PKH)
      ).resolves.toBe('1preview');
      expect(getAddressFromPrivateKey).toHaveBeenCalledWith(
        privateKeyHex,
        AddressFormat.P2PKH,
        true
      );
    });

    it('should throw error for locked wallet', async () => {
      const wallet = createTestWallet();
      walletManager['wallets'] = [wallet];

      // Mock wallet is locked (no secret available)
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue(null);

      await expect(
        walletManager.getPreviewAddressForFormat(wallet.id, AddressFormat.P2WPKH)
      ).rejects.toThrow('Wallet must be unlocked to get preview address');
    });

    it('should throw error for non-existent wallet', async () => {
      // Mock wallet is unlocked but doesn't exist in wallets array
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue('test mnemonic');
      walletManager['wallets'] = []; // Empty wallets array

      await expect(
        walletManager.getPreviewAddressForFormat('non-existent', AddressFormat.P2WPKH)
      ).rejects.toThrow('Wallet not found');
    });
  });

  describe('Keychain Unlock', () => {
    it('refuses to create over an existing keychain when the session key is missing', async () => {
      vi.mocked(sessionManager.getKeychainMasterKey).mockResolvedValueOnce(null);
      vi.mocked(assertNoKeychainRecord).mockRejectedValue(
        new Error('A keychain already exists. Unlock it before adding a wallet.')
      );

      await expect(
        walletManager['mutateVault'](() => walletManager['getOrCreateKeychain']('test-password'))
      ).rejects.toThrow('already exists');
      expect(saveKeychainRecord).not.toHaveBeenCalled();
    });

    it('should unlock keychain with correct password', async () => {
      const testWallet = createTestWallet();
      const keychain = createTestKeychain([testWallet]);
      const keychainRecord = createTestKeychainRecord();
      const mockMasterKey = {} as CryptoKey;

      // Setup mocks for unlock flow
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(keychainRecord);
      mocks.keyBased.deriveKey.mockResolvedValue(mockMasterKey);
      mocks.keyBased.decryptJsonWithKey.mockResolvedValue(keychain);
      mocks.keyBased.decryptWithKey.mockResolvedValue('test mnemonic');
      mocks.bitcoin.getAddressFromMnemonic.mockReturnValue('bc1qtest');
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/84'/0'/0'");

      await walletManager.unlockKeychain('test-password');

      // Should have derived key from password via the stored KDF descriptor
      expect(deriveKeyForKdf).toHaveBeenCalled();
      // Should have stored master key in session
      expect(mocks.sessionManager.storeKeychainMasterKey).toHaveBeenCalled();
      expect(
        vi.mocked(sessionManager.initializeSession).mock.invocationCallOrder[0]!
      ).toBeLessThan(
        vi.mocked(sessionManager.storeKeychainMasterKey).mock.invocationCallOrder[0]!
      );
    });

    it('should throw error when no keychain exists', async () => {
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(null);

      await expect(walletManager.unlockKeychain('test-password')).rejects.toThrow(
        'No keychain found'
      );
    });
  });

  describe('Session Alarm Management', () => {
    it('should schedule session expiry alarm when unlocking keychain', async () => {
      const testWallet = createTestWallet();
      const keychain = createTestKeychain([testWallet]);
      const keychainRecord = createTestKeychainRecord();
      const mockMasterKey = {} as CryptoKey;

      // Setup mocks for unlock flow
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(keychainRecord);
      mocks.keyBased.deriveKey.mockResolvedValue(mockMasterKey);
      mocks.keyBased.decryptJsonWithKey.mockResolvedValue(keychain);
      mocks.keyBased.decryptWithKey.mockResolvedValue('test mnemonic');
      mocks.bitcoin.getAddressFromMnemonic.mockReturnValue('bc1qtest');
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/84'/0'/0'");

      await walletManager.unlockKeychain('test-password');

      // Should have initialized session with timeout
      expect(mocks.sessionManager.initializeSession).toHaveBeenCalledWith(5 * 60 * 1000);
      // Should have scheduled alarm
      expect(sessionManager.scheduleSessionExpiry).toHaveBeenCalledWith(5 * 60 * 1000);
    });

    it('should clear session expiry alarm when locking keychain', async () => {
      await walletManager.lockKeychain();

      // Should have cleared the alarm via sessionManager
      expect(sessionManager.clearSessionExpiry).toHaveBeenCalled();
    });

    it("takes the session timeout from the keychain's saved auto-lock timer", async () => {
      const testWallet = createTestWallet();
      const keychain = createTestKeychain([testWallet]);
      keychain.settings.autoLockTimer = '15m';
      const keychainRecord = createTestKeychainRecord();
      const mockMasterKey = {} as CryptoKey;

      // Setup mocks
      mocks.walletStorage.getKeychainRecord.mockResolvedValue(keychainRecord);
      mocks.keyBased.deriveKey.mockResolvedValue(mockMasterKey);
      mocks.keyBased.decryptJsonWithKey.mockResolvedValue(keychain);
      mocks.keyBased.decryptWithKey.mockResolvedValue('test mnemonic');
      mocks.bitcoin.getAddressFromMnemonic.mockReturnValue('bc1qtest');
      mocks.bitcoin.getDerivationPathForAddressFormat.mockReturnValue("m/84'/0'/0'");

      await walletManager.unlockKeychain('test-password');

      // Settings live inside the decrypted keychain, so unlock always has a saved timer to read
      expect(mocks.sessionManager.initializeSession).toHaveBeenCalledWith(15 * 60 * 1000);
      expect(sessionManager.scheduleSessionExpiry).toHaveBeenCalledWith(15 * 60 * 1000);
    });
  });

  describe('PSBT Signing', () => {
    const verifiedInput = (index: number, address = 'bc1qhardware') => ({
      index, address, txid: '11'.repeat(32), vout: 0, amount: 100_000n,
      script: new Uint8Array(22), rawTransaction: new Uint8Array(),
    });
    it('uses the active address for fallback signing when signInputs is omitted', async () => {
      const wallet = createTestWallet({
        addresses: [
          { name: 'Address 1', address: 'bc1qfirst', path: "m/84'/0'/0'/0/0", pubKey: '02aa' },
          { name: 'Address 2', address: 'bc1qactive', path: "m/84'/0'/0'/0/1", pubKey: '02bb' },
        ],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      vi.spyOn(walletManager, 'getSettings').mockReturnValue({ lastActiveAddress: 'bc1qactive' } as any);
      const privateKeySpy = vi.spyOn(walletManager, 'getPrivateKey').mockResolvedValue({
        hex: '11'.repeat(32),
        wif: 'test-wif',
        compressed: true,
      });
      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [], outputs: [],
      } as unknown as ReturnType<typeof extractPsbtDetails>);

      const result = await walletManager.signPsbt('test-psbt');

      expect(result).toBe('signed-psbt');
      expect(privateKeySpy).toHaveBeenCalledWith(wallet.id, "m/84'/0'/0'/0/1");
      expect(signVerifiedPSBT).toHaveBeenCalledWith(
        'test-psbt',
        '11'.repeat(32),
        [],
        AddressFormat.P2WPKH,
        undefined,
        true,
        {},
      );
    });

    it('verifies all PSBT prevouts on software signing unless an unsigned null-outpoint placeholder is explicitly allowed', async () => {
      const wallet = createTestWallet({
        type: 'mnemonic',
        addressFormat: AddressFormat.P2WPKH,
        addresses: [
          { name: 'Address 1', address: 'bc1qactive', path: "m/84'/0'/0'/0/0", pubKey: '02aa' },
        ],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      vi.spyOn(walletManager, 'getSettings').mockReturnValue({ lastActiveAddress: 'bc1qactive' } as any);
      vi.spyOn(walletManager, 'getPrivateKey').mockResolvedValue({
        hex: '11'.repeat(32),
        wif: 'test-wif',
        compressed: true,
      });
      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [], outputs: [],
      } as unknown as ReturnType<typeof extractPsbtDetails>);
      mocks.sessionManager.getUnlockedSecret.mockResolvedValue('test mnemonic');
      const { parsePSBT } = await import('@/core/bitcoin/psbt');

      // 1. Multi-party PSBT without placeholder option: verifies ALL inputs (no inputIndices filter).
      vi.mocked(parsePSBT).mockReturnValueOnce({
        inputsLength: 2,
        getInput: (index: number) => ({
          txid: new Uint8Array(32).fill(index === 0 ? 0xaa : 0xbb),
          index: 0,
        }),
      } as any);
      vi.mocked(verifyPsbtPrevouts).mockClear();
      await walletManager.signPsbt('multiparty-psbt', { bc1qactive: [1] });
      expect(verifyPsbtPrevouts).toHaveBeenCalledWith(
        'multiparty-psbt',
        expect.not.objectContaining({ inputIndices: expect.anything() }),
      );

      // 2. Listing PSBT with approved null-outpoint placeholder on unsigned input 0: skips only input 0.
      vi.mocked(parsePSBT).mockReturnValueOnce({
        inputsLength: 2,
        getInput: (index: number) => ({
          txid: index === 0 ? new Uint8Array(32) : new Uint8Array(32).fill(0xbb),
          index: 0,
        }),
      } as any);
      vi.mocked(verifyPsbtPrevouts).mockClear();
      await walletManager.signPsbt('listing-psbt', { bc1qactive: [1] }, undefined, undefined, {
        placeholderInputIndices: [0],
      });
      expect(verifyPsbtPrevouts).toHaveBeenCalledWith(
        'listing-psbt',
        expect.objectContaining({ inputIndices: [1] }),
      );

      // 3. Forged placeholder option on a non-null input 0: refuses to skip and verifies ALL inputs.
      vi.mocked(parsePSBT).mockReturnValueOnce({
        inputsLength: 2,
        getInput: (index: number) => ({
          txid: new Uint8Array(32).fill(index === 0 ? 0xaa : 0xbb),
          index: 0,
        }),
      } as any);
      vi.mocked(verifyPsbtPrevouts).mockClear();
      await walletManager.signPsbt('forged-placeholder-psbt', { bc1qactive: [1] }, undefined, undefined, {
        placeholderInputIndices: [0],
      });
      expect(verifyPsbtPrevouts).toHaveBeenCalledWith(
        'forged-placeholder-psbt',
        expect.not.objectContaining({ inputIndices: expect.anything() }),
      );
    });

    it('returns a verified Trezor PSBT for an explicit all-input Native SegWit request', async () => {
      const wallet = createTestWallet({
        type: 'hardware',
        addresses: [{
          name: 'Address 1',
          address: 'bc1qhardware',
          path: "m/84'/0'/0'/0/0",
          pubKey: '02aa',
        }],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [{ index: 0, txid: '11'.repeat(32), vout: 0, sighashType: 0x01 }],
      } as ReturnType<typeof extractPsbtDetails>);
      vi.mocked(verifyPsbtPrevouts).mockResolvedValueOnce({ hex: 'provider_psbt' as VerifiedPsbtHex, prevouts: [verifiedInput(0)] });
      const signHardwarePsbt = vi.fn().mockResolvedValue({
        signedTxHex: 'signed_raw',
        signedPsbtHex: 'signed_hardware_psbt',
      });
      vi.spyOn(walletManager['signer'] as any, 'getInitializedTrezor').mockResolvedValue({
        trezor: { signPsbt: signHardwarePsbt },
        DerivationPaths: { stringToPath: vi.fn().mockReturnValue([0x80000054, 0x80000000, 0x80000000, 0, 0]) },
        hardwareData: {},
      });

      await expect(walletManager.signPsbt(
        'provider_psbt',
        { bc1qhardware: [0] },
        [0x01],
      )).resolves.toBe('signed_hardware_psbt');
      expect(signHardwarePsbt).toHaveBeenCalledWith(expect.objectContaining({
        psbtHex: 'provider_psbt',
        sighashTypes: [0x01],
        resultFormat: 'signed_psbt',
        inputPaths: new Map([[0, [0x80000054, 0x80000000, 0x80000000, 0, 0]]]),
      }));
    });

    it('accepts a pre-signed buyer input while signing exact-offer acceptance', async () => {
      vi.mocked(verifyPsbtPrevouts).mockResolvedValueOnce({ hex: 'provider_psbt' as VerifiedPsbtHex,
        prevouts: [verifiedInput(0, 'bc1qbuyer'), verifiedInput(1)] });
      const wallet = createTestWallet({
        type: 'hardware',
        addresses: [{
          name: 'Address 1',
          address: 'bc1qhardware',
          path: "m/84'/0'/0'/0/0",
          pubKey: '02aa',
        }],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      const signHardwarePsbt = vi.fn().mockResolvedValue({
        signedTxHex: 'signed_raw',
        signedPsbtHex: 'signed_acceptance_psbt',
      });
      vi.spyOn(walletManager['signer'] as any, 'getInitializedTrezor').mockResolvedValue({
        trezor: { signPsbt: signHardwarePsbt },
        DerivationPaths: { stringToPath: vi.fn().mockReturnValue([0x80000054, 0x80000000, 0x80000000, 0, 0]) },
        hardwareData: {},
      });
      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [
          {
            index: 0,
            txid: '11'.repeat(32),
            vout: 0,
            sighashType: 0x01,
            hasSignatures: true,
          },
          { index: 1, txid: '22'.repeat(32), vout: 0, sighashType: 0x01 },
        ],
      } as ReturnType<typeof extractPsbtDetails>);

      await expect(walletManager.signPsbt(
        'provider_psbt',
        { bc1qhardware: [1] },
        [0x01, 0x01],
      )).resolves.toBe('signed_acceptance_psbt');
      expect(signHardwarePsbt).toHaveBeenCalledWith(expect.objectContaining({
        inputPaths: new Map([[1, [0x80000054, 0x80000000, 0x80000000, 0, 0]]]),
      }));
    });

    it('rejects ambiguous, unsigned-external, and partial-sighash Trezor requests', async () => {
      const wallet = createTestWallet({
        type: 'hardware',
        addresses: [{
          name: 'Address 1',
          address: 'bc1qhardware',
          path: "m/84'/0'/0'/0/0",
          pubKey: '02aa',
        }],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      const signHardwarePsbt = vi.fn();
      vi.spyOn(walletManager['signer'] as any, 'getInitializedTrezor').mockResolvedValue({
        trezor: { signPsbt: signHardwarePsbt },
        DerivationPaths: { stringToPath: vi.fn().mockReturnValue([0x80000054, 0x80000000, 0x80000000, 0, 0]) },
        hardwareData: {},
      });

      await expect(walletManager.signPsbt('provider_psbt')).rejects.toThrow(/explicit signInputs/);

      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [
          { index: 0, txid: '11'.repeat(32), vout: 0, sighashType: 0x01 },
          { index: 1, txid: '22'.repeat(32), vout: 0, sighashType: 0x01 },
        ],
      } as ReturnType<typeof extractPsbtDetails>);
      await expect(walletManager.signPsbt(
        'provider_psbt',
        { bc1qhardware: [0] },
        [0x01, 0x01],
      )).rejects.toThrow(/external input 1.*pre-signed/);

      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [{ index: 0, txid: '11'.repeat(32), vout: 0, sighashType: 0x83 }],
      } as ReturnType<typeof extractPsbtDetails>);
      await expect(walletManager.signPsbt(
        'provider_psbt',
        { bc1qhardware: [0] },
        [0x83],
      )).rejects.toThrow(/only ordinary SIGHASH_ALL/);

      vi.mocked(extractPsbtDetails).mockReturnValue({
        inputs: [
          { index: 0, txid: '11'.repeat(32), vout: 0, sighashType: 0x01 },
          {
            index: 1,
            txid: '22'.repeat(32),
            vout: 0,
            sighashType: 0x83,
            hasSignatures: true,
          },
        ],
      } as ReturnType<typeof extractPsbtDetails>);
      await expect(walletManager.signPsbt(
        'provider_psbt',
        { bc1qhardware: [0] },
        // A site cannot disguise the embedded external 0x83 signature with an all-1 array.
        [0x01, 0x01],
      )).rejects.toThrow(/external inputs.*0x83/);
      expect(signHardwarePsbt).not.toHaveBeenCalled();
    });
  });
  describe('Message Signing', () => {
    it('derives and signs for the paired SegWit address without changing the active Legacy address', async () => {
      const wallet = createTestWallet({
        addressFormat: AddressFormat.P2PKH,
        addresses: [{
          name: 'Address 1',
          address: '1active',
          path: "m/44'/0'/0'/0/0",
          pubKey: '02aa',
        }],
      });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      vi.spyOn(walletManager, 'getPairedAddresses').mockResolvedValue({
        legacy: {
          name: 'Legacy',
          address: '1active',
          path: "m/44'/0'/0'/0/0",
          pubKey: '02aa',
          format: AddressFormat.P2PKH,
          type: 'p2pkh',
        },
        segwit: {
          name: 'SegWit',
          address: 'bc1qpaired',
          path: "m/84'/0'/0'/0/0",
          pubKey: '02aa',
          format: AddressFormat.P2WPKH,
          type: 'p2wpkh',
        },
      });
      const privateKeySpy = vi.spyOn(walletManager, 'getPrivateKey').mockResolvedValue({
        hex: '11'.repeat(32),
        wif: 'test-wif',
        compressed: true,
      });
      vi.mocked(signMessage).mockResolvedValue({ signature: 'signed', address: 'bc1qpaired' });

      await expect(walletManager.signMessage('hello', 'bc1qpaired')).resolves.toEqual({
        signature: 'signed',
        address: 'bc1qpaired',
      });

      expect(privateKeySpy).toHaveBeenCalledWith(wallet.id, "m/84'/0'/0'/0/0");
      expect(signMessage).toHaveBeenCalledWith(
        'hello',
        '11'.repeat(32),
        AddressFormat.P2WPKH,
        true,
      );
    });

    // The manual sign-message page used to sign in the popup with the wallet's format and the key's
    // own compression flag; signing in the background must produce the same signature for each.
    it.each([
      { type: 'mnemonic' as const, format: AddressFormat.P2WPKH, compressed: true, paired: true },
      { type: 'mnemonic' as const, format: AddressFormat.P2PKH, compressed: true, paired: true },
      { type: 'mnemonic' as const, format: AddressFormat.P2TR, compressed: true, paired: false },
      { type: 'privateKey' as const, format: AddressFormat.P2PKH, compressed: false, paired: false },
      { type: 'privateKey' as const, format: AddressFormat.P2SH_P2WPKH, compressed: true, paired: false },
    ])('signs a $type $format address with its wallet format and key compression', async ({ type, format, compressed, paired }) => {
      const own = { name: 'Address 1', address: 'own-address', path: "m/0'/0/0", pubKey: '02aa' };
      const wallet = createTestWallet({ type, addressFormat: format, addresses: [own] });
      walletManager['wallets'] = [wallet];
      walletManager['activeWalletId'] = wallet.id;
      const pairedSpy = vi.spyOn(walletManager, 'getPairedAddresses').mockResolvedValue({
        legacy: { ...own, address: format === AddressFormat.P2PKH ? 'own-address' : '1other', format: AddressFormat.P2PKH, type: 'p2pkh' },
        segwit: { ...own, address: format === AddressFormat.P2WPKH ? 'own-address' : 'bc1qother', format: AddressFormat.P2WPKH, type: 'p2wpkh' },
      });
      const privateKeySpy = vi.spyOn(walletManager, 'getPrivateKey').mockResolvedValue({ hex: '22'.repeat(32), wif: 'wif', compressed });
      vi.mocked(signMessage).mockResolvedValue({ signature: 'sig', address: 'own-address' });

      await walletManager.signMessage('hello', 'own-address', { walletId: wallet.id, address: 'own-address' });

      expect(pairedSpy).toHaveBeenCalledTimes(paired ? 1 : 0);
      expect(privateKeySpy).toHaveBeenCalledWith(wallet.id, own.path);
      expect(signMessage).toHaveBeenCalledWith('hello', '22'.repeat(32), format, compressed);
    });
  });
  describe('Keychain Status', () => {
    it('should return true when keychain is unlocked', async () => {
      const keychain = createTestKeychain([]);
      walletManager['keychain'] = keychain;
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue({} as CryptoKey);

      const result = await walletManager.isKeychainUnlocked();

      expect(result).toBe(true);
    });

    it('should return false when keychain is locked', async () => {
      mocks.sessionManager.getKeychainMasterKey.mockResolvedValue(null);

      const result = await walletManager.isKeychainUnlocked();

      expect(result).toBe(false);
    });
  });
});
