import { afterEach, describe, expect, it, vi } from 'vitest';
import { AmountValidationError } from '@/core/amount-contract/amounts';
import type { ApiError } from '@/core/api/client';
import { HardwareWalletError } from '@/core/hardware/types';
import {
  PROVIDER_TRACKED_METHODS,
  providerMethodPath,
  providerRequestEvent,
  sanitizeProviderMethod,
} from '@/core/providerAnalytics';
import { ProviderReviewError, withProviderReviewCode } from '@/core/providerReviewErrors';
import {
  APPROVAL_WINDOW_FAILED_MESSAGE,
  JSON_RPC_ERROR_CODES,
  PROVIDER_ERROR_CODES,
  ProviderError,
} from '@/core/rpcErrors';
import { ComposeVerificationError } from '@/core/validation/compose-verification-error';
import { TransactionInputError } from '@/core/validation/transaction-input-error';
import {
  analytics,
  classifyProviderErrorCategory,
  classifyTransactionError,
  currentSanitizedPath,
  getBtcBucket,
  sanitizePath,
} from '../fathom';

describe('fathom sanitizePath', () => {
  // ═══════════════════════════════════════════════════════════════════════════
  // KEYCHAIN SECRETS (highest sensitivity)
  // ═══════════════════════════════════════════════════════════════════════════
  describe('keychain secrets paths', () => {
    it('strips wallet ID from /keychain/secrets/show-passphrase/:walletId', () => {
      expect(sanitizePath('/keychain/secrets/show-passphrase/wallet-123')).toBe('/keychain/secrets/show-passphrase');
      expect(sanitizePath('/keychain/secrets/show-passphrase/abc-def-ghi')).toBe('/keychain/secrets/show-passphrase');
    });

    it('strips wallet ID and derivation path from /keychain/secrets/show-private-key/:walletId/:path?', () => {
      expect(sanitizePath('/keychain/secrets/show-private-key/wallet-456')).toBe('/keychain/secrets/show-private-key');
      expect(sanitizePath('/keychain/secrets/show-private-key/wallet-456/m/84/0/0')).toBe('/keychain/secrets/show-private-key');
      expect(sanitizePath("/keychain/secrets/show-private-key/abc123/m/84'/0'/0'/0/0")).toBe('/keychain/secrets/show-private-key');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // KEYCHAIN WALLET MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════════
  describe('keychain wallet management paths', () => {
    it('strips wallet ID from /keychain/wallets/remove/:walletId', () => {
      expect(sanitizePath('/keychain/wallets/remove/abc123')).toBe('/keychain/wallets/remove');
      expect(sanitizePath('/keychain/wallets/remove/wallet-uuid-here')).toBe('/keychain/wallets/remove');
    });

    it('preserves static keychain paths', () => {
      expect(sanitizePath('/keychain/wallets')).toBe('/keychain/wallets');
      expect(sanitizePath('/keychain/wallets/add')).toBe('/keychain/wallets/add');
      expect(sanitizePath('/keychain/wallets/reset')).toBe('/keychain/wallets/reset');
      expect(sanitizePath('/keychain/setup/create-mnemonic')).toBe('/keychain/setup/create-mnemonic');
      expect(sanitizePath('/keychain/setup/import-mnemonic')).toBe('/keychain/setup/import-mnemonic');
      expect(sanitizePath('/keychain/setup/import-private-key')).toBe('/keychain/setup/import-private-key');
      expect(sanitizePath('/keychain/setup/import-test-address')).toBe('/keychain/setup/import-test-address');
      expect(sanitizePath('/keychain/onboarding')).toBe('/keychain/onboarding');
      expect(sanitizePath('/keychain/unlock')).toBe('/keychain/unlock');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // TRANSACTIONS & UTXOS
  // ═══════════════════════════════════════════════════════════════════════════
  describe('transaction paths', () => {
    it('strips tx hash from /transactions/:txHash', () => {
      expect(sanitizePath('/transactions/eac34ba25e055ac2524e67e5bd32a60f49311345f646fde561ed1de70696b543')).toBe('/transactions');
      expect(sanitizePath('/transactions/0000000000000000000000000000000000000000000000000000000000000000')).toBe('/transactions');
    });

    it('strips UTXO identifier from /assets/utxos/:txHash', () => {
      expect(sanitizePath('/assets/utxos/abc123def456:0')).toBe('/assets/utxos');
      expect(sanitizePath('/assets/utxos/0000000000000000000000000000000000000000000000000000000000000000:1')).toBe('/assets/utxos');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // ASSET VIEWING
  // ═══════════════════════════════════════════════════════════════════════════
  describe('asset viewing paths', () => {
    it('strips asset name from /assets/:asset', () => {
      expect(sanitizePath('/assets/XCP')).toBe('/assets');
      expect(sanitizePath('/assets/RARE.PEPE')).toBe('/assets');
      expect(sanitizePath('/assets/A1234567890123456789')).toBe('/assets');
    });

    it('strips asset name from /assets/:asset/balance', () => {
      expect(sanitizePath('/assets/XCP/balance')).toBe('/assets');
      expect(sanitizePath('/assets/BTC/balance')).toBe('/assets');
      expect(sanitizePath('/assets/PEPECASH/balance')).toBe('/assets');
    });

    it('preserves /assets/select (static path)', () => {
      expect(sanitizePath('/assets/select')).toBe('/assets');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // MARKET
  // ═══════════════════════════════════════════════════════════════════════════
  describe('market paths', () => {
    it('strips asset from /market/dispensers/:asset', () => {
      expect(sanitizePath('/market/dispensers/XCP')).toBe('/market/dispensers');
      expect(sanitizePath('/market/dispensers/RARE.PEPE')).toBe('/market/dispensers');
    });

    it('strips trading pair from /market/orders/:baseAsset/:quoteAsset', () => {
      expect(sanitizePath('/market/orders/XCP/BTC')).toBe('/market/orders');
      expect(sanitizePath('/market/orders/PEPE/XCP')).toBe('/market/orders');
    });

    it('preserves static market paths', () => {
      expect(sanitizePath('/market')).toBe('/market');
      expect(sanitizePath('/market/btc')).toBe('/market/btc');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - ISSUANCE
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose issuance paths', () => {
    it('strips asset from /compose/issuance/:asset', () => {
      expect(sanitizePath('/compose/issuance/MYASSET')).toBe('/compose/issuance');
      expect(sanitizePath('/compose/issuance/A1234567890123456789')).toBe('/compose/issuance');
    });

    it('preserves operation type while stripping asset', () => {
      expect(sanitizePath('/compose/issuance/issue-supply/MYTOKEN')).toBe('/compose/issuance/issue-supply');
      expect(sanitizePath('/compose/issuance/lock-supply/MYTOKEN')).toBe('/compose/issuance/lock-supply');
      expect(sanitizePath('/compose/issuance/reset-supply/MYTOKEN')).toBe('/compose/issuance/reset-supply');
      expect(sanitizePath('/compose/issuance/transfer-ownership/MYTOKEN')).toBe('/compose/issuance/transfer-ownership');
      expect(sanitizePath('/compose/issuance/update-description/MYTOKEN')).toBe('/compose/issuance/update-description');
      expect(sanitizePath('/compose/issuance/lock-description/MYTOKEN')).toBe('/compose/issuance/lock-description');
      expect(sanitizePath('/compose/issuance/destroy/MYTOKEN')).toBe('/compose/issuance/destroy');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - DISPENSERS
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose dispenser paths', () => {
    it('strips asset from /compose/dispenser/:asset', () => {
      expect(sanitizePath('/compose/dispenser/XCP')).toBe('/compose/dispenser');
      expect(sanitizePath('/compose/dispenser/PEPE')).toBe('/compose/dispenser');
    });

    it('preserves operation type while stripping params', () => {
      expect(sanitizePath('/compose/dispenser/close/MYASSET')).toBe('/compose/dispenser/close');
      expect(sanitizePath('/compose/dispenser/close-by-hash/abc123def456')).toBe('/compose/dispenser/close-by-hash');
      expect(sanitizePath('/compose/dispenser/dispense/bc1qaddr123')).toBe('/compose/dispenser/dispense');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - ORDERS
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose order paths', () => {
    it('strips asset from /compose/order/:asset', () => {
      expect(sanitizePath('/compose/order/XCP')).toBe('/compose/order');
      expect(sanitizePath('/compose/order/PEPE')).toBe('/compose/order');
    });

    it('preserves /compose/order/btcpay (static path)', () => {
      expect(sanitizePath('/compose/order/btcpay')).toBe('/compose/order/btcpay');
    });

    it('strips hash from /compose/order/cancel/:hash', () => {
      expect(sanitizePath('/compose/order/cancel/abc123def456')).toBe('/compose/order/cancel');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - UTXO
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose utxo paths', () => {
    it('strips asset from /compose/utxo/attach/:asset', () => {
      expect(sanitizePath('/compose/utxo/attach/XCP')).toBe('/compose/utxo/attach');
      expect(sanitizePath('/compose/utxo/attach/RARE.PEPE')).toBe('/compose/utxo/attach');
    });

    it('strips txid from /compose/utxo/detach/:txId', () => {
      expect(sanitizePath('/compose/utxo/detach/abc123:0')).toBe('/compose/utxo/detach');
    });

    it('strips txid from /compose/utxo/move/:txId', () => {
      expect(sanitizePath('/compose/utxo/move/abc123:0')).toBe('/compose/utxo/move');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - FAIRMINTING
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose fairminting paths', () => {
    it('strips asset from /compose/fairminter/:asset', () => {
      expect(sanitizePath('/compose/fairminter/MYTOKEN')).toBe('/compose/fairminter');
    });

    it('strips asset from /compose/fairmint/:asset', () => {
      expect(sanitizePath('/compose/fairmint/MYTOKEN')).toBe('/compose/fairmint');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - OTHER
  // ═══════════════════════════════════════════════════════════════════════════
  describe('compose other paths', () => {
    it('strips asset from /compose/send/:asset', () => {
      expect(sanitizePath('/compose/send/XCP')).toBe('/compose/send');
      expect(sanitizePath('/compose/send/BTC')).toBe('/compose/send');
    });

    it('preserves /compose/send/mpma (static path)', () => {
      expect(sanitizePath('/compose/send/mpma')).toBe('/compose/send/mpma');
    });

    it('strips address from /compose/sweep/:address', () => {
      expect(sanitizePath('/compose/sweep/bc1qtest123')).toBe('/compose/sweep');
      expect(sanitizePath('/compose/sweep/1CounterpartyXXXXXXXXXXXXXXXUWLpVr')).toBe('/compose/sweep');
    });

    it('strips asset from /compose/dividend/:asset', () => {
      expect(sanitizePath('/compose/dividend/XCP')).toBe('/compose/dividend');
    });

    it('strips the pair from /compose/swap/:giveAsset/:getAsset', () => {
      expect(sanitizePath('/compose/swap/PEPECASH/XCP')).toBe('/compose/swap');
      expect(sanitizePath('/compose/swap/XCP')).toBe('/compose/swap');
    });

    it('preserves /compose/swap (no pair)', () => {
      expect(sanitizePath('/compose/swap')).toBe('/compose/swap');
    });

    it('preserves static compose paths', () => {
      expect(sanitizePath('/compose/broadcast')).toBe('/compose/broadcast');
      expect(sanitizePath('/compose/broadcast/address-options')).toBe('/compose/broadcast/address-options');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // STATIC PATHS (should pass through unchanged)
  // ═══════════════════════════════════════════════════════════════════════════
  describe('static paths (no sensitive data)', () => {
    it('preserves main navigation paths', () => {
      expect(sanitizePath('/index')).toBe('/index');
      expect(sanitizePath('/market')).toBe('/market');
      expect(sanitizePath('/actions')).toBe('/actions');
      expect(sanitizePath('/settings')).toBe('/settings');
    });

    it('preserves keychain auth paths', () => {
      expect(sanitizePath('/keychain/onboarding')).toBe('/keychain/onboarding');
      expect(sanitizePath('/keychain/unlock')).toBe('/keychain/unlock');
    });

    it('preserves settings subpaths', () => {
      expect(sanitizePath('/settings/address-types')).toBe('/settings/address-types');
      expect(sanitizePath('/settings/advanced')).toBe('/settings/advanced');
      expect(sanitizePath('/settings/security')).toBe('/settings/security');
      expect(sanitizePath('/settings/connected-sites')).toBe('/settings/connected-sites');
      expect(sanitizePath('/settings/pinned-assets')).toBe('/settings/pinned-assets');
    });

    it('preserves action paths', () => {
      expect(sanitizePath('/actions/consolidate')).toBe('/actions/consolidate');
      expect(sanitizePath('/actions/consolidate/success')).toBe('/actions/consolidate/success');
      expect(sanitizePath('/actions/consolidate/status')).toBe('/actions/consolidate/status');
      expect(sanitizePath('/actions/sign-message')).toBe('/actions/sign-message');
      expect(sanitizePath('/actions/verify-message')).toBe('/actions/verify-message');
    });

    it('preserves address paths', () => {
      expect(sanitizePath('/addresses')).toBe('/addresses');
      expect(sanitizePath('/addresses/details')).toBe('/addresses/details');
      expect(sanitizePath('/addresses/history')).toBe('/addresses/history');
    });

    it('preserves request paths', () => {
      expect(sanitizePath('/requests/connect/approve')).toBe('/requests/connect/approve');
      expect(sanitizePath('/requests/transaction/approve')).toBe('/requests/transaction/approve');
      expect(sanitizePath('/requests/psbt/approve')).toBe('/requests/psbt/approve');
    });
  });
});

describe('fathom getBtcBucket', () => {
  it('returns 0 for dust amounts (< 1000 sats)', () => {
    expect(getBtcBucket(0.000001)).toBe(0);
    expect(getBtcBucket(0.000009)).toBe(0);
  });

  it('returns 1 for micro amounts (1000-10000 sats)', () => {
    expect(getBtcBucket(0.00001)).toBe(1);
    expect(getBtcBucket(0.00005)).toBe(1);
  });

  it('returns 10 for tiny amounts (0.0001-0.001 BTC)', () => {
    expect(getBtcBucket(0.0001)).toBe(10);
    expect(getBtcBucket(0.0005)).toBe(10);
  });

  it('returns 100 for small amounts (0.001-0.01 BTC)', () => {
    expect(getBtcBucket(0.001)).toBe(100);
    expect(getBtcBucket(0.005)).toBe(100);
  });

  it('returns 1000 for medium amounts (0.01-0.1 BTC)', () => {
    expect(getBtcBucket(0.01)).toBe(1000);
    expect(getBtcBucket(0.05)).toBe(1000);
  });

  it('returns 10000 for large amounts (0.1-1 BTC)', () => {
    expect(getBtcBucket(0.1)).toBe(10000);
    expect(getBtcBucket(0.5)).toBe(10000);
  });

  it('returns 100000 for whale amounts (1-10 BTC)', () => {
    expect(getBtcBucket(1)).toBe(100000);
    expect(getBtcBucket(5)).toBe(100000);
  });

  it('returns 1000000 for mega amounts (> 10 BTC)', () => {
    expect(getBtcBucket(10)).toBe(1000000);
    expect(getBtcBucket(100)).toBe(1000000);
  });
});

describe('fathom sanitizePath fail-closed backstop', () => {
  // Routes NOT in the prefix list must still never leak dynamic data
  it('truncates an unlisted route at a tx hash segment', () => {
    expect(sanitizePath('/transaction/bf7e7a96a7fa3724edab784f4bda2c180ddb7733979416b6a9593eb6836d4c84'))
      .toBe('/transaction');
  });

  it('truncates an unlisted route at a bech32 address segment', () => {
    expect(sanitizePath('/future-route/bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty')).toBe('/future-route');
  });

  it('truncates an unlisted route at a base58 address segment', () => {
    expect(sanitizePath('/future-route/1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7')).toBe('/future-route');
  });

  it('truncates an unlisted route at an asset name segment', () => {
    expect(sanitizePath('/future-route/RAREPEPE')).toBe('/future-route');
    expect(sanitizePath('/future-route/A95428956661682177')).toBe('/future-route');
    expect(sanitizePath('/future-route/PEPE.SUBASSET')).toBe('/future-route');
  });

  it('truncates at a numeric id segment', () => {
    expect(sanitizePath('/future-route/12345')).toBe('/future-route');
  });

  it('returns / when the first segment is dynamic', () => {
    expect(sanitizePath('/BF7E7A96A7FA3724EDAB784F4BDA2C18')).toBe('/');
  });

  it('passes through static lowercase kebab-case routes', () => {
    expect(sanitizePath('/settings/address-types')).toBe('/settings/address-types');
    expect(sanitizePath('/keychain/setup/import-mnemonic')).toBe('/keychain/setup/import-mnemonic');
    expect(sanitizePath('/actions/consolidate/success')).toBe('/actions/consolidate/success');
  });
});

describe('classifyTransactionError', () => {
  it('classifies spent-input errors', () => {
    expect(classifyTransactionError('bad-txns-inputs-missingorspent')).toBe('inputs_spent');
    expect(classifyTransactionError('txn-mempool-conflict')).toBe('inputs_spent');
  });

  it('classifies fee errors', () => {
    expect(classifyTransactionError('min relay fee not met, 100 < 141')).toBe('fee');
    expect(classifyTransactionError('Fee rate is below minimum')).toBe('fee');
    expect(classifyTransactionError('dust output')).toBe('fee');
  });

  it('classifies mempool-limit errors', () => {
    expect(classifyTransactionError('too-long-mempool-chain')).toBe('mempool');
  });

  it('classifies signature errors', () => {
    expect(classifyTransactionError('No inputs signed')).toBe('signature');
    expect(classifyTransactionError('mandatory-script-verify-flag-failed')).toBe('signature');
  });

  it('classifies insufficient funds', () => {
    expect(classifyTransactionError('Insufficient BTC at address')).toBe('insufficient_funds');
  });

  it('classifies validation errors', () => {
    expect(classifyTransactionError('invalid base58 address checksum')).toBe('invalid_params');
  });

  it('classifies network errors', () => {
    expect(classifyTransactionError('Request timed out')).toBe('network');
    expect(classifyTransactionError('HTTP 503 Service Unavailable')).toBe('network');
  });

  it('classifies local verification errors separately from generic other', () => {
    expect(classifyTransactionError('Transaction verification failed: the composed message does not match your request')).toBe('verify_payload');
    expect(classifyTransactionError('The transaction pays outputs your request did not ask for')).toBe('verify_outputs');
    expect(classifyTransactionError('Transaction fee verification failed')).toBe('verify_fee');
    expect(classifyTransactionError('Taproot reveal did not verify')).toBe('verify_reveal');
  });

  it('classifies consolidation, lock, and broadcast rejection errors', () => {
    expect(classifyTransactionError('Recovery transaction data is still being indexed. Please try again later.')).toBe('indexing');
    expect(classifyTransactionError('Cannot sign UTXO abc:0: Our public key not found in bare multisig')).toBe('sign_key');
    expect(classifyTransactionError('Previous transaction data does not match its txid')).toBe('sign_key');
    expect(classifyTransactionError('Wallet is locked')).toBe('wallet_locked');
    expect(classifyTransactionError('Failed to broadcast transaction via all endpoints')).toBe('broadcast_rejected');
    expect(classifyTransactionError('bad-txns-vout-negative')).toBe('broadcast_rejected');
  });

  it('classifies funding guard, replay, protocol state, and hardware errors', () => {
    expect(classifyTransactionError('Transaction replay detected: duplicate')).toBe('replay');
    expect(classifyTransactionError('Transaction funding is not asset-free: input carries attached asset (PEPECASH).')).toBe('asset_utxo');
    expect(classifyTransactionError('Transaction funding cannot yet be proven asset-free while a parent transaction is unconfirmed or still being indexed.')).toBe('indexing');
    expect(classifyTransactionError('Transaction funding cannot yet be proven asset-free because the Counterparty API or block explorer could not verify the inputs.')).toBe('network');
    expect(classifyTransactionError('This output also holds ZELD, which would go to the destination with the assets.')).toBe('asset_utxo');
    expect(classifyTransactionError('Dispenser is not open')).toBe('protocol_state');
    expect(classifyTransactionError('Asset already exists')).toBe('protocol_state');
    expect(classifyTransactionError('Order has expired')).toBe('protocol_state');
    expect(classifyTransactionError('No spendable ZELD to move.')).toBe('insufficient_funds');
    expect(classifyTransactionError('The source address could not be decoded.')).toBe('invalid_params');
    expect(classifyTransactionError('Action cancelled by user')).toBe('user_rejected');
    expect(classifyTransactionError('Trezor device disconnected')).toBe('hardware');
  });

  it('classifies structured error instances independently of localized UI copy', () => {
    expect(classifyTransactionError(new ComposeVerificationError('検証エラー', { code: 'fee_exceeds_selected_rate', data: { feeSats: 20000, selectedRate: 10 } }))).toBe('verify_fee');
    expect(classifyTransactionError(new ComposeVerificationError('検証エラー', { code: 'output_unexplained', data: { outputs: [] } }))).toBe('verify_outputs');
    expect(classifyTransactionError(new AmountValidationError('amount_precision'))).toBe('invalid_params');
    expect(classifyTransactionError(new TransactionInputError('fee_invalid', '無効な手数料'))).toBe('fee');
    expect(classifyTransactionError(new TransactionInputError('memo_hex_invalid', '無効なメモ'))).toBe('invalid_params');
    expect(classifyTransactionError(new HardwareWalletError('キャンセル', 'USER_CANCELLED', 'trezor'))).toBe('user_rejected');
    expect(classifyTransactionError(new HardwareWalletError('未対応', 'TAPROOT_SIGNING_NOT_SUPPORTED', 'trezor'))).toBe('sign_key');
    expect(classifyTransactionError(new HardwareWalletError('切断', 'DEVICE_DISCONNECTED', 'trezor'))).toBe('hardware');

    const apiInsufficient = Object.assign(new Error('HTTP 400'), {
      code: 'HTTP_ERROR',
      status: 400,
      response: { status: 400, data: { error: 'Insufficient BTC at address' } },
    }) as ApiError;
    expect(classifyTransactionError(apiInsufficient)).toBe('insufficient_funds');

    const apiTimeout = Object.assign(new Error('timeout'), { code: 'TIMEOUT' }) as ApiError;
    expect(classifyTransactionError(apiTimeout)).toBe('network');

    const apiBadRequest = Object.assign(new Error('bad request'), {
      code: 'HTTP_ERROR',
      status: 400,
      response: { status: 400, data: { error: 'unrecognized validation problem' } },
    }) as ApiError;
    expect(classifyTransactionError(apiBadRequest)).toBe('invalid_params');
  });

  it('falls back to other', () => {
    expect(classifyTransactionError('something unexpected happened')).toBe('other');
  });
});

describe('classifyProviderErrorCategory', () => {
  it('classifies ProviderError codes into actionable buckets', () => {
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.USER_REJECTED, APPROVAL_WINDOW_FAILED_MESSAGE))).toBe('popup_failed');
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'Unauthorized - not connected to wallet'))).toBe('not_connected');
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'Wallet is locked or not set up. Unlock XCP Wallet and try again.'))).toBe('wallet_locked');
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'This site is no longer connected. Reconnect it before signing.'))).toBe('revoked');
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.UNSUPPORTED_METHOD, 'Unsupported method: xcp_foo'))).toBe('unsupported_method');
    expect(classifyProviderErrorCategory(new ProviderError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'PSBT hex is required'))).toBe('invalid_params');
    expect(classifyProviderErrorCategory(new ProviderError(JSON_RPC_ERROR_CODES.LIMIT_EXCEEDED, 'Rate limit exceeded'))).toBe('rate_limited');
    expect(classifyProviderErrorCategory(new ProviderError(PROVIDER_ERROR_CODES.DISCONNECTED, 'Disconnected'))).toBe('disconnected');
  });

  it('classifies ProviderReviewError and delivery/internal failures', () => {
    expect(classifyProviderErrorCategory(new ProviderReviewError('wallet_locked'))).toBe('wallet_locked');
    expect(classifyProviderErrorCategory(withProviderReviewCode(new ProviderError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'revoked'), 'connection_revoked'))).toBe('revoked');
    expect(classifyProviderErrorCategory(new ProviderReviewError('identity_changed'))).toBe('identity_changed');
    expect(classifyProviderErrorCategory(new ProviderReviewError('expired_delivery'))).toBe('expired');
    expect(classifyProviderErrorCategory(new Error('No active wallet or address'))).toBe('wallet_locked');
    expect(classifyProviderErrorCategory(new Error('The connection identity changed before its proof was generated'))).toBe('identity_changed');
    expect(classifyProviderErrorCategory(new Error('Signing result is unavailable or expired'))).toBe('expired');
    expect(classifyProviderErrorCategory(new Error('Unable to fetch wallet balances — please try again'))).toBe('network');
    expect(classifyProviderErrorCategory(new Error('Transaction replay detected: duplicate'))).toBe('replay');
    expect(classifyProviderErrorCategory(new Error('bad-txns-inputs-missingorspent'))).toBe('inputs_spent');
    expect(classifyProviderErrorCategory(new Error('something completely unexpected'))).toBe('other');
  });
});

describe('currentSanitizedPath and analytics.track wire params', () => {
  afterEach(() => {
    window.location.hash = '';
    vi.restoreAllMocks();
  });

  it('sanitizes active hash routes and strips query strings', () => {
    window.location.hash = '#/compose/send/RARE.PEPE?foo=bar';
    expect(currentSanitizedPath()).toBe('/compose/send');

    window.location.hash = '#/actions/consolidate';
    expect(currentSanitizedPath()).toBe('/actions/consolidate');

    window.location.hash = '';
    expect(currentSanitizedPath()).toBe('/');
  });

  it('sends payload._value and sanitized pathname matching Fathom script.js on track()', async () => {
    const { fakeBrowser } = await import('wxt/testing/fake-browser');
    const { DEFAULT_SETTINGS, setSettingsProvider } = await import('@/core/settings');
    setSettingsProvider(() => ({ ...DEFAULT_SETTINGS, analyticsAllowed: true }));
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeacon, configurable: true });
    const originalId = fakeBrowser.runtime.id;
    Object.defineProperty(fakeBrowser.runtime, 'id', { value: 'a'.repeat(32), configurable: true });
    window.location.hash = '#/compose/order/XCP';

    try {
      await analytics.track('broadcast', getBtcBucket(0.05));

      expect(sendBeacon).toHaveBeenCalledTimes(1);
      const sentUrl = new URL(sendBeacon.mock.calls[0]![0] as string);
      expect(sentUrl.searchParams.get('name')).toBe('broadcast');
      expect(JSON.parse(sentUrl.searchParams.get('payload') ?? '{}')).toEqual({ _value: 1000 });
      expect(sentUrl.searchParams.get('p')).toBe('/compose/order');
    } finally {
      Object.defineProperty(fakeBrowser.runtime, 'id', { value: originalId, configurable: true });
    }
  });

  it('allowlists provider RPC method names and sanitizes virtual /provider/* paths fail-closed', async () => {
    for (const method of PROVIDER_TRACKED_METHODS) {
      expect(sanitizeProviderMethod(method)).toBe(method);
      expect(providerRequestEvent(method)).toBe(`provider_request_${method}`);
      expect(providerMethodPath(method)).toBe(`/provider/${method}`);
      expect(sanitizePath(`/provider/${method}`)).toBe(`/provider/${method}`);
      expect(sanitizePath(`/provider/${method}/bc1qsecret`)).toBe(`/provider/${method}`);
    }

    // Ensure no prefix collision between xcp_signPsbt and xcp_signPsbts
    expect(sanitizePath('/provider/xcp_signPsbt')).toBe('/provider/xcp_signPsbt');
    expect(sanitizePath('/provider/xcp_signPsbts')).toBe('/provider/xcp_signPsbts');

    // Arbitrary or adversarial method strings always collapse to unknown
    expect(sanitizeProviderMethod('eth_sendTransaction')).toBe('unknown');
    expect(sanitizeProviderMethod('https://evil.example/bc1q')).toBe('unknown');
    expect(providerRequestEvent('xcp_secretMethod')).toBe('provider_request_unknown');
    expect(sanitizePath('/provider/eth_sendTransaction')).toBe('/provider/unknown');
    expect(sanitizePath('/provider/')).toBe('/provider/unknown');

    const { fakeBrowser } = await import('wxt/testing/fake-browser');
    const { DEFAULT_SETTINGS, setSettingsProvider } = await import('@/core/settings');
    setSettingsProvider(() => ({ ...DEFAULT_SETTINGS, analyticsAllowed: true }));
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeacon, configurable: true });
    const originalId = fakeBrowser.runtime.id;
    Object.defineProperty(fakeBrowser.runtime, 'id', { value: 'a'.repeat(32), configurable: true });
    window.location.hash = '';

    try {
      await analytics.track('provider_error_invalid_params', undefined, providerMethodPath('xcp_signBitcoinPsbt'));
      await analytics.track('provider_error_unsupported_method', undefined, '/provider/https://dapp.example');

      expect(sendBeacon).toHaveBeenCalledTimes(2);
      const firstUrl = new URL(sendBeacon.mock.calls[0]![0] as string);
      expect(firstUrl.searchParams.get('name')).toBe('provider_error_invalid_params');
      expect(firstUrl.searchParams.get('p')).toBe('/provider/xcp_signBitcoinPsbt');

      const secondUrl = new URL(sendBeacon.mock.calls[1]![0] as string);
      expect(secondUrl.searchParams.get('name')).toBe('provider_error_unsupported_method');
      expect(secondUrl.searchParams.get('p')).toBe('/provider/unknown');
    } finally {
      Object.defineProperty(fakeBrowser.runtime, 'id', { value: originalId, configurable: true });
    }
  });

  it('does not block callers and aborts stalled fetch fallback when sendBeacon is unavailable', async () => {
    vi.useFakeTimers();
    const { fakeBrowser } = await import('wxt/testing/fake-browser');
    const { DEFAULT_SETTINGS, setSettingsProvider } = await import('@/core/settings');
    setSettingsProvider(() => ({ ...DEFAULT_SETTINGS, analyticsAllowed: true }));
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
    const originalId = fakeBrowser.runtime.id;
    Object.defineProperty(fakeBrowser.runtime, 'id', { value: 'a'.repeat(32), configurable: true });

    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      let resolved = false;
      const trackPromise = analytics.track('transaction_broadcasted').then(() => { resolved = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(resolved).toBe(true);
      await trackPromise;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalSendBeacon) {
        Object.defineProperty(navigator, 'sendBeacon', originalSendBeacon);
      } else {
        Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
      }
      Object.defineProperty(fakeBrowser.runtime, 'id', { value: originalId, configurable: true });
      vi.useRealTimers();
    }
  });

  it('classifies CounterpartyApiError status codes, dispenser/sweep errors, and unloaded keychain errors', async () => {
    const { CounterpartyApiError } = await import('@/core/errors');
    const { classifyProviderErrorCategory, classifyTransactionError } = await import('@/platform/fathom');

    // Wrapped HTTP 400/5xx CounterpartyApiErrors must use statusCode instead of collapsing to 'other'
    expect(classifyTransactionError(new CounterpartyApiError('unrecognized rule violation', '/compose/sweep', { statusCode: 400 }))).toBe('invalid_params');
    expect(classifyTransactionError(new CounterpartyApiError('upstream gateway error', '/compose/dispenser', { statusCode: 502 }))).toBe('network');
    expect(classifyTransactionError(new CounterpartyApiError('address already has an open dispenser', '/compose/dispenser', { statusCode: 400 }))).toBe('protocol_state');
    expect(classifyTransactionError(new CounterpartyApiError('nothing to sweep', '/compose/sweep', { statusCode: 400 }))).toBe('protocol_state');
    expect(classifyTransactionError(new CounterpartyApiError('source and destination are the same address', '/compose/sweep', { statusCode: 400 }))).toBe('invalid_params');
    expect(classifyTransactionError(new CounterpartyApiError('sweep fee required', '/compose/sweep', { statusCode: 400 }))).toBe('fee');

    // Unloaded/unpersistable keychain errors classify as wallet_locked instead of other
    expect(classifyTransactionError(new Error('Keychain not loaded'))).toBe('wallet_locked');
    expect(classifyProviderErrorCategory(new Error('Keychain not loaded'))).toBe('wallet_locked');
    expect(classifyProviderErrorCategory(new Error('Cannot persist keychain: keychain locked'))).toBe('wallet_locked');
  });
});
