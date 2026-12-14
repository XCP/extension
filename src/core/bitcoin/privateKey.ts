import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { encodeAddress, getSeedFromMnemonic } from '@/core/bitcoin/address';
import type { AddressFormat } from '@/core/bitcoin/addressFormat';
import { generateRandomBytes } from '@/core/encryption/buffer';

// Create a base58check encoder instance for WIF usage.
const base58check = createBase58check(sha256);

/**
 * Generates a new BIP39 mnemonic phrase using the English wordlist.
 *
 * Draws entropy directly from the browser CSPRNG, guards against degenerate
 * (all-zero or constant) output, and zeroes the temporary entropy buffer.
 *
 * @param strength - Entropy bits: 128 (12 words, default) or 256 (24 words)
 * @returns A mnemonic phrase string.
 */
export function generateNewMnemonic(strength: 128 | 256 = 128): string {
  const entropy = generateRandomBytes(strength / 8);
  try {
    if (new Set(entropy).size < 4) {
      throw new Error('Cryptographic RNG produced degenerate entropy');
    }
    return entropyToMnemonic(entropy, wordlist);
  } finally {
    entropy.fill(0);
  }
}

/**
 * Encodes a private key to WIF (Wallet Import Format).
 *
 * @param privateKeyHex - The private key in hexadecimal.
 * @param compressed - Whether the key should be marked as compressed (default true).
 * @returns The WIF encoded private key string.
 */
export function encodeWIF(privateKeyHex: string, compressed = true): string {
  const privBytes = hexToBytes(privateKeyHex);
  let payload: Uint8Array | null = null;
  try {
    if (privBytes.length !== 32) {
      throw new Error('Private key must be 32 bytes');
    }

    // Build the WIF payload: version byte (0x80) + private key + optional compression flag (0x01)
    payload = compressed
      ? new Uint8Array([0x80, ...privBytes, 0x01])
      : new Uint8Array([0x80, ...privBytes]);

    return base58check.encode(payload);
  } finally {
    privBytes.fill(0);
    payload?.fill(0);
  }
}

/**
 * Decodes a WIF (Wallet Import Format) private key.
 *
 * @param wif - The WIF string.
 * @returns An object containing the private key in hexadecimal and a flag indicating if it is compressed.
 * @throws Error if the WIF version byte is invalid.
 */
export function decodeWIF(wif: string): { privateKey: string; compressed: boolean } {
  const decoded = base58check.decode(wif);
  let privBytes: Uint8Array | null = null;
  try {
    if (decoded[0] !== 0x80) {
      throw new Error('Invalid WIF version byte');
    }
    const compressed = decoded.length === 34;
    privBytes = decoded.slice(1, 33);
    return {
      privateKey: bytesToHex(privBytes),
      compressed,
    };
  } finally {
    decoded.fill(0);
    privBytes?.fill(0);
  }
}

/**
 * Checks if a string is in valid WIF format.
 *
 * @param key - The key string to check.
 * @returns True if valid, false otherwise.
 */
export function isWIF(key: string): boolean {
  let decoded: Uint8Array | null = null;
  try {
    decoded = base58check.decode(key);
    return decoded[0] === 0x80 && (decoded.length === 33 || decoded.length === 34);
  } catch {
    return false;
  } finally {
    decoded?.fill(0);
  }
}

/**
 * Returns the public key (in hexadecimal) from a given private key (hex string).
 *
 * @param privateKeyHex - The private key as a hexadecimal string.
 * @param compressed - Whether the returned public key should be compressed (default true).
 * @returns The public key as a hexadecimal string.
 * @throws Error if the private key is invalid.
 */
export function getPublicKeyFromPrivateKey(privateKeyHex: string, compressed = true): string {
  let privBytes: Uint8Array | null = null;
  try {
    privBytes = hexToBytes(privateKeyHex);
    const pubKey = secp256k1.getPublicKey(privBytes, compressed);
    return bytesToHex(pubKey);
  } catch {
    throw new Error('Invalid private key');
  } finally {
    privBytes?.fill(0);
  }
}

/**
 * Generates a Bitcoin address from a raw private key.
 *
 * @param privateKeyHex - The private key in hexadecimal.
 * @param addressFormat - The Bitcoin address format.
 * @param compressed - Whether to use the compressed public key (default true).
 * @returns The Bitcoin address as a string.
 */
export function getAddressFromPrivateKey(
  privateKeyHex: string,
  addressFormat: AddressFormat,
  compressed = true
): string {
  const pubHex = getPublicKeyFromPrivateKey(privateKeyHex, compressed);
  const pubBytes = hexToBytes(pubHex);
  return encodeAddress(pubBytes, addressFormat);
}

/**
 * Derives a private key (in hexadecimal) from a mnemonic and a derivation path.
 *
 * @param mnemonic - The mnemonic phrase.
 * @param path - The derivation path (e.g., "m/84'/0'/0'/0/0").
 * @param addressFormat - The address format. For Counterwallet, a custom seed is used.
 * @returns The derived private key as a hexadecimal string.
 * @throws Error if unable to derive the private key.
 */
export function getPrivateKeyFromMnemonic(
  mnemonic: string,
  path: string,
  addressFormat: AddressFormat
): string {
  const seed: Uint8Array = getSeedFromMnemonic(mnemonic, addressFormat);
  let root: HDKey | null = null;
  let child: HDKey | null = null;
  try {
    root = HDKey.fromMasterSeed(seed);
    child = root.derive(path);
    if (!child.privateKey) {
      throw new Error('Unable to derive private key');
    }
    return bytesToHex(child.privateKey);
  } finally {
    seed.fill(0);
    if (child && child !== root) {
      child.wipePrivateData();
    }
    root?.wipePrivateData();
  }
}
