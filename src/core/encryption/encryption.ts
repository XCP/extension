import { argon2idAsync } from '@noble/hashes/argon2.js';
import { base64ToBuffer, bufferToBase64, combineBuffers, generateRandomBytes } from '@/core/encryption/buffer';
import type { Argon2idKdf, KeychainKdf, Pbkdf2Kdf } from '@/types/wallet';

// Crypto constants
const IV_BYTES = 12;
export const AES_KEY_BITS = 256;
const GCM_TAG_BYTES = 16;
const GCM_TAG_LENGTH = 128; // bits
const PBKDF2_ITERATIONS = 600_000;

// Minimum size: IV (12) + GCM tag (16) = 28 bytes (empty plaintext is valid)
const MIN_ENCRYPTED_SIZE = IV_BYTES + GCM_TAG_BYTES;

export const MIN_PASSWORD_LENGTH = 8;
const MIN_ITERATIONS = 500_000;
export const MAX_PBKDF2_ITERATIONS = 10_000_000;
const MIN_SALT_BYTES = 16;

// Argon2id bounds: 32 MiB / t=2 / p=1 exceeds OWASP's 19 MiB floor (~1.7x), stays safely within
// Chrome MV3 service-worker memory budgets, and unlocks faster than 600K PBKDF2.
export const MIN_ARGON2_MEMORY_KIB = 19_456;
export const MAX_ARGON2_MEMORY_KIB = 262_144;
export const MIN_ARGON2_TIME = 1;
export const MAX_ARGON2_TIME = 16;
export const MIN_ARGON2_PARALLELISM = 1;
export const MAX_ARGON2_PARALLELISM = 4;
const ARGON2_ASYNC_TICK_MS = 50;

export const DEFAULT_ARGON2_KDF: Argon2idKdf = {
  algorithm: 'argon2id',
  m: 32_768,
  t: 2,
  p: 1,
};

export function isLegacyKdf(kdf: KeychainKdf): kdf is Pbkdf2Kdf {
  return kdf.algorithm !== 'argon2id';
}

export function isValidKdf(value: unknown): value is KeychainKdf {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.algorithm === 'argon2id') {
    return (
      typeof obj.m === 'number' && Number.isInteger(obj.m)
      && obj.m >= MIN_ARGON2_MEMORY_KIB && obj.m <= MAX_ARGON2_MEMORY_KIB
      && typeof obj.t === 'number' && Number.isInteger(obj.t)
      && obj.t >= MIN_ARGON2_TIME && obj.t <= MAX_ARGON2_TIME
      && typeof obj.p === 'number' && Number.isInteger(obj.p)
      && obj.p >= MIN_ARGON2_PARALLELISM && obj.p <= MAX_ARGON2_PARALLELISM
    );
  }
  if (obj.algorithm !== undefined && obj.algorithm !== 'pbkdf2-sha256') return false;
  return (
    typeof obj.iterations === 'number'
    && Number.isInteger(obj.iterations)
    && obj.iterations >= MIN_ITERATIONS
    && obj.iterations <= MAX_PBKDF2_ITERATIONS
  );
}

export function validateArgon2KeyDerivation(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  params: Pick<Argon2idKdf, 'm' | 't' | 'p'>
): void {
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (!salt || salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  if (!Number.isInteger(params.m) || params.m < MIN_ARGON2_MEMORY_KIB || params.m > MAX_ARGON2_MEMORY_KIB) {
    throw new Error(`Argon2id memory must be between ${MIN_ARGON2_MEMORY_KIB} and ${MAX_ARGON2_MEMORY_KIB} KiB`);
  }
  if (!Number.isInteger(params.t) || params.t < MIN_ARGON2_TIME || params.t > MAX_ARGON2_TIME) {
    throw new Error(`Argon2id time cost must be between ${MIN_ARGON2_TIME} and ${MAX_ARGON2_TIME}`);
  }
  if (!Number.isInteger(params.p) || params.p < MIN_ARGON2_PARALLELISM || params.p > MAX_ARGON2_PARALLELISM) {
    throw new Error(`Argon2id parallelism must be between ${MIN_ARGON2_PARALLELISM} and ${MAX_ARGON2_PARALLELISM}`);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function validateKeyDerivation(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): void {
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (!salt || salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be at least ${MIN_ITERATIONS}`);
  }
  if (iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must not exceed ${MAX_PBKDF2_ITERATIONS}`);
  }
}

/**
 * Matches the unlock/password verification throttle message thrown by `assertUnlockAllowed`,
 * so UI forms preserve the lockout countdown instead of masking it as a generic failure.
 */
export function isPasswordRateLimitError(error: unknown): error is Error {
  return error instanceof Error && /too many (?:password|failed) attempts/i.test(error.message);
}

/** Extractable so the background can retain the key in session storage. */
export async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  validateKeyDerivation(password, salt, iterations);

  const passwordBytes = encoder.encode(password);
  try {
    const passwordKey = await crypto.subtle.importKey(
      'raw',
      passwordBytes as BufferSource,
      'PBKDF2',
      false,
      ['deriveKey']
    );

    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      passwordKey,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      true, // extractable - needed for session storage
      ['encrypt', 'decrypt']
    );
  } finally {
    passwordBytes.fill(0);
  }
}

/**
 * Derives an extractable AES-256-GCM master key using memory-hard Argon2id.
 * Yields periodically (`asyncTick`) so the MV3 service-worker event loop stays responsive,
 * and zeroes both password bytes and raw derived key bytes immediately after WebCrypto import.
 */
export async function deriveKeyArgon2id(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  params: Pick<Argon2idKdf, 'm' | 't' | 'p'> = DEFAULT_ARGON2_KDF
): Promise<CryptoKey> {
  validateArgon2KeyDerivation(password, salt, params);

  const passwordBytes = encoder.encode(password);
  let rawKey: Uint8Array<ArrayBuffer> | null = null;
  try {
    rawKey = await argon2idAsync(passwordBytes, salt, {
      m: params.m,
      t: params.t,
      p: params.p,
      dkLen: AES_KEY_BITS / 8,
      asyncTick: ARGON2_ASYNC_TICK_MS,
    });
    return await crypto.subtle.importKey(
      'raw',
      rawKey,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      true, // extractable - needed for session storage
      ['encrypt', 'decrypt']
    );
  } finally {
    passwordBytes.fill(0);
    rawKey?.fill(0);
  }
}

/** Dispatches key derivation according to the stored KDF descriptor (PBKDF2 v1 or Argon2id). */
export async function deriveKeyForKdf(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  kdf: KeychainKdf
): Promise<CryptoKey> {
  if (kdf.algorithm === 'argon2id') {
    return deriveKeyArgon2id(password, salt, kdf);
  }
  return deriveKey(password, salt, kdf.iterations);
}

/**
 * Exports a CryptoKey to base64 string for session storage.
 *
 * @param key - The CryptoKey to export
 * @returns Base64-encoded raw key bytes
 */
export async function exportKey(key: CryptoKey): Promise<string> {
  const exported = await crypto.subtle.exportKey('raw', key);
  const bytes = new Uint8Array(exported);
  try {
    return bufferToBase64(bytes);
  } finally {
    bytes.fill(0);
  }
}

/**
 * Imports a CryptoKey from base64 string (from session storage).
 *
 * @param keyBase64 - Base64-encoded raw key bytes
 * @returns CryptoKey for AES-GCM encryption/decryption
 */
export async function importKey(keyBase64: string): Promise<CryptoKey> {
  const keyBytes = base64ToBuffer(keyBase64);
  try {
    return await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      false, // not extractable after import (security)
      ['encrypt', 'decrypt']
    );
  } finally {
    keyBytes.fill(0);
  }
}

/**
 * Encrypts a string using AES-GCM with the provided key.
 * Output format: base64(IV + ciphertext)
 *
 * @param data - The plaintext string to encrypt
 * @param key - The AES-GCM CryptoKey
 * @param additionalData - Optional AAD bound into the GCM authentication tag
 * @returns Base64-encoded IV + ciphertext
 */
export async function encryptWithKey(
  data: string,
  key: CryptoKey,
  additionalData?: Uint8Array<ArrayBuffer>
): Promise<string> {
  const iv = generateRandomBytes(IV_BYTES);
  const plaintext = encoder.encode(data);

  try {
    const algorithm: AesGcmParams = additionalData
      ? { name: 'AES-GCM', iv, tagLength: GCM_TAG_LENGTH, additionalData }
      : { name: 'AES-GCM', iv, tagLength: GCM_TAG_LENGTH };
    const ciphertext = await crypto.subtle.encrypt(
      algorithm,
      key,
      plaintext as BufferSource
    );

    // Combine IV + ciphertext
    const combined = combineBuffers(iv, new Uint8Array(ciphertext));
    return bufferToBase64(combined);
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Decrypts a string using AES-GCM with the provided key.
 * Input format: base64(IV + ciphertext)
 *
 * Uses timing attack mitigations for consistency with wallet encryption.
 *
 * @param encrypted - Base64-encoded IV + ciphertext
 * @param key - The AES-GCM CryptoKey
 * @param additionalData - Optional AAD that must match what was authenticated during encryption
 * @returns Decrypted plaintext string
 * @throws Error if decryption fails
 */
export async function decryptWithKey(
  encrypted: string,
  key: CryptoKey,
  additionalData?: Uint8Array<ArrayBuffer>
): Promise<string> {
  let combined: Uint8Array;
  try {
    combined = base64ToBuffer(encrypted);
  } catch {
    throw new Error('Failed to decrypt: invalid format');
  }

  // Validate minimum size before processing
  if (combined.byteLength < MIN_ENCRYPTED_SIZE) {
    throw new Error('Failed to decrypt: invalid format');
  }

  const iv = combined.slice(0, IV_BYTES);
  const ciphertext = combined.slice(IV_BYTES);

  // Always attempt decryption and capture result
  let decryptedBuffer: ArrayBuffer | null = null;
  let decryptionError: Error | null = null;

  try {
    const algorithm: AesGcmParams = additionalData
      ? { name: 'AES-GCM', iv: iv as BufferSource, tagLength: GCM_TAG_LENGTH, additionalData }
      : { name: 'AES-GCM', iv: iv as BufferSource, tagLength: GCM_TAG_LENGTH };
    decryptedBuffer = await crypto.subtle.decrypt(
      algorithm,
      key,
      ciphertext
    );
  } catch (err) {
    decryptionError = err instanceof Error ? err : new Error(String(err));
  }

  // Timing attack mitigation: Add random delay to mask timing differences.
  // Note: This is a basic mitigation suitable for a browser extension where:
  // - The attacker cannot make high-volume automated requests (UI-gated)
  // - AES-GCM provides authenticated encryption with integrity verification
  // - The primary threat is local/disk attackers, not network timing analysis
  // For higher-security applications, constant-time comparison would be preferred.
  const randomDelay = crypto.getRandomValues(new Uint8Array(1))[0]! / 255 * 10; // 0-10ms
  await new Promise(resolve => setTimeout(resolve, randomDelay));

  if (decryptionError || !decryptedBuffer) {
    throw new Error('Failed to decrypt: invalid password or corrupted data');
  }

  try {
    return decoder.decode(decryptedBuffer);
  } finally {
    new Uint8Array(decryptedBuffer).fill(0);
  }
}

/**
 * Encrypts a JSON-serializable object using AES-GCM.
 *
 * @param obj - The object to encrypt
 * @param key - The AES-GCM CryptoKey
 * @param additionalData - Optional AAD bound into the GCM authentication tag
 * @returns Base64-encoded encrypted data
 */
export async function encryptJsonWithKey<T>(
  obj: T,
  key: CryptoKey,
  additionalData?: Uint8Array<ArrayBuffer>
): Promise<string> {
  const json = JSON.stringify(obj);
  return encryptWithKey(json, key, additionalData);
}

/**
 * Decrypts and parses a JSON object using AES-GCM.
 *
 * @param encrypted - Base64-encoded encrypted data
 * @param key - The AES-GCM CryptoKey
 * @returns The decrypted and parsed object
 * @throws Error if decryption or JSON parsing fails
 */
export async function decryptJsonWithKey<T>(
  encrypted: string,
  key: CryptoKey,
  additionalData?: Uint8Array<ArrayBuffer>
): Promise<T> {
  const json = await decryptWithKey(encrypted, key, additionalData);

  // Parse JSON with error handling to avoid leaking decrypted content in error messages
  try {
    return JSON.parse(json);
  } catch {
    throw new Error('Failed to decrypt: invalid data format');
  }
}

/**
 * Default PBKDF2 iterations for key derivation.
 * Exported for use by callers who need to store KDF params.
 */
export const DEFAULT_PBKDF2_ITERATIONS = PBKDF2_ITERATIONS;
