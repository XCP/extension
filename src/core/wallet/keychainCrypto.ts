/**
 * Keychain encrypt/decrypt for an already-derived master key.
 * Argon2id records bind their outer header (version, KDF parameters, salt) via AES-GCM AAD;
 * legacy PBKDF2 v1 records decrypt without AAD for full backward compatibility.
 */

import { AddressFormat } from '@/core/bitcoin/addressFormat';
import { sanitizeCoinLocks } from '@/core/bitcoin/coinLocks';
import { encodeString } from '@/core/encryption/buffer';
import { decryptJsonWithKey, encryptJsonWithKey } from '@/core/encryption/encryption';
import { isRecord } from '@/core/isRecord';
import { type AppSettings, DEFAULT_SETTINGS, MAX_ORDER_EXPIRATION, VALID_AUTO_LOCK_TIMERS } from '@/core/settings';
import { MAX_ADDRESSES_PER_WALLET, MAX_WALLETS } from '@/core/wallet/constants';
import { sanitizeZeldOutpointEntries } from '@/core/zeld/knownOutpoints';
import { isValidZeldHuntSeconds } from '@/core/zeld/protocol';
import type { Keychain, KeychainKdf, KeychainRecord, WalletRecord } from '@/types/wallet';

/** Keychain blob schema version. */
export const KEYCHAIN_VERSION = 1;

/**
 * Thrown when an authenticated keychain payload fails schema or version validation.
 * Distinct from AES-GCM decryption failure (wrong password): callers must not mask
 * this as an invalid password or count it against the unlock rate limiter.
 */
export class InvalidKeychainDataError extends Error {
  constructor(message = 'Invalid keychain data') {
    super(message);
    this.name = 'InvalidKeychainDataError';
  }
}

function invalidKeychain(): never {
  // Never include decrypted values in an error message.
  throw new InvalidKeychainDataError('Invalid keychain data');
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * Settings older keychains may still carry that nothing reads any more. They are dropped on load,
 * whatever their value, so the next save removes them; they never make a keychain unreadable.
 * - trezorEmulatorMode: unused since Trezor Connect 10.
 */
const RETIRED_SETTINGS = ['trezorEmulatorMode'] as const;

function parseSettings(value: unknown): AppSettings {
  if (!isRecord(value)) return invalidKeychain();
  const stored = { ...value };
  for (const key of RETIRED_SETTINGS) delete stored[key];
  // A field absent from an older keychain gets its current default. An explicitly malformed
  // security setting must fail closed rather than acquire JavaScript's truthiness semantics.
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof defaultValue === 'boolean' || typeof defaultValue === 'string') {
      if (typeof settings[key as keyof typeof settings] !== typeof defaultValue) return invalidKeychain();
    }
  }
  if (!VALID_AUTO_LOCK_TIMERS.some(timer => timer === settings.autoLockTimer) ||
      !['usd', 'eur', 'gbp', 'jpy', 'cad', 'aud', 'cny'].includes(settings.fiat) ||
      !['btc', 'sats', 'fiat'].includes(settings.priceUnit) ||
      !Number.isSafeInteger(settings.defaultOrderExpiration) || settings.defaultOrderExpiration < 0 ||
      settings.defaultOrderExpiration > MAX_ORDER_EXPIRATION ||
      !isValidZeldHuntSeconds(settings.zeldHuntSeconds) ||
      !stringArray(settings.connectedWebsites) || !stringArray(settings.pinnedAssets)) return invalidKeychain();
  for (const key of ['lastActiveWalletId', 'lastActiveAddress', 'defaultPoolSlippage'] as const) {
    if (settings[key] !== undefined && typeof settings[key] !== 'string') return invalidKeychain();
  }
  if (settings.version !== undefined && (!Number.isSafeInteger(settings.version) || settings.version < 1)) return invalidKeychain();
  if (settings.providerCapabilities !== undefined) {
    if (!isRecord(settings.providerCapabilities)) return invalidKeychain();
    for (const capability of Object.values(settings.providerCapabilities)) {
      if (!isRecord(capability) ||
          (capability.pairedAddresses !== undefined && typeof capability.pairedAddresses !== 'boolean') ||
          (capability.walletId !== undefined && typeof capability.walletId !== 'string') ||
          (capability.address !== undefined && typeof capability.address !== 'string') ||
          (capability.pairedAddress !== undefined && typeof capability.pairedAddress !== 'string')) return invalidKeychain();
    }
  }
  return structuredClone(settings);
}

function parseWallet(value: unknown): WalletRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0 ||
      typeof value.name !== 'string' || typeof value.previewAddress !== 'string' ||
      typeof value.encryptedSecret !== 'string' || value.encryptedSecret.length === 0 ||
      !['mnemonic', 'privateKey', 'hardware'].some(type => type === value.type) ||
      !Object.values(AddressFormat).some(format => format === value.addressFormat) ||
      typeof value.addressCount !== 'number' || !Number.isSafeInteger(value.addressCount) ||
      value.addressCount < 0 || value.addressCount > MAX_ADDRESSES_PER_WALLET ||
      (value.extraPaths !== undefined && !stringArray(value.extraPaths)) ||
      (value.createdAt !== undefined && (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt))) ||
      (value.isTestOnly !== undefined && typeof value.isTestOnly !== 'boolean')) return invalidKeychain();
  return structuredClone(value) as unknown as WalletRecord;
}

/** Validate the decrypted v1 schema before any wallet/session state is published. */
export function parseKeychain(value: unknown): Keychain {
  if (!isRecord(value)) return invalidKeychain();
  if (value.version !== KEYCHAIN_VERSION) {
    throw new InvalidKeychainDataError(`Unsupported keychain version. Expected: ${KEYCHAIN_VERSION}`);
  }
  if (!Array.isArray(value.wallets) || value.wallets.length > MAX_WALLETS) return invalidKeychain();
  const wallets = value.wallets.map(parseWallet);
  if (new Set(wallets.map(wallet => wallet.id)).size !== wallets.length) return invalidKeychain();
  const keychain: Keychain = { version: KEYCHAIN_VERSION, wallets, settings: parseSettings(value.settings) };
  // Only a fallback for notices: a malformed record is dropped, never a lockout.
  if (value.zeldOutpoints !== undefined) {
    keychain.zeldOutpoints = sanitizeZeldOutpointEntries(value.zeldOutpoints);
  }
  // Also never a lockout: a malformed lock is dropped, and its coin is spendable again.
  if (value.coinLocks !== undefined) {
    keychain.coinLocks = sanitizeCoinLocks(value.coinLocks);
  }
  return keychain;
}

/**
 * Canonical AAD binding the outer KeychainRecord header to the AES-GCM tag.
 * Omitted for legacy PBKDF2 v1 vaults (which were encrypted without AAD).
 */
function keychainRecordAad(
  version: number,
  kdf: KeychainKdf,
  salt: string
): Uint8Array<ArrayBuffer> | undefined {
  if (kdf.algorithm !== 'argon2id') return undefined;
  return encodeString(`xcp-keychain:v${version}:argon2id:${kdf.m}:${kdf.t}:${kdf.p}:${salt}`);
}

/** Encrypt a keychain into a storable record. */
export async function encryptKeychainRecord(
  keychain: Keychain,
  masterKey: CryptoKey,
  salt: string,
  kdf: KeychainKdf | number,
): Promise<KeychainRecord> {
  const normalizedKdf: KeychainKdf = typeof kdf === 'number' ? { iterations: kdf } : { ...kdf };
  const aad = keychainRecordAad(KEYCHAIN_VERSION, normalizedKdf, salt);
  const encryptedKeychain = await encryptJsonWithKey(keychain, masterKey, aad);
  return {
    version: KEYCHAIN_VERSION,
    kdf: normalizedKdf,
    salt,
    encryptedKeychain,
  };
}

/** Decrypt a keychain record. */
export async function decryptKeychain(record: KeychainRecord, masterKey: CryptoKey): Promise<Keychain> {
  const aad = keychainRecordAad(record.version, record.kdf, record.salt);
  const decrypted = await decryptJsonWithKey<unknown>(record.encryptedKeychain, masterKey, aad);
  return parseKeychain(decrypted);
}
