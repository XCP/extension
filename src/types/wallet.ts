/**
 * Wallet domain types
 *
 * Core types for wallet and address representation.
 * Extracted to avoid circular dependencies and enable
 * type-only imports without pulling in implementation.
 */

import type { AddressFormat } from '@/core/bitcoin/addressFormat';
import type { AppSettings } from '@/core/settings';
import type { CoinLock } from '@/types/coinLocks';

/**
 * Represents a derived address within a wallet.
 */
export interface Address {
  /** Display name for the address */
  name: string;
  /** BIP derivation path */
  path: string;
  /** Bitcoin address string */
  address: string;
  /** Public key in hex format */
  pubKey: string;
}

export interface PairedAddress extends Address {
  format: AddressFormat;
  type: 'p2pkh' | 'p2wpkh';
}

export interface PairedAddresses {
  legacy: PairedAddress;
  segwit: PairedAddress;
}

/**
 * Represents a wallet containing one or more addresses.
 * This is the runtime representation with derived addresses.
 */
export interface Wallet {
  /** Unique identifier (SHA-256 hash of mnemonic + addressFormat) */
  id: string;
  /** User-facing wallet name */
  name: string;
  /** Secret type: mnemonic phrase, single private key, or hardware wallet */
  type: 'mnemonic' | 'privateKey' | 'hardware';
  /** Bitcoin address format for derivation */
  addressFormat: AddressFormat;
  /** Number of derivation indices exposed in every compatible address format */
  addressCount: number;
  /**
   * Extra derivation paths shown alongside the sequential addresses.
   *
   * Addresses are otherwise a pure function of the format and the count, so anything off the
   * wallet's own branch — a Rare Pepe Wallet UTXO address, say — has nowhere to live and vanishes
   * on the next unlock. Validate on read: these strings reach `HDKey.derive`.
   */
  extraPaths?: string[];
  /** Array of derived addresses */
  addresses: Address[];
  /** Flag for development-only test wallets */
  isTestOnly?: boolean;
  /** First address for display when wallet is locked (public, not sensitive) */
  previewAddress?: string;
}

// ============================================================================
// Keychain Types - Encrypted Storage
// ============================================================================

/**
 * Individual wallet record stored in the keychain.
 * The secret remains encrypted even after keychain decryption.
 */
export interface WalletRecord {
  /** Unique identifier */
  id: string;
  /** User-facing wallet name */
  name: string;
  /** Secret type: mnemonic phrase, single private key, or hardware wallet */
  type: 'mnemonic' | 'privateKey' | 'hardware';
  /** Bitcoin address format for derivation */
  addressFormat: AddressFormat;
  /** Number of derivation indices exposed in every compatible address format */
  addressCount: number;
  /**
   * Extra derivation paths shown alongside the sequential addresses.
   *
   * Addresses are otherwise a pure function of the format and the count, so anything off the
   * wallet's own branch — a Rare Pepe Wallet UTXO address, say — has nowhere to live and vanishes
   * on the next unlock. Validate on read: these strings reach `HDKey.derive`.
   */
  extraPaths?: string[];
  /** First address for display (m/.../0/0) */
  previewAddress: string;
  /** Encrypted secret (key-based AES-GCM, still encrypted after keychain decrypt) */
  encryptedSecret: string;
  /** Creation timestamp */
  createdAt?: number;
  /** Flag for development-only test wallets */
  isTestOnly?: boolean;
}

/**
 * Decrypted keychain contents (in memory when unlocked).
 * Individual wallet secrets remain encrypted until selectWallet() is called.
 * Settings are stored inside the keychain for single-key encryption.
 */
export interface Keychain {
  /** Schema version for future migrations */
  version: number;
  /** Array of wallet records */
  wallets: WalletRecord[];
  /** Application settings (encrypted with keychain) */
  settings: AppSettings;
  /**
   * Outputs this wallet's addresses were last known to hold ZELD on, as "address txid:vout amount"
   * entries, for approvals to fall back on while the ZELD indexer is down (see
   * core/zeld/knownOutpoints). Absent until the first is recorded.
   */
  zeldOutpoints?: string[];
  /**
   * Coins no send may spend until the user unlocks them: locked by hand, or committed by an offer
   * this wallet signed (see core/bitcoin/coinLocks). Absent until the first is locked.
   */
  coinLocks?: CoinLock[];
}

/**
 * Keychain record stored in local storage.
 * Contains encrypted keychain blob and KDF parameters.
 */
export type Pbkdf2Kdf = {
  algorithm?: 'pbkdf2-sha256';
  iterations: number;
};

export type Argon2idKdf = {
  algorithm: 'argon2id';
  /** Memory cost in KiB */
  m: number;
  /** Time cost (iterations) */
  t: number;
  /** Parallelism (lanes) */
  p: number;
};

export type KeychainKdf = Pbkdf2Kdf | Argon2idKdf;

export interface KeychainRecord {
  /** Schema version */
  version: number;
  /** Key derivation parameters (stored for KDF agility and safe migration) */
  kdf: KeychainKdf;
  /** Salt for key derivation (base64) */
  salt: string;
  /** Encrypted keychain blob (base64, IV + ciphertext) */
  encryptedKeychain: string;
}

/**
 * A request to show the user one of a wallet's secrets. The password is checked in the
 * background before anything is decrypted.
 */
export interface RevealSecretRequest {
  walletId: string;
  password: string;
  /** The recovery phrase of a mnemonic wallet, or a private key in WIF. */
  kind: 'mnemonic' | 'privateKey';
  /** For a mnemonic wallet's private key: the address's derivation path. */
  path?: string;
}

// ============================================================================
// Transaction Signing Types
// ============================================================================

/**
 * Options for signing a transaction.
 * Used to pass additional data required for hardware wallet signing.
 */
export interface SignTransactionOptions {
  /** Lock snapshot authorized by a background provider review, never website parameters. */
  approvedCoinLocks?: CoinLock[];
  /** Explicit consent from a wallet compose review to vary nonce fields while signing. */
  zeldHuntSeconds?: number;
  /** PSBT hex (required for hardware wallets) */
  psbtHex?: string;
  /** Input values in satoshis from API (avoids UTXO fetch for SegWit) */
  inputValues?: number[];
  /** Input lock scripts (scriptPubKey) from API */
  lockScripts?: string[];
}

export interface SignPsbtOptions {
  /** Lock snapshot authorized by a background provider review. */
  approvedCoinLocks?: CoinLock[];
  /**
   * Unsigned bytes of earlier transactions in the same approved bundle, keyed by txid, that a later
   * item spends before they are broadcast. Only the signing service supplies them, and only for a
   * bundle whose review proved the spend (acceptance-cpfp, fund-and-authorize) or an approved
   * unbroadcast policy-offer parent (`accept_policy_offer`). Prevout checks read such a parent from
   * these bytes (they must still hash to the input's txid) instead of the network.
   */
  packageTransactions?: Record<string, string>;
  /**
   * Input indices proven to be synthetic null-outpoint placeholders (e.g. input 0 of a
   * `create_listing` authorization) that do not exist on chain. Every other input — including
   * external inputs this wallet does not sign — is verified against its real parent transaction.
   */
  placeholderInputIndices?: number[];
}

// ============================================================================
// Hardware Wallet Types
// ============================================================================

/**
 * Metadata stored for hardware wallets (encrypted in keychain).
 * Note: Private keys NEVER leave the hardware device - this only stores
 * the public key and derivation path needed to identify the account.
 */
export interface HardwareWalletSecret {
  /** Hardware wallet vendor */
  deviceType: 'trezor' | 'ledger';
  /** Public key or descriptor for the account */
  publicKey: string;
  /** BIP32 derivation path to first address */
  derivationPath: string;
  /** BIP44 account index */
  accountIndex: number;
  /** Whether passphrase protection is enabled */
  usePassphrase: boolean;
  /** Extended public key (only present when created via discovery) */
  xpub?: string;
}
