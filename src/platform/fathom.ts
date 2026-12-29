/**
 * Fathom Analytics implementation for XCP Wallet
 * Provides privacy-focused analytics without relying on WXT modules
 *
 * ## Architecture Decision Records
 *
 * ### Design note: Privacy-Focused Analytics with Fathom
 *
 * **Context**: We need usage analytics to understand feature usage and error rates,
 * but as a cryptocurrency wallet, user privacy is paramount. Traditional analytics
 * (Google Analytics, Mixpanel) collect identifying information that conflicts with
 * our privacy principles.
 *
 * **Decision**: Use Fathom Analytics with additional privacy safeguards:
 * - Opt-out available: Users can disable in Settings > Advanced
 * - Path sanitization: Dynamic params stripped (wallet IDs, asset names, tx hashes)
 * - No query strings: Empty `qs: {}` sent (no UTM/marketing params)
 * - No referrer: Empty `r: ''` for all events
 * - No persistent IDs: Random `cid` per request (no cookies/localStorage tracking)
 * - BTC bucketing: Transaction values bucketed to prevent on-chain correlation
 * - Self-hosted script: Bundled directly, no third-party JS execution
 *
 * **Consequences**:
 * - Cannot track individual user journeys or correlate events across sessions
 * - Limited debugging for user-reported issues (no user context)
 * - Aggregate-only insights (feature usage, error rates, volume buckets)
 * - Aligns with cryptocurrency ecosystem privacy values
 */

import { AmountValidationError } from '@/core/amount-contract/amounts';
import { isApiError } from '@/core/api/client';
import { CounterpartyApiError } from '@/core/errors';
import { hardwareErrorMetadata } from '@/core/hardware/errorMetadata';
import { providerMethodPath } from '@/core/providerAnalytics';
import { providerReviewCode } from '@/core/providerReviewErrors';
import {
  APPROVAL_WINDOW_FAILED_MESSAGE,
  JSON_RPC_ERROR_CODES,
  PROVIDER_ERROR_CODES,
  ProviderError,
} from '@/core/rpcErrors';
import { getActiveSettings } from '@/core/settings';
import { ComposeVerificationError } from '@/core/validation/compose-verification-error';
import { TransactionInputError } from '@/core/validation/transaction-input-error';

// Fathom configuration constants
export const FATHOM_SITE_ID = 'PEMZGNDB';
export const TRACKER_URL = 'https://cdn.usefathom.com/';
export const VIRTUAL_DOMAIN = 'xcp-wallet.ext';

/**
 * Get a privacy-safe bucket for BTC amounts.
 * Returns bucket floor in units of 0.00001 BTC (1000 sats).
 * Divide sum by 100000 to get rough BTC total.
 */
export function getBtcBucket(btcAmount: number): number {
  if (btcAmount < 0.00001) return 0;        // dust: < 1000 sats
  if (btcAmount < 0.0001) return 1;         // micro: 0.00001-0.0001 BTC
  if (btcAmount < 0.001) return 10;         // tiny: 0.0001-0.001 BTC
  if (btcAmount < 0.01) return 100;         // small: 0.001-0.01 BTC
  if (btcAmount < 0.1) return 1000;         // medium: 0.01-0.1 BTC
  if (btcAmount < 1) return 10000;          // large: 0.1-1 BTC
  if (btcAmount < 10) return 100000;        // whale: 1-10 BTC
  return 1000000;                           // mega: > 10 BTC
}

/**
 * Path Sanitization for Privacy-Focused Analytics
 *
 * Strips dynamic parameters that could identify users or their activity:
 * - Wallet IDs (e.g., /wallet/remove/:walletId)
 * - Asset names (e.g., /assets/:asset, /compose/send/:asset)
 * - Transaction hashes (e.g., /transaction/:txHash)
 * - Bitcoin addresses (e.g., /compose/sweep/:address)
 * - UTXO identifiers (e.g., /assets/utxos/:txHash)
 * - Derivation paths (e.g., /wallet/secrets/show-private-key/:walletId/:path)
 *
 * Order matters! More specific paths must come before general ones.
 */
const SENSITIVE_PATH_PATTERNS: Array<{ prefix: string; sanitized: string }> = [
  // ═══════════════════════════════════════════════════════════════════════════
  // KEYCHAIN SECRETS (highest sensitivity - wallet IDs, derivation paths)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/keychain/secrets/show-private-key/', sanitized: '/keychain/secrets/show-private-key' },
  { prefix: '/keychain/secrets/show-passphrase/', sanitized: '/keychain/secrets/show-passphrase' },

  // ═══════════════════════════════════════════════════════════════════════════
  // KEYCHAIN WALLET MANAGEMENT (wallet IDs)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/keychain/wallets/remove/', sanitized: '/keychain/wallets/remove' },

  // ═══════════════════════════════════════════════════════════════════════════
  // TRANSACTIONS & UTXOS (tx hashes, UTXO identifiers)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/transactions/', sanitized: '/transactions' },
  { prefix: '/assets/utxos/', sanitized: '/assets/utxos' },
  { prefix: '/pools/', sanitized: '/pools' },

  // ═══════════════════════════════════════════════════════════════════════════
  // ASSET VIEWING (asset names - must come after /assets/utxos/)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/assets/', sanitized: '/assets' },

  // ═══════════════════════════════════════════════════════════════════════════
  // MARKET (asset names, trading pairs)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/market/dispensers/', sanitized: '/market/dispensers' },
  { prefix: '/market/orders/', sanitized: '/market/orders' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - ISSUANCE OPERATIONS (asset names)
  // Keep operation type for analytics granularity
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/issuance/issue-supply/', sanitized: '/compose/issuance/issue-supply' },
  { prefix: '/compose/issuance/lock-supply/', sanitized: '/compose/issuance/lock-supply' },
  { prefix: '/compose/issuance/reset-supply/', sanitized: '/compose/issuance/reset-supply' },
  { prefix: '/compose/issuance/transfer-ownership/', sanitized: '/compose/issuance/transfer-ownership' },
  { prefix: '/compose/issuance/update-description/', sanitized: '/compose/issuance/update-description' },
  { prefix: '/compose/issuance/lock-description/', sanitized: '/compose/issuance/lock-description' },
  { prefix: '/compose/issuance/destroy/', sanitized: '/compose/issuance/destroy' },
  { prefix: '/compose/issuance/', sanitized: '/compose/issuance' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - DISPENSER OPERATIONS (asset names, tx hashes, addresses)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/dispenser/close-by-hash/', sanitized: '/compose/dispenser/close-by-hash' },
  { prefix: '/compose/dispenser/close/', sanitized: '/compose/dispenser/close' },
  { prefix: '/compose/dispenser/dispense/', sanitized: '/compose/dispenser/dispense' },
  { prefix: '/compose/dispenser/', sanitized: '/compose/dispenser' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - ORDER OPERATIONS (asset names, tx hashes)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/order/btcpay', sanitized: '/compose/order/btcpay' }, // static
  { prefix: '/compose/order/cancel/', sanitized: '/compose/order/cancel' },
  { prefix: '/compose/order/', sanitized: '/compose/order' },
  { prefix: '/compose/swap/', sanitized: '/compose/swap' },
  { prefix: '/compose/pool/deposit/', sanitized: '/compose/pool/deposit' },
  { prefix: '/compose/pool/deposit', sanitized: '/compose/pool/deposit' },
  { prefix: '/compose/pool/withdraw/', sanitized: '/compose/pool/withdraw' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - UTXO OPERATIONS (asset names, tx hashes)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/utxo/attach/', sanitized: '/compose/utxo/attach' },
  { prefix: '/compose/utxo/detach/', sanitized: '/compose/utxo/detach' },
  { prefix: '/compose/utxo/move/', sanitized: '/compose/utxo/move' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - FAIRMINTING (asset names)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/fairminter/', sanitized: '/compose/fairminter' },
  { prefix: '/compose/fairmint/', sanitized: '/compose/fairmint' },

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPOSE - OTHER OPERATIONS (asset names, addresses)
  // ═══════════════════════════════════════════════════════════════════════════
  { prefix: '/compose/send/mpma', sanitized: '/compose/send/mpma' }, // static
  { prefix: '/compose/send/', sanitized: '/compose/send' },
  { prefix: '/compose/sweep/', sanitized: '/compose/sweep' },
  { prefix: '/compose/dividend/', sanitized: '/compose/dividend' },
];

/**
 * Sanitize the path to remove sensitive information like wallet IDs, asset names, etc.
 * This ensures user privacy while still tracking page views.
 *
 * @example
 * sanitizePath('/assets/RARE.PEPE') → '/assets'
 * sanitizePath('/wallet/secrets/show-private-key/abc123/m/84/0/0') → '/wallet/secrets/show-private-key'
 * sanitizePath('/compose/issuance/issue-supply/MYTOKEN') → '/compose/issuance/issue-supply'
 * sanitizePath('/settings/advanced') → '/settings/advanced' (no sensitive data)
 */
/**
 * Backstop for routes missing from SENSITIVE_PATH_PATTERNS: static route
 * segments are lowercase kebab-case, so a segment shaped like data — hex
 * hashes, bitcoin addresses, asset names (uppercase or subasset dots),
 * bare numbers — marks the truncation point. This makes tracking fail
 * closed when a new dynamic route is added without updating the list.
 */
const DYNAMIC_SEGMENT_PATTERNS = [
  /^[0-9a-f]{32,}$/i,            // tx hashes and other long hex ids
  /^(bc1|tb1)[a-z0-9]{6,}$/i,    // bech32 addresses
  /^[13mn2][a-zA-Z0-9]{20,}$/,   // base58 addresses
  /[A-Z.]/,                      // asset names / subassets
  /^\d+$/,                       // bare numeric ids
];

export const sanitizePath = (path: string): string => {
  // Virtual provider paths are strictly allowlisted by public RPC method name
  // and fail closed to /provider/unknown for any unrecognized segment.
  if (path.startsWith('/provider/')) {
    const methodSegment = path.slice('/provider/'.length).split('/')[0] ?? '';
    return providerMethodPath(methodSegment);
  }

  // Check against ordered patterns (more specific first)
  for (const { prefix, sanitized } of SENSITIVE_PATH_PATTERNS) {
    if (path.startsWith(prefix)) {
      return sanitized;
    }
  }

  // Truncate at the first segment that looks like dynamic data
  const segments = path.split('/');
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] !== '' && DYNAMIC_SEGMENT_PATTERNS.some((pattern) => pattern.test(segments[i]!))) {
      const safe = segments.slice(0, i).join('/');
      return safe === '' ? '/' : safe;
    }
  }

  return path;
};

/**
 * Bucket a compose/broadcast/consolidate error into a coarse category so error
 * events are diagnosable in aggregate. Categories only — never the message
 * itself, which can contain addresses or amounts.
 *
 * Accepts either a raw error object (preferred, so structured error types and
 * raw API text are classified independently of UI locale) or a plain message.
 */
function classifyTransactionErrorMessage(message: string): string {
  const msg = message.toLowerCase();
  if (/missingorspent|txn-mempool-conflict|double.?spend|already.*(mempool|block|spent)|inputs.*spent/.test(msg)) return 'inputs_spent';
  if (/replay detected/.test(msg)) return 'replay';
  if (/too-long-mempool-chain|mempool.*(full|limit)/.test(msg)) return 'mempool';
  if (/pays outputs your request|unexplained output|recovery key|recipient.*missing|does not spend the asset utxo/.test(msg)) return 'verify_outputs';
  if (/fee verification failed|abnormally high|exceeds.*selected.*rate|inputs.*unavailable/.test(msg)) return 'verify_fee';
  if (/taproot.*(reveal|envelope)|bad.*reveal|inscription.*envelope|reveal.*no longer matches/.test(msg)) return 'verify_reveal';
  if (/transaction verification failed|composed message does not match|failed to unpack|mpma.*table|unable to verify transaction funding/.test(msg)) return 'verify_payload';
  if (/min.?relay|feerate|fee.*(low|below|insufficient)|insufficient.*fee|absurdly-high-fee|max-tx-fee|dust|sweep fee/.test(msg)) return 'fee';
  if (/script-verify|signature|no inputs signed|sighash/.test(msg)) return 'signature';
  if (/still being indexed|recovery fee configuration is unavailable/.test(msg)) return 'indexing';
  if (/not asset-free|carries attached asset|also holds zeld|every output.*holds zeld|carrying a counterparty attachment/.test(msg)) return 'asset_utxo';
  if (/public key not found|cannot sign utxo|previous transaction data does not match|hardware wallet.*not support/.test(msg)) return 'sign_key';
  if (/user (rejected|denied|cancelled|canceled)|cancelled by user|canceled by user|action cancelled/.test(msg)) return 'user_rejected';
  if (/trezor|ledger|hardware wallet|device disconnected|device busy|suite access/.test(msg)) return 'hardware';
  if (/wallet.*locked|keychain.*locked|keychain not loaded|cannot persist keychain|active address changed|wallet.*not ready/.test(msg)) return 'wallet_locked';
  if (/insufficient|not enough|no utxos|no unspent|no spendable|coins you locked|\b(no|zero|low)\s+(balance|funds)\b|\b(balance|funds)\s+(too low|insufficient|exceeded)\b/.test(msg)) return 'insufficient_funds';
  if (/not open|already closed|already filled|already cancelled|already canceled|already locked|already exists|already (has an |an )?open dispenser|dispenser.*already open|open dispenser.*exists|nothing to sweep|no (assets|balances|ownerships?) to sweep|cannot sweep|does not exist|not found|not the issuer|not owned|(order|match|dispenser|fairminter|mint|offer|lock).*expired|has expired|minting has ended|hard cap|max mint|locked asset|cannot (cancel|close|dispense|mint|destroy|lock|reset)/.test(msg)) return 'protocol_state';
  if (/invalid|malformed|bad address|checksum|\bexpected\b|must be|cannot be|could not be decoded|out of range|divisible|subasset|quantity.*(zero|negative|too|exceed)|select the asset utxo|same address|source and destination.*same|a dispenser needs a/.test(msg)) return 'invalid_params';
  if (/network|fetch|timeout|timed out|unavailable|could not verify the inputs|unable to fetch|econn|offline|unreachable|50\d|429|rate.?limit/.test(msg)) return 'network';
  if (/failed to broadcast|all broadcast.*failed|bad-txns-|non-final|non-bip68|tx-size|oversize/.test(msg)) return 'broadcast_rejected';
  return 'other';
}

export function classifyTransactionError(error: unknown): string {
  if (typeof error === 'string') {
    return classifyTransactionErrorMessage(error);
  }

  if (error instanceof ComposeVerificationError && error.diagnostic) {
    return error.diagnostic.code.startsWith('fee_') ? 'verify_fee' : 'verify_outputs';
  }
  if (error instanceof AmountValidationError) {
    return 'invalid_params';
  }
  if (error instanceof TransactionInputError) {
    return error.code === 'fee_invalid' ? 'fee' : 'invalid_params';
  }

  const hardware = hardwareErrorMetadata(error);
  if (hardware) {
    if (hardware.code === 'USER_CANCELLED') return 'user_rejected';
    if (hardware.code === 'TAPROOT_SIGNING_NOT_SUPPORTED') return 'sign_key';
    return 'hardware';
  }

  if (error instanceof CounterpartyApiError) {
    const msgCategory = classifyTransactionErrorMessage(error.message);
    if (msgCategory !== 'other') return msgCategory;
    if (error.statusCode !== undefined) {
      if (error.statusCode === 408 || error.statusCode === 429 || error.statusCode >= 500) return 'network';
      // Core refused it for a reason no pattern above knows. Kept apart from invalid_params so a new
      // kind of rejection shows up instead of blending into a known one.
      if (error.statusCode === 400 || error.statusCode === 422) return 'api_rejected';
    }
    if (error.cause && error.cause !== error) {
      const causeCategory = classifyTransactionError(error.cause);
      if (causeCategory !== 'other') return causeCategory;
    }
  }

  if (isApiError(error)) {
    const apiData = error.response?.data;
    if (apiData && typeof apiData === 'object' && 'error' in apiData && typeof (apiData as { error?: unknown }).error === 'string') {
      const apiCategory = classifyTransactionErrorMessage((apiData as { error: string }).error);
      if (apiCategory !== 'other') return apiCategory;
    }
    if (error.code === 'TIMEOUT' || error.code === 'NETWORK_ERROR') return 'network';
    if (error.status !== undefined) {
      if (error.status === 408 || error.status === 429 || error.status >= 500) return 'network';
      if (error.status === 400 || error.status === 422) return 'api_rejected';
    }
  }

  const message = error instanceof Error ? error.message : String(error ?? '');
  return classifyTransactionErrorMessage(message);
}

/**
 * Bucket a dApp provider failure into a coarse, privacy-safe category so
 * `provider_error_*` events are diagnosable without recording origins
 * or raw error text.
 */
export function classifyProviderErrorCategory(error: unknown): string {
  const reviewCode = providerReviewCode(error);
  if (reviewCode) {
    switch (reviewCode) {
      case 'wallet_locked':
        return 'wallet_locked';
      case 'connection_revoked':
      case 'paired_revoked':
        return 'revoked';
      case 'identity_changed':
        return 'identity_changed';
      case 'expired_during_review':
      case 'expired_completion':
      case 'expired_delivery':
        return 'expired';
      case 'verification_failed':
      case 'transaction_data_mismatch':
      case 'review_changed':
        return 'verification_failed';
      default:
        return 'invalid_params';
    }
  }

  if (error instanceof ProviderError) {
    if (error.code === PROVIDER_ERROR_CODES.USER_REJECTED && error.message === APPROVAL_WINDOW_FAILED_MESSAGE) {
      return 'popup_failed';
    }
    switch (error.code) {
      case PROVIDER_ERROR_CODES.UNAUTHORIZED: {
        const msg = error.message.toLowerCase();
        if (/locked|not set up/.test(msg)) return 'wallet_locked';
        if (/revoked|no longer connected/.test(msg)) return 'revoked';
        return 'not_connected';
      }
      case PROVIDER_ERROR_CODES.UNSUPPORTED_METHOD:
      case JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND:
        return 'unsupported_method';
      case JSON_RPC_ERROR_CODES.INVALID_PARAMS:
      case JSON_RPC_ERROR_CODES.INVALID_REQUEST:
      case JSON_RPC_ERROR_CODES.PARSE_ERROR:
        return 'invalid_params';
      case JSON_RPC_ERROR_CODES.LIMIT_EXCEEDED:
        return 'rate_limited';
      case PROVIDER_ERROR_CODES.DISCONNECTED:
      case PROVIDER_ERROR_CODES.CHAIN_DISCONNECTED:
        return 'disconnected';
    }
  }

  const msg = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (/no active wallet|wallet session changed/.test(msg)) return 'wallet_locked';
  if (/connection identity changed|signed for a different address/.test(msg)) return 'identity_changed';
  if (/signing result is unavailable or expired/.test(msg)) return 'expired';

  return classifyTransactionError(error);
}

/**
 * Derive a sanitized virtual pathname for the current UI page so custom events
 * (especially compose/broadcast/consolidate errors) can be grouped by route in Fathom.
 * Falls back to '/' in background service workers or when no hash route is active.
 */
export function currentSanitizedPath(): string {
  if (typeof window === 'undefined' || !window.location?.hash) {
    return '/';
  }
  const rawHash = window.location.hash.replace(/^#/, '');
  const pathOnly = rawHash.split('?')[0] ?? '';
  if (!pathOnly || !pathOnly.startsWith('/')) {
    return '/';
  }
  return sanitizePath(pathOnly);
}

/**
 * Check if we're in an extension context with browser APIs available.
 * Real Chrome extension IDs are 32-char alphanumeric strings.
 * Test environments (fakeBrowser) use short IDs like 'test-extension-id'.
 */
const isExtensionContext = (): boolean => {
  if (typeof browser === 'undefined' || browser?.runtime?.id === undefined) {
    return false;
  }

  // Real extension IDs are 32-char alphanumeric (e.g., 'abcdefghijklmnopqrstuvwxyz123456')
  // fakeBrowser uses 'test-extension-id' which is shorter and contains hyphens
  const runtimeId = browser.runtime.id;
  if (runtimeId.length < 32) {
    return false;
  }

  return true;
};

/**
 * Get analytics settings from storage.
 * Returns false if we can't access storage (e.g., in injected scripts).
 */
function isAnalyticsEnabled(): boolean {
  if (!isExtensionContext()) {
    return false;
  }

  try {
    const settings = getActiveSettings();
    return settings.analyticsAllowed;
  } catch (error) {
    // If we can't get settings, don't track
    if (process.env.NODE_ENV === 'development') {
      console.debug('Failed to get analytics settings:', error);
    }
    return false;
  }
}

/** Timeout for the service-worker fetch fallback so blocked analytics hosts never linger. */
const FATHOM_FETCH_TIMEOUT_MS = 3_000;

/**
 * Encode parameters for tracking URLs
 */
function encodeParameters(params: Record<string, any>): string {
  params.cid = Math.floor(Math.random() * 1e8) + 1;
  return '?' + Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');
}

/**
 * Dispatch tracking data to Fathom without blocking the caller on network settlement.
 */
async function sendToFathom(params: Record<string, any>): Promise<void> {
  if (!isAnalyticsEnabled()) {
    return;
  }

  const url = TRACKER_URL + encodeParameters(params);

  try {
    // Try using sendBeacon first (preferred for analytics in window contexts)
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url);
      return;
    }

    // Service workers lack sendBeacon; fire a bounded no-cors fetch without holding up callers.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FATHOM_FETCH_TIMEOUT_MS);
    void fetch(url, {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      signal: controller.signal,
    }).catch((error) => {
      if (process.env.NODE_ENV === 'development') {
        console.debug('Analytics send failed:', error);
      }
    }).finally(() => {
      clearTimeout(timeoutId);
    });
  } catch (error) {
    // Silently fail - analytics should never break the app
    if (process.env.NODE_ENV === 'development') {
      console.debug('Analytics send failed:', error);
    }
  }
}

/**
 * Analytics API compatible with WXT analytics module interface
 * This can be used as a drop-in replacement for #analytics
 */
export const analytics = {
  /**
   * Track a page view
   * @param path - The path to track (will be sanitized)
   */
  async page(path: string): Promise<void> {
    if (!isExtensionContext()) {
      return;
    }

    const sanitizedPath = sanitizePath(path);
    await sendToFathom({
      h: `https://${VIRTUAL_DOMAIN}`,
      p: sanitizedPath,
      r: '', // No referrer for extension pages
      sid: FATHOM_SITE_ID,
      qs: JSON.stringify({}),
    });
  },

  /**
   * Track a custom event
   * @param eventName - The name of the event to track
   * @param value - Optional numeric value (e.g., count, BTC bucket)
   * @param pathOverride - Optional virtual pathname (sanitized) for background contexts without a UI route
   */
  async track(eventName: string, value?: number, pathOverride?: string): Promise<void> {
    if (!isExtensionContext()) {
      return;
    }

    // Matches Fathom's official script.js: `trackEvent(name, { _value })` sends JSON `payload`
    // containing `_value` as a non-negative integer.
    const payload = value !== undefined && Number.isFinite(value) && value >= 0
      ? { _value: Math.round(value) }
      : {};

    await sendToFathom({
      name: eventName,
      payload: JSON.stringify(payload),
      p: pathOverride !== undefined ? sanitizePath(pathOverride) : currentSanitizedPath(),
      h: `https://${VIRTUAL_DOMAIN}`,
      r: '',
      sid: FATHOM_SITE_ID,
      qs: JSON.stringify({}),
    });
  },

  /**
   * Identify a user (not supported by Fathom, no-op)
   */
  async identify(): Promise<void> {
    // Fathom doesn't support user identification
  },
};
