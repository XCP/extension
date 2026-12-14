import { beforeEach, describe, expect, it, vi } from 'vitest';
import { base64ToBuffer, bufferToBase64 } from '@/core/encryption/buffer';
import * as encryption from '@/core/encryption/encryption';
import { DEFAULT_ARGON2_KDF, deriveKey, deriveKeyForKdf, encryptWithKey } from '@/core/encryption/encryption';
import { DEFAULT_SETTINGS } from '@/core/settings';
import { decryptKeychain, encryptKeychainRecord } from '@/core/wallet/keychainCrypto';
import * as sessionManager from '@/platform/auth/sessionManager';
import { recordFailedUnlockAttempt } from '@/platform/auth/unlockRateLimiter';
import type { SessionMetadata } from '@/platform/storage/sessionMetadataStorage';
import { saveKeychainRecord } from '@/platform/storage/walletStorage';
import type { KeychainRecord } from '@/types/wallet';
import { WalletManager } from '../walletManager';

interface ReadBarrier {
  entered: Promise<void>;
  enter: () => void;
  released: Promise<void>;
  release: () => void;
}
function barrier(): ReadBarrier {
  let enter = () => {};
  let release = () => {};
  return {
    entered: new Promise<void>(resolve => { enter = resolve; }),
    released: new Promise<void>(resolve => { release = resolve; }),
    enter: () => enter(),
    release: () => release(),
  };
}

const state = vi.hoisted(() => ({
  record: null as KeychainRecord | null,
  cachedKey: null as string | null,
  readBarrier: null as ReadBarrier | null,
}));
vi.mock('@/platform/storage/walletStorage', () => ({
  getKeychainRecord: vi.fn(async () => {
    const pending = state.readBarrier;
    state.readBarrier = null;
    if (pending) { pending.enter(); await pending.released; }
    return structuredClone(state.record);
  }),
  saveKeychainRecord: vi.fn(async (record: KeychainRecord) => { state.record = structuredClone(record); }),
  assertNoKeychainRecord: vi.fn(async () => {
    if (state.record) throw new Error('A keychain already exists');
  }),
  deleteKeychain: vi.fn(async () => { state.record = null; }),
}));
vi.mock('@/platform/storage/keyStorage', () => ({
  getCachedKeychainMasterKey: vi.fn(async () => state.cachedKey),
  setCachedKeychainMasterKey: vi.fn(async (key: string) => { state.cachedKey = key; }),
  clearCachedKeychainMasterKey: vi.fn(async () => { state.cachedKey = null; }),
}));
vi.mock('@/platform/auth/unlockRateLimiter', () => ({
  assertUnlockAllowed: vi.fn(async () => {}),
  clearUnlockAttempts: vi.fn(async () => {}),
  recordFailedUnlockAttempt: vi.fn(async () => {}),
}));

// Real encryption and production wallet/session methods. Only browser storage is replaced; barriers
// control when a storage read completes to exercise service-worker interleavings deterministically.
describe('vault mutation lifecycle', () => {
  const password = 'synthetic-vault-password';
  let manager: WalletManager;
  let metadata: SessionMetadata | undefined;
  let originalKey: CryptoKey;

  beforeEach(async () => {
    state.readBarrier = null;
    metadata = undefined;
    globalThis.chrome = {
      ...globalThis.chrome,
      alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true) },
      storage: { session: {
        get: vi.fn(async () => ({ sessionMetadata: metadata ? { ...metadata } : undefined })),
        set: vi.fn(async (data: { sessionMetadata: SessionMetadata }) => { metadata = { ...data.sessionMetadata }; }),
        remove: vi.fn(async () => { metadata = undefined; }),
      } },
    } as unknown as typeof chrome;
    await sessionManager.clearAllUnlockedSecrets();
    const salt = new Uint8Array(16).fill(7);
    const fastArgon2 = { algorithm: 'argon2id' as const, m: 19_456, t: 1, p: 1 };
    originalKey = await deriveKeyForKdf(password, salt, fastArgon2);
    state.record = await encryptKeychainRecord(
      { version: 1, wallets: [], settings: { ...DEFAULT_SETTINGS } },
      originalKey, bufferToBase64(salt), fastArgon2,
    );
    manager = new WalletManager();
    await manager.unlockKeychain(password);
  });

  it('rejects a pending settings write after lock and preserves the encrypted vault', async () => {
    const originalRecord = structuredClone(state.record);
    const pending = barrier();
    state.readBarrier = pending;
    const mutation = manager.updateSettings({ fiat: 'eur' });
    const rejected = expect(mutation).rejects.toThrow('Wallet session changed');
    await pending.entered;
    await manager.lockKeychain();
    expect(await manager.isKeychainUnlocked()).toBe(false);
    pending.release();
    await rejected;
    expect(state.record).toEqual(originalRecord);
    expect((await decryptKeychain(state.record!, originalKey)).settings.fiat).toBe('usd');
  });

  it('serializes password rotation after prior mutations and preserves their settings', async () => {
    const pending = barrier();
    state.readBarrier = pending;
    const mutation = manager.updateSettings({ fiat: 'eur' });
    await pending.entered;
    const rotation = manager.updatePassword(password, 'synthetic-new-password');
    pending.release();
    await Promise.all([mutation, rotation]);
    const record = state.record!;
    expect(record.kdf).toEqual(DEFAULT_ARGON2_KDF);
    const newKey = await deriveKeyForKdf('synthetic-new-password', base64ToBuffer(record.salt), record.kdf);
    expect((await decryptKeychain(record, newKey)).settings.fiat).toBe('eur');
    await expect(decryptKeychain(record, originalKey)).rejects.toThrow();
    expect(await manager.isKeychainUnlocked()).toBe(false);
  });

  it('applies an auto-lock setting to the persisted session as well as the vault', async () => {
    const unlockedAt = metadata!.unlockedAt;
    await manager.updateSettings({ autoLockTimer: '1m' });
    await manager.setLastActiveTime();
    await sessionManager.rearmSessionExpiry();
    expect(metadata?.timeout).toBe(60_000);
    expect(metadata?.unlockedAt).toBe(unlockedAt);
    expect(chrome.alarms.create).toHaveBeenLastCalledWith('session-expiry', {
      when: metadata!.lastActiveTime + 60_000,
    });
    expect((await decryptKeychain(state.record!, originalKey)).settings.autoLockTimer).toBe('1m');
  });

  it('rejects queued work from the locked session but permits an explicitly new unlock', async () => {
    const originalRecord = structuredClone(state.record);
    const pending = barrier();
    state.readBarrier = pending;
    const first = manager.updateSettings({ fiat: 'eur' });
    const firstRejected = expect(first).rejects.toThrow('Wallet session changed');
    await pending.entered;
    const queued = manager.updateSettings({ priceUnit: 'sats' });
    const queuedRejected = expect(queued).rejects.toThrow('Wallet session changed');
    await manager.lockKeychain();
    pending.release();
    await Promise.all([firstRejected, queuedRejected]);
    expect(state.record).toEqual(originalRecord);
    await manager.unlockKeychain(password);
    expect(await manager.isKeychainUnlocked()).toBe(true);
    expect(manager.getSettings().priceUnit).toBe('btc');
  });

  it('does not republish a session when an in-flight unlock finishes after locking', async () => {
    await manager.lockKeychain();
    const pending = barrier();
    state.readBarrier = pending;
    const unlocking = manager.unlockKeychain(password);
    const rejected = expect(unlocking).rejects.toThrow('Wallet session changed');
    await pending.entered;
    await manager.lockKeychain();
    pending.release();
    await rejected;
    expect(state.cachedKey).toBeNull();
    expect(metadata).toBeUndefined();
    expect(await manager.isKeychainUnlocked()).toBe(false);
  });

  it('preserves simultaneous website grants and their capabilities in one encrypted vault', async () => {
    const firstIdentity = { walletId: 'wallet-first', address: 'address-first' };
    const secondIdentity = { walletId: 'wallet-second', address: 'address-second' };
    const pending = barrier();
    state.readBarrier = pending;
    const first = manager.addConnectedWebsite('https://first.example', firstIdentity);
    await pending.entered;
    const second = manager.addConnectedWebsite('https://second.example', secondIdentity);
    pending.release();
    await Promise.all([first, second]);

    const { settings } = await decryptKeychain(state.record!, originalKey);
    expect(settings.connectedWebsites).toEqual(['https://first.example', 'https://second.example']);
    expect(settings.providerCapabilities).toEqual({
      'https://first.example': { pairedAddresses: true, ...firstIdentity },
      'https://second.example': { pairedAddresses: true, ...secondIdentity },
    });
  });

  it('rejects a capability grant queued behind website revocation', async () => {
    const origin = 'https://first.example';
    const identity = { walletId: 'wallet-first', address: 'address-first' };
    await manager.addConnectedWebsite(origin, identity);
    const pending = barrier();
    state.readBarrier = pending;
    const revocation = manager.removeConnectedWebsite(origin);
    await pending.entered;
    const elevation = manager.setPairedAddressPermission(origin, identity);
    const rejected = expect(elevation).rejects.toThrow('Site disconnected');
    pending.release();
    await Promise.all([revocation, rejected]);

    const { settings } = await decryptKeychain(state.record!, originalKey);
    expect(settings.connectedWebsites).toEqual([]);
    expect(settings.providerCapabilities).toEqual({});
  });

  it('silently migrates a legacy PBKDF2 vault to Argon2id on unlock and preserves wallet secrets', async () => {
    await manager.lockKeychain();
    const legacySalt = new Uint8Array(16).fill(9);
    const legacyKey = await deriveKey(password, legacySalt, 500_000);
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const encryptedSecret = await encryptWithKey(mnemonic, legacyKey);
    const walletId = 'a'.repeat(64);
    state.record = await encryptKeychainRecord(
      {
        version: 1,
        wallets: [{
          id: walletId,
          name: 'Legacy Wallet',
          type: 'mnemonic',
          addressFormat: 'p2wpkh',
          addressCount: 1,
          previewAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          encryptedSecret,
        }],
        settings: { ...DEFAULT_SETTINGS, fiat: 'eur' },
      },
      legacyKey,
      bufferToBase64(legacySalt),
      500_000,
    );

    await manager.unlockKeychain(password);

    expect(state.record!.kdf).toEqual(DEFAULT_ARGON2_KDF);
    expect(state.record!.salt).not.toBe(bufferToBase64(legacySalt));
    expect(manager.getSettings().fiat).toBe('eur');
    expect(await manager.revealSecret({ walletId, password, kind: 'mnemonic' })).toBe(mnemonic);

    // Lock and re-unlock to confirm the migrated Argon2id record works end-to-end.
    await manager.lockKeychain();
    await manager.unlockKeychain(password);
    expect(await manager.isKeychainUnlocked()).toBe(true);
    expect(await manager.revealSecret({ walletId, password, kind: 'mnemonic' })).toBe(mnemonic);
  });

  it('still unlocks a legacy PBKDF2 vault without mutating disk if migration persistence fails', async () => {
    await manager.lockKeychain();
    const legacySalt = new Uint8Array(16).fill(11);
    const legacyKey = await deriveKey(password, legacySalt, 500_000);
    const legacyRecord = await encryptKeychainRecord(
      { version: 1, wallets: [], settings: { ...DEFAULT_SETTINGS, fiat: 'jpy' } },
      legacyKey,
      bufferToBase64(legacySalt),
      500_000,
    );
    state.record = structuredClone(legacyRecord);
    vi.mocked(saveKeychainRecord).mockRejectedValueOnce(new Error('Quota exceeded'));

    await manager.unlockKeychain(password);

    expect(await manager.isKeychainUnlocked()).toBe(true);
    expect(manager.getSettings().fiat).toBe('jpy');
    expect(state.record).toEqual(legacyRecord);
  });

  it('derives the current password only once during updatePassword', async () => {
    const deriveSpy = vi.spyOn(encryption, 'deriveKeyForKdf');
    try {
      await manager.updatePassword(password, 'synthetic-new-password');
      const currentPasswordCalls = deriveSpy.mock.calls.filter(([pwd]) => pwd === password);
      const newPasswordCalls = deriveSpy.mock.calls.filter(([pwd]) => pwd === 'synthetic-new-password');
      expect(currentPasswordCalls).toHaveLength(1);
      expect(newPasswordCalls).toHaveLength(1);
    } finally {
      deriveSpy.mockRestore();
    }
  });

  it('does not record a failed attempt when a session lock interrupts verifyPassword mid-KDF', async () => {
    vi.mocked(recordFailedUnlockAttempt).mockClear();
    const pending = barrier();
    const realDerive = encryption.deriveKeyForKdf;
    const deriveSpy = vi.spyOn(encryption, 'deriveKeyForKdf').mockImplementation(async (pwd, salt, kdf) => {
      pending.enter();
      await pending.released;
      return realDerive(pwd, salt, kdf);
    });
    try {
      const verifying = manager.verifyPassword(password);
      const rejected = expect(verifying).rejects.toThrow('Wallet session changed');
      await pending.entered;
      await manager.lockKeychain();
      pending.release();
      await rejected;

      expect(recordFailedUnlockAttempt).not.toHaveBeenCalled();
    } finally {
      deriveSpy.mockRestore();
    }
  });

  it('does not mask decrypted schema corruption as an invalid password or count it against the rate limiter', async () => {
    await manager.lockKeychain();
    vi.mocked(recordFailedUnlockAttempt).mockClear();

    const salt = new Uint8Array(16).fill(13);
    const fastArgon2 = { algorithm: 'argon2id' as const, m: 19_456, t: 1, p: 1 };
    const key = await deriveKeyForKdf(password, salt, fastArgon2);
    // Encrypt a structurally invalid keychain under the REAL password so AES-GCM auth passes
    // and parseKeychain fails.
    const corruptPayload = {
      version: 1,
      wallets: [],
      settings: { ...DEFAULT_SETTINGS, fiat: 'not-a-fiat' },
    } as unknown as Parameters<typeof encryptKeychainRecord>[0];
    state.record = await encryptKeychainRecord(corruptPayload, key, bufferToBase64(salt), fastArgon2);

    await expect(manager.unlockKeychain(password)).rejects.toThrow('Invalid keychain data');
    await expect(manager.verifyPassword(password)).rejects.toThrow('Invalid keychain data');
    expect(recordFailedUnlockAttempt).not.toHaveBeenCalled();
  });
});
