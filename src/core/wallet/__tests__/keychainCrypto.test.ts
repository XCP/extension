import { describe, expect, it } from 'vitest';
import { bufferToBase64, generateRandomBytes } from '@/core/encryption/buffer';
import { deriveKey, deriveKeyArgon2id, encryptJsonWithKey } from '@/core/encryption/encryption';
import { DEFAULT_SETTINGS } from '@/core/settings';
import type { Keychain } from '@/types/wallet';
import { decryptKeychain, encryptKeychainRecord, KEYCHAIN_VERSION, parseKeychain } from '../keychainCrypto';

const ITERATIONS = 500000; // deriveKey enforces a 500k minimum (see encryption.ts)

const sampleKeychain = (): Keychain => ({
  version: KEYCHAIN_VERSION,
  wallets: [],
  settings: { ...DEFAULT_SETTINGS },
});

describe('keychainCrypto', () => {
  it('round-trips a keychain through encrypt/decrypt with the same key', async () => {
    const salt = generateRandomBytes(16);
    const key = await deriveKey('correct-horse-battery', salt, ITERATIONS);
    const keychain = sampleKeychain();

    const record = await encryptKeychainRecord(keychain, key, bufferToBase64(salt), ITERATIONS);

    expect(record.version).toBe(KEYCHAIN_VERSION);
    expect(record.kdf).toEqual({ iterations: ITERATIONS });
    expect(record.salt).toBe(bufferToBase64(salt));
    expect(typeof record.encryptedKeychain).toBe('string');

    const decrypted = await decryptKeychain(record, key);
    expect(decrypted).toEqual(keychain);
  });

  it('round-trips independently saved fiat currency', async () => {
    const salt = generateRandomBytes(16);
    const key = await deriveKey('display-preferences-test', salt, ITERATIONS);
    const keychain = sampleKeychain();
    keychain.settings = { ...keychain.settings, fiat: 'usd' };
    const record = await encryptKeychainRecord(keychain, key, bufferToBase64(salt), ITERATIONS);
    expect((await decryptKeychain(record, key)).settings).toMatchObject({ fiat: 'usd' });
  });

  it('fails to decrypt with the wrong key', async () => {
    const salt = generateRandomBytes(16);
    const key = await deriveKey('right-password', salt, ITERATIONS);
    const wrongKey = await deriveKey('wrong-password', salt, ITERATIONS);

    const record = await encryptKeychainRecord(sampleKeychain(), key, bufferToBase64(salt), ITERATIONS);

    await expect(decryptKeychain(record, wrongKey)).rejects.toThrow();
  });

  it('rejects authenticated JSON with an invalid keychain shape', async () => {
    const salt = generateRandomBytes(16);
    const key = await deriveKey('correct-horse-battery', salt, ITERATIONS);
    const encryptedKeychain = await encryptJsonWithKey(null, key);
    await expect(decryptKeychain({
      version: 1, salt: bufferToBase64(salt), kdf: { iterations: ITERATIONS }, encryptedKeychain,
    }, key)).rejects.toThrow('Invalid keychain data');
  });

  it('backfills settings missing from an older v1 keychain', () => {
    const parsed = parseKeychain({ version: 1, wallets: [], settings: { autoLockTimer: '15m' } });
    expect(parsed.settings.autoLockTimer).toBe('15m');
    expect(parsed.settings.strictTransactionVerification).toBe(true);
    expect(parsed.settings.providerCapabilities).toEqual({});
    expect(parsed.settings).not.toHaveProperty('language');
    expect(parsed.settings).not.toHaveProperty('numberLocale');
    expect(parsed.settings.fiat).toBe('usd');
  });

  it.each([true, false, 'true'])('loads a keychain that still carries the retired trezorEmulatorMode (%j), without it', mode => {
    const parsed = parseKeychain({ version: 1, wallets: [], settings: { autoLockTimer: '15m', trezorEmulatorMode: mode } });
    expect(parsed.settings.autoLockTimer).toBe('15m');
    expect(parsed.settings).not.toHaveProperty('trezorEmulatorMode');
  });

  it('decrypts a stored keychain whose settings carry trezorEmulatorMode', async () => {
    const salt = generateRandomBytes(16);
    const key = await deriveKey('emulator-era-keychain', salt, ITERATIONS);
    const encryptedKeychain = await encryptJsonWithKey(
      { version: 1, wallets: [], settings: { ...DEFAULT_SETTINGS, trezorEmulatorMode: true } }, key);
    const keychain = await decryptKeychain({
      version: 1, salt: bufferToBase64(salt), kdf: { iterations: ITERATIONS }, encryptedKeychain,
    }, key);
    expect(keychain.settings).toEqual(DEFAULT_SETTINGS);
  });

  it.each([
    null,
    { version: 1, wallets: {}, settings: {} },
    { version: 1, wallets: [], settings: { autoLockTimer: 'forever' } },
    { version: 1, wallets: [], settings: { strictTransactionVerification: 'false' } },
    { version: 1, wallets: [], settings: { zeldHuntSeconds: 61 } },
    { version: 1, wallets: [], settings: { zeldHuntSeconds: -1 } },
    { version: 1, wallets: [], settings: { zeldHuntSeconds: 1.5 } },
    { version: 1, wallets: [], settings: { zeldHuntSeconds: '5' } },
    { version: 1, wallets: [], settings: { providerCapabilities: { 'https://example.com': { pairedAddresses: 1 } } } },
  ])('rejects malformed keychain data without including decrypted values: %j', value => {
    expect(() => parseKeychain(value)).toThrow('Invalid keychain data');
  });

  it('round-trips an Argon2id keychain and rejects tampered KDF/salt header metadata via AAD', async () => {
    const salt = generateRandomBytes(16);
    const kdf = { algorithm: 'argon2id' as const, m: 19_456, t: 1, p: 1 };
    const key = await deriveKeyArgon2id('correct-horse-battery', salt, kdf);
    const keychain = sampleKeychain();

    const record = await encryptKeychainRecord(keychain, key, bufferToBase64(salt), kdf);
    expect(record.kdf).toEqual(kdf);
    expect(await decryptKeychain(record, key)).toEqual(keychain);

    // Tampering with outer KDF params or salt must fail GCM authentication.
    await expect(
      decryptKeychain({ ...record, kdf: { ...kdf, m: 32_768 } }, key)
    ).rejects.toThrow();
    await expect(
      decryptKeychain({ ...record, salt: bufferToBase64(generateRandomBytes(16)) }, key)
    ).rejects.toThrow();
  });

  it('rejects unsupported versions before returning a typed keychain', () => {
    expect(() => parseKeychain({ version: 2, wallets: [], settings: {} })).toThrow('Unsupported keychain version');
  });
});
