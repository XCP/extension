import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import { bufferToBase64 } from '@/core/encryption/buffer';
import { decryptWithKey, deriveKey, deriveKeyForKdf, encryptWithKey } from '@/core/encryption/encryption';
import { DEFAULT_SETTINGS } from '@/core/settings';
import * as keychainCrypto from '@/core/wallet/keychainCrypto';
import { decryptKeychain, encryptKeychainRecord } from '@/core/wallet/keychainCrypto';
import * as sessionManager from '@/platform/auth/sessionManager';
import type { SessionMetadata } from '@/platform/storage/sessionMetadataStorage';
import { saveKeychainRecord } from '@/platform/storage/walletStorage';
import type { KeychainRecord } from '@/types/wallet';
import { WalletManager } from '../walletManager';

const TEST_MNEMONIC_1 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_MNEMONIC_2 = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
const FAST_ARGON2 = { algorithm: 'argon2id' as const, m: 19_456, t: 1, p: 1 };

const storage = vi.hoisted(() => ({
  record: null as KeychainRecord | null,
  cachedKey: null as string | null,
  metadata: undefined as SessionMetadata | undefined,
  failNextVaultSave: false,
  failNextMasterKeyWrite: false,
  failNextMasterKeyClear: false,
  failNextSessionMetadataWrite: false,
}));

vi.mock('@/platform/storage/walletStorage', () => ({
  getKeychainRecord: vi.fn(async () => structuredClone(storage.record)),
  saveKeychainRecord: vi.fn(async (record: KeychainRecord) => {
    if (storage.failNextVaultSave) {
      storage.failNextVaultSave = false;
      throw new Error('Injected vault write crash');
    }
    storage.record = structuredClone(record);
  }),
  assertNoKeychainRecord: vi.fn(async () => {
    if (storage.record) throw new Error('A keychain already exists');
  }),
  deleteKeychain: vi.fn(async () => {
    storage.record = null;
  }),
}));

vi.mock('@/platform/storage/keyStorage', () => ({
  getCachedKeychainMasterKey: vi.fn(async () => storage.cachedKey),
  setCachedKeychainMasterKey: vi.fn(async (key: string) => {
    if (storage.failNextMasterKeyWrite) {
      storage.failNextMasterKeyWrite = false;
      throw new Error('Injected master key write crash');
    }
    storage.cachedKey = key;
  }),
  clearCachedKeychainMasterKey: vi.fn(async () => {
    if (storage.failNextMasterKeyClear) {
      storage.failNextMasterKeyClear = false;
      throw new Error('Injected master key clear crash');
    }
    storage.cachedKey = null;
  }),
}));

vi.mock('@/platform/auth/unlockRateLimiter', () => ({
  assertUnlockAllowed: vi.fn(async () => {}),
  clearUnlockAttempts: vi.fn(async () => {}),
  recordFailedUnlockAttempt: vi.fn(async () => {}),
}));

/** Independently decrypt the persisted vault and verify the given wallet secret survived intact. */
async function decryptPersistedMnemonic(password: string, walletId: string): Promise<string> {
  if (!storage.record) throw new Error('Vault missing from storage');
  const saltBytes = Uint8Array.from(atob(storage.record.salt), (c) => c.charCodeAt(0));
  const key = await deriveKeyForKdf(password, saltBytes, storage.record.kdf);
  const keychain = await decryptKeychain(storage.record, key);
  const wallet = keychain.wallets.find((w) => w.id === walletId);
  if (!wallet) throw new Error(`Wallet ${walletId} missing from persisted keychain`);
  return decryptWithKey(wallet.encryptedSecret, key);
}

describe('vault crash-consistency under storage fault injection', () => {
  const password = 'crash-test-password-1';
  const newPassword = 'crash-test-password-2';
  const walletId = 'a'.repeat(64);
  let manager: WalletManager;

  beforeEach(async () => {
    storage.record = null;
    storage.cachedKey = null;
    storage.metadata = undefined;
    storage.failNextVaultSave = false;
    storage.failNextMasterKeyWrite = false;
    storage.failNextMasterKeyClear = false;
    storage.failNextSessionMetadataWrite = false;

    globalThis.chrome = {
      ...globalThis.chrome,
      alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true) },
      storage: {
        session: {
          get: vi.fn(async () => ({ sessionMetadata: storage.metadata ? { ...storage.metadata } : undefined })),
          set: vi.fn(async (data: { sessionMetadata: SessionMetadata }) => {
            if (storage.failNextSessionMetadataWrite) {
              storage.failNextSessionMetadataWrite = false;
              throw new Error('Injected session metadata write crash');
            }
            storage.metadata = { ...data.sessionMetadata };
          }),
          remove: vi.fn(async () => {
            storage.metadata = undefined;
          }),
        },
      },
    } as unknown as typeof chrome;

    await sessionManager.clearAllUnlockedSecrets();
    const salt = new Uint8Array(16).fill(9);
    const key = await deriveKeyForKdf(password, salt, FAST_ARGON2);
    const encryptedSecret = await encryptWithKey(TEST_MNEMONIC_1, key);
    storage.record = await encryptKeychainRecord(
      {
        version: 1,
        wallets: [{
          id: walletId,
          name: 'Wallet 1',
          type: 'mnemonic',
          addressFormat: AddressFormat.P2WPKH,
          addressCount: 1,
          previewAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          encryptedSecret,
        }],
        settings: { ...DEFAULT_SETTINGS, lastActiveWalletId: walletId },
      },
      key,
      bufferToBase64(salt),
      FAST_ARGON2,
    );
    manager = new WalletManager();
    await manager.unlockKeychain(password);
  });

  it('preserves the original vault and wallet secret if updatePassword crashes on vault save', async () => {
    storage.failNextVaultSave = true;
    await expect(manager.updatePassword(password, newPassword)).rejects.toThrow(/Injected vault write crash/);

    // Original password must still decrypt the persisted vault and recover the exact mnemonic.
    await expect(decryptPersistedMnemonic(password, walletId)).resolves.toBe(TEST_MNEMONIC_1);

    // A fresh worker instance must unlock cleanly with the original password.
    await sessionManager.clearAllUnlockedSecrets();
    const restarted = new WalletManager();
    await restarted.unlockKeychain(password);
    expect(await restarted.revealSecret({ walletId, password, kind: 'mnemonic' })).toBe(TEST_MNEMONIC_1);
  });

  it('refuses to overwrite the vault when updatePassword fails in-memory round-trip verification', async () => {
    const originalRecord = structuredClone(storage.record)!;
    vi.mocked(saveKeychainRecord).mockClear();

    const realDecryptKeychain = keychainCrypto.decryptKeychain;
    let verifiedNewRecord = false;
    const decryptSpy = vi.spyOn(keychainCrypto, 'decryptKeychain').mockImplementation(async (record, key) => {
      if (record.salt !== originalRecord.salt) {
        verifiedNewRecord = true;
        throw new Error('Injected round-trip verification failure');
      }
      return realDecryptKeychain(record, key);
    });
    try {
      await expect(manager.updatePassword(password, newPassword)).rejects.toThrow(/round-trip verification failure/i);
      expect(verifiedNewRecord).toBe(true);
      expect(saveKeychainRecord).not.toHaveBeenCalled();
      expect(storage.record).toEqual(originalRecord);
      await expect(decryptPersistedMnemonic(password, walletId)).resolves.toBe(TEST_MNEMONIC_1);
    } finally {
      decryptSpy.mockRestore();
    }
  });

  it('stays locked and preserves the newly rotated vault even if clearing the old master key crashes after updatePassword', async () => {
    storage.failNextMasterKeyClear = true;
    await expect(manager.updatePassword(password, newPassword)).rejects.toThrow(/Injected master key clear crash/);

    // Session metadata was cleared first, so the stale cached master key is rejected immediately.
    expect(storage.metadata).toBeUndefined();
    expect(await sessionManager.getKeychainMasterKey()).toBeNull();

    // Persisted vault was atomically written under the new password and remains intact.
    await expect(decryptPersistedMnemonic(newPassword, walletId)).resolves.toBe(TEST_MNEMONIC_1);

    await sessionManager.clearAllUnlockedSecrets();
    const restarted = new WalletManager();
    await restarted.unlockKeychain(newPassword);
    expect(await restarted.revealSecret({ walletId, password: newPassword, kind: 'mnemonic' })).toBe(TEST_MNEMONIC_1);
  });

  it('preserves the legacy PBKDF2 vault and still unlocks cleanly if Argon2id migration crashes on vault save', async () => {
    await manager.lockKeychain();
    const legacySalt = new Uint8Array(16).fill(5);
    const legacyKdf = { iterations: 600_000 };
    const legacyKey = await deriveKey(password, legacySalt, legacyKdf.iterations);
    const legacyEncryptedSecret = await encryptWithKey(TEST_MNEMONIC_1, legacyKey);
    storage.record = await encryptKeychainRecord(
      {
        version: 1,
        wallets: [{
          id: walletId,
          name: 'Wallet 1',
          type: 'mnemonic',
          addressFormat: AddressFormat.P2WPKH,
          addressCount: 1,
          previewAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          encryptedSecret: legacyEncryptedSecret,
        }],
        settings: { ...DEFAULT_SETTINGS, lastActiveWalletId: walletId },
      },
      legacyKey,
      bufferToBase64(legacySalt),
      legacyKdf,
    );
    const legacyBefore = structuredClone(storage.record);

    storage.failNextVaultSave = true;
    const migrated = new WalletManager();
    await migrated.unlockKeychain(password);

    // Unlock succeeded fail-open, and the legacy PBKDF2 vault on disk was never corrupted.
    expect(await migrated.isKeychainUnlocked()).toBe(true);
    expect(storage.record).toEqual(legacyBefore);
    expect(await migrated.revealSecret({ walletId, password, kind: 'mnemonic' })).toBe(TEST_MNEMONIC_1);
  });

  it('preserves the existing wallet if adding a second wallet crashes during vault save', async () => {
    storage.failNextVaultSave = true;
    await expect(
      manager.createMnemonicWallet(TEST_MNEMONIC_2, password, 'Wallet 2', AddressFormat.P2WPKH),
    ).rejects.toThrow(/Injected vault write crash/);

    // Disk still holds Wallet 1 untouched with its original secret.
    await expect(decryptPersistedMnemonic(password, walletId)).resolves.toBe(TEST_MNEMONIC_1);
  });

  it('never leaves an orphaned cached master key when unlock crashes during session initialization', async () => {
    await manager.lockKeychain();
    expect(storage.cachedKey).toBeNull();
    expect(storage.metadata).toBeUndefined();

    // Crash while persisting session metadata during unlock.
    storage.failNextSessionMetadataWrite = true;
    await expect(manager.unlockKeychain(password)).rejects.toThrow();
    // No cached master key may exist without valid session metadata.
    expect(storage.cachedKey).toBeNull();
    expect(await sessionManager.getKeychainMasterKey()).toBeNull();

    // Crash while caching master key after session metadata succeeded.
    storage.failNextMasterKeyWrite = true;
    await expect(manager.unlockKeychain(password)).rejects.toThrow();
    expect(storage.cachedKey).toBeNull();
    expect(await sessionManager.getKeychainMasterKey()).toBeNull();

    // Vault remains uncorrupted and unlocks cleanly once storage recovers.
    await manager.unlockKeychain(password);
    expect(await manager.isKeychainUnlocked()).toBe(true);
    expect(await manager.revealSecret({ walletId, password, kind: 'mnemonic' })).toBe(TEST_MNEMONIC_1);
  });
});
