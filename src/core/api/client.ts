/**
 * Centralized API Client Configuration
 * Provides a fetch-based client with proper timeouts and error handling
 * Drop-in replacement for axios with compatible API
 */

import { parseJsonLossless } from '@/core/api/losslessJson';
import { clearApiStatus, emitApiStatus, getStatusTypeFromCode } from '@/core/api/status';
import { getCounterpartyApiBase } from '@/core/settings';

/**
 * Response wrapper to match axios response shape
 */
export interface ApiResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
  headers: Headers | Record<string, string>;
}

/**
 * Request configuration options
 */
export interface RequestConfig {
  /** Fetch cache policy for reads that require fresh chain evidence. */
  cache?: RequestCache;
  timeout?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  params?: Record<string, string | number | boolean>;
  retries?: number;
  /**
   * Whether a timed-out request is sent again. Defaults to true. False for requests whose timeout
   * is long and whose server-side work is expensive (compose): a request that ran out a sixty
   * second clock once will usually do so again, and re-sending it only multiplies the wait.
   */
  retryOnTimeout?: boolean;
  /**
   * Whether a 429 or 5xx raises the app-wide API status banner. Defaults to true. False for
   * optional services and for one source among fallbacks: their callers already degrade quietly,
   * and one source's outage is not the wallet's.
   */
  reportStatus?: boolean;
}

/**
 * Custom API error with additional context
 */
export interface ApiError extends Error {
  code: 'TIMEOUT' | 'NETWORK_ERROR' | 'HTTP_ERROR' | 'CANCELLED';
  status?: number;
  response?: {
    data: unknown;
    status: number;
  };
  /** Seconds to wait from Retry-After delay-seconds or its HTTP-date deadline. */
  retryAfter?: number;
  /** Counterparty Core 11.6+ protocol compatibility state from headers or 503 payload. */
  protocolStatus?: string;
  /** Counterparty Core 11.6+ required version when `protocolStatus` reports an upgrade is needed. */
  requiredVersion?: string;
}

/**
 * Create a typed API error
 */
function createApiError(
  message: string,
  code: ApiError['code'],
  options?: {
    status?: number;
    response?: { data: unknown; status: number };
    retryAfter?: number;
    protocolStatus?: string;
    requiredVersion?: string;
  }
): ApiError {
  const error = new Error(message) as ApiError;
  error.code = code;
  error.status = options?.status;
  error.response = options?.response;
  error.retryAfter = options?.retryAfter;
  error.protocolStatus = options?.protocolStatus;
  error.requiredVersion = options?.requiredVersion;
  return error;
}

/**
 * Check if an error is a cancellation error
 */
export function isCancel(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** Valid API error codes for type guard validation */
const API_ERROR_CODES = ['TIMEOUT', 'NETWORK_ERROR', 'HTTP_ERROR', 'CANCELLED'] as const;

/**
 * Check if an error is an API error (similar to axios.isAxiosError)
 * Uses strict validation to avoid false positives from other error types
 */
export function isApiError(error: unknown): error is ApiError {
  if (!(error instanceof Error) || !('code' in error)) {
    return false;
  }
  const code = (error as ApiError).code;
  return typeof code === 'string' && API_ERROR_CODES.includes(code as ApiError['code']);
}

// Default timeout values (in milliseconds)
export const API_TIMEOUTS = {
  DEFAULT: 30000,     // 30 seconds for most requests
  QUICK: 10000,       // 10 seconds for simple lookups
  LONG: 60000,        // 60 seconds for complex operations
  BROADCAST: 45000,   // 45 seconds for transaction broadcasts
} as const;

// URL patterns mapped to timeouts for intelligent timeout selection
const TIMEOUT_PATTERNS = [
  { pattern: /\/utxos?/i, timeout: API_TIMEOUTS.QUICK },         // UTXO lookups - 10s
  { pattern: /\/balance/i, timeout: API_TIMEOUTS.QUICK },        // Balance checks - 10s
  { pattern: /\/broadcast/i, timeout: API_TIMEOUTS.BROADCAST },  // Broadcasting - 45s
  { pattern: /\/compose/i, timeout: API_TIMEOUTS.LONG },         // Composition - 60s
  { pattern: /\/tx\//i, timeout: API_TIMEOUTS.QUICK },           // Transaction lookups - 10s
  { pattern: /\/transactions/i, timeout: API_TIMEOUTS.DEFAULT }, // Transaction lists - 30s
] as const;

/**
 * Get appropriate timeout for a URL automatically
 */
export function getTimeoutForUrl(url: string): number {
  for (const { pattern, timeout } of TIMEOUT_PATTERNS) {
    if (pattern.test(url)) {
      return timeout;
    }
  }
  return API_TIMEOUTS.DEFAULT;
}

// Retry configuration
const RETRY_CONFIG = {
  maxRetries: 3,
  retryDelay: 1000,  // Start with 1 second
  maxRetryDelay: 5000,
  shouldRetry: (error: ApiError, status?: number) => {
    // Don't retry cancellations
    if (error.code === 'CANCELLED') return false;
    // Counterparty Core 11.6+ returns 503 when an unsupported protocol change has activated or
    // compatibility cannot be verified; retrying cannot upgrade the remote node.
    if (isProtocolUpgradeError(status, error.protocolStatus)) {
      return false;
    }
    // Retry on network errors
    if (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') return true;
    // Retry on 5xx server errors
    return status !== undefined && status >= 500 && status < 600;
  }
};

/**
 * Build URL with query params.
 * Throws ApiError with clear message if URL is invalid.
 */
function buildUrl(url: string, params?: Record<string, string | number | boolean>): string {
  if (!params) return url;
  try {
    const urlObj = new URL(url);
    Object.entries(params).forEach(([key, value]) => {
      urlObj.searchParams.append(key, String(value));
    });
    return urlObj.toString();
  } catch {
    throw createApiError(`Invalid URL: ${url}`, 'NETWORK_ERROR');
  }
}

/** Retry-After permits integer delay-seconds or an HTTP-date, not a numeric prefix. */
function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const header = value.trim();
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isFinite(seconds) ? seconds : undefined;
  }
  // All HTTP-date forms begin with a weekday. Avoid Date.parse accepting
  // malformed numeric delays such as "1.5" as a calendar date.
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header)) return undefined;
  const deadline = Date.parse(header);
  return Number.isFinite(deadline) ? Math.max(0, (deadline - now) / 1000) : undefined;
}

const SEMVER_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const PROTOCOL_WARNING_STATES = new Set(['upgrade_pending', 'stale', 'bypassed']);
const loggedProtocolWarnings = new Set<string>();

/** Reset deduplicated protocol compatibility warning logs (intended for tests). */
export function resetProtocolWarningLog(): void {
  loggedProtocolWarnings.clear();
}

function readHeader(
  headers: Headers | Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)?.trim() || undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string') {
      return value.trim() || undefined;
    }
  }
  return undefined;
}

function isProtocolUpgradeError(status?: number, protocolStatus?: string): boolean {
  return status === 503 && (protocolStatus === 'incompatible' || protocolStatus === 'unknown');
}

function formatProtocolUpgradeMessage(
  protocolStatus?: string,
  requiredVersion?: string
): string | undefined {
  if (protocolStatus === 'incompatible') {
    return requiredVersion
      ? `Counterparty node requires upgrade to v${requiredVersion}.`
      : 'Counterparty node requires a protocol upgrade.';
  }
  if (protocolStatus === 'unknown') {
    return 'Counterparty node protocol compatibility could not be verified.';
  }
  return undefined;
}

/**
 * Extract Counterparty Core 11.6+ protocol compatibility metadata from CORS-exposed headers
 * or a 503 JSON error body so incompatible nodes fail fast with an actionable banner.
 */
function parseProtocolUpgradeSignal(
  headers: Headers | Record<string, string> | undefined,
  data: unknown
): { protocolStatus?: string; requiredVersion?: string } {
  const headerStatus = readHeader(headers, 'X-COUNTERPARTY-PROTOCOL-STATUS')?.toLowerCase();
  const headerVersion = readHeader(headers, 'X-COUNTERPARTY-REQUIRED-VERSION');

  let bodyStatus: string | undefined;
  let bodyVersion: string | undefined;
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const ps = record.protocol_status;
    if (ps && typeof ps === 'object') {
      const psRecord = ps as Record<string, unknown>;
      if (typeof psRecord.status === 'string') {
        bodyStatus = psRecord.status.trim().toLowerCase();
      }
      if (typeof psRecord.required_version === 'string') {
        bodyVersion = psRecord.required_version.trim();
      }
    }
    if (!bodyStatus && typeof record.error === 'string') {
      const err = record.error.trim().toLowerCase();
      if (err === 'protocol_upgrade_required') bodyStatus = 'incompatible';
      else if (err === 'protocol_status_unknown') bodyStatus = 'unknown';
    }
  }

  const protocolStatus = headerStatus || bodyStatus || undefined;
  const rawVersion = headerVersion || bodyVersion;
  const requiredVersion = rawVersion && SEMVER_VERSION_RE.test(rawVersion) ? rawVersion : undefined;
  return { protocolStatus, requiredVersion };
}

/**
 * Log a deduplicated console warning once per `(protocolStatus, requiredVersion)` when a primary
 * Counterparty response succeeds with a non-blocking compatibility warning (`upgrade_pending`,
 * `stale`, or `bypassed`). Does not raise a global error banner while the node serves 200s.
 */
function logProtocolStatusWarning(
  headers: Headers | Record<string, string> | undefined,
  data: unknown
): void {
  const { protocolStatus, requiredVersion } = parseProtocolUpgradeSignal(headers, data);
  if (!protocolStatus || !PROTOCOL_WARNING_STATES.has(protocolStatus)) return;

  const dedupeKey = `${protocolStatus}:${requiredVersion ?? ''}`;
  if (loggedProtocolWarnings.has(dedupeKey)) return;
  loggedProtocolWarnings.add(dedupeKey);

  if (protocolStatus === 'upgrade_pending') {
    console.warn(
      requiredVersion
        ? `[API] Counterparty node has a pending protocol upgrade to v${requiredVersion}.`
        : '[API] Counterparty node has a pending protocol upgrade.'
    );
  } else if (protocolStatus === 'stale') {
    console.warn('[API] Counterparty node protocol compatibility data is stale.');
  } else if (protocolStatus === 'bypassed') {
    console.warn('[API] Counterparty node protocol compatibility check is bypassed.');
  }
}

/**
 * Create a timeout-aware fetch with AbortController
 */
async function fetchWithTimeout<T>(
  url: string,
  options: RequestInit & { timeout?: number },
  externalSignal?: AbortSignal
): Promise<ApiResponse<T>> {
  const timeout = options.timeout || API_TIMEOUTS.DEFAULT;

  // Create timeout controller
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), timeout);

  // Combine with external signal if provided
  const combinedSignal = externalSignal
    ? AbortSignal.any([timeoutController.signal, externalSignal])
    : timeoutController.signal;

  try {
    const response = await fetch(url, {
      ...options,
      signal: combinedSignal,
    });

    // Parse response body based on content-type
    const contentType = response.headers.get('content-type');
    let data: T;

    if (contentType?.includes('application/json')) {
      const body = await response.text();
      combinedSignal.throwIfAborted();
      try {
        // Not response.json(): JSON.parse rounds any integer above 2^53-1 while parsing, so a
        // 64-bit Counterparty quantity loses digits before application code sees it and no
        // BigNumber discipline downstream can recover them. Oversized integers arrive as strings,
        // which numeric.ts handles exactly. See losslessJson.ts.
        data = parseJsonLossless<T>(body);
      } catch {
        combinedSignal.throwIfAborted();
        if (!response.ok) {
          // Preserve HTTP error status (e.g. a 502 gateway HTML page mislabeled as JSON) instead
          // of masking it as a transport NETWORK_ERROR.
          data = body as T;
        } else {
          // Wrap JSON parse errors with generic message to avoid leaking response details
          throw createApiError('Failed to parse API response as JSON', 'NETWORK_ERROR');
        }
      }
    } else {
      // For non-JSON responses, return text as-is
      // Callers expecting JSON should check content-type or handle string responses
      const textData = await response.text();
      combinedSignal.throwIfAborted();
      data = textData as T;
    }

    // Check for HTTP errors
    if (!response.ok) {
      const retryAfter = parseRetryAfter(response.headers.get('Retry-After'), Date.now());
      const { protocolStatus, requiredVersion } = parseProtocolUpgradeSignal(response.headers, data);
      const errorMessage = isProtocolUpgradeError(response.status, protocolStatus)
        ? (formatProtocolUpgradeMessage(protocolStatus, requiredVersion)
          ?? `Request failed with status ${response.status}`)
        : `Request failed with status ${response.status}`;
      throw createApiError(
        errorMessage,
        'HTTP_ERROR',
        {
          status: response.status,
          response: { data, status: response.status },
          retryAfter,
          protocolStatus,
          requiredVersion,
        }
      );
    }

    return {
      data,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    };
  } catch (error) {
    // Handle abort/cancellation
    if (combinedSignal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      // Check if it was from external signal (user cancellation) or timeout
      if (externalSignal?.aborted) {
        throw createApiError('Request cancelled', 'CANCELLED');
      }
      throw createApiError(
        `Request timed out after ${timeout}ms. Please check your connection and try again.`,
        'TIMEOUT'
      );
    }

    // Handle network errors
    if (error instanceof TypeError && error.message.includes('fetch')) {
      throw createApiError(
        'Network error. Please check your internet connection.',
        'NETWORK_ERROR'
      );
    }

    // Re-throw API errors as-is
    if (isApiError(error)) {
      throw error;
    }

    // Wrap unknown errors
    throw createApiError(
      error instanceof Error ? error.message : 'Unknown error occurred',
      'NETWORK_ERROR'
    );
  } finally {
    // The deadline covers receipt and parsing of the body, not just headers.
    clearTimeout(timeoutId);
  }
}

/**
 * Retry logic wrapper for API requests.
 * Wraps non-ApiError exceptions to ensure consistent error shape.
 */
export async function withRetry<T>(
  requestFn: () => Promise<T>,
  maxRetries: number = RETRY_CONFIG.maxRetries,
  retryOnTimeout = true
): Promise<T> {
  // Ensure maxRetries is non-negative
  const effectiveMaxRetries = Math.max(0, maxRetries);
  let lastError: ApiError | null = null;
  let delay = RETRY_CONFIG.retryDelay;

  for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
    try {
      return await requestFn();
    } catch (error) {
      // Wrap non-ApiError exceptions to ensure consistent error shape
      if (isApiError(error)) {
        lastError = error;
      } else {
        lastError = createApiError(
          error instanceof Error ? error.message : 'Unknown error occurred',
          'NETWORK_ERROR'
        );
      }

      // Don't retry if it's not retryable
      if (!RETRY_CONFIG.shouldRetry(lastError, lastError.status)
        || (!retryOnTimeout && lastError.code === 'TIMEOUT')) {
        throw lastError;
      }

      // Don't retry after last attempt
      if (attempt === effectiveMaxRetries) {
        break;
      }

      console.warn(`[API] Retry attempt ${attempt + 1}/${effectiveMaxRetries} after ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));

      // Exponential backoff with jitter
      delay = Math.min(
        delay * 2 + Math.random() * 1000,
        RETRY_CONFIG.maxRetryDelay
      );
    }
  }

  // lastError is guaranteed non-null here since loop executed at least once
  throw lastError!;
}

/**
 * Only traffic targeting the configured primary Counterparty backend may raise or clear the
 * app-wide API status banner. Explorer, relay, price, and auxiliary hosts degrade independently
 * and must neither raise a primary-backend outage banner nor clear one while the primary is down.
 */
function isPrimaryCounterpartyUrl(url: string): boolean {
  try {
    return new URL(url).origin === new URL(getCounterpartyApiBase()).origin;
  } catch {
    return false;
  }
}

/**
 * Run a request with retry logic and report global API status only on final outcome:
 * - Report (emit or clear) only for requests targeting the configured primary Counterparty host
 *   that have not opted out via `reportStatus: false`.
 * - Defer banner emission until retries exhaust so transient 5xx attempts that recover
 *   transparently never raise a stale alert.
 * - Clear an active banner when a primary reporting request succeeds again.
 */
async function executeRequest<T>(
  url: string,
  requestFn: () => Promise<ApiResponse<T>>,
  config?: Pick<RequestConfig, 'retries' | 'retryOnTimeout' | 'reportStatus'>
): Promise<ApiResponse<T>> {
  const isPrimary = isPrimaryCounterpartyUrl(url);
  const shouldReport = config?.reportStatus !== false && isPrimary;
  try {
    const response = await withRetry(requestFn, config?.retries, config?.retryOnTimeout);
    if (shouldReport) {
      clearApiStatus();
    }
    if (isPrimary) {
      logProtocolStatusWarning(response.headers, response.data);
    }
    return response;
  } catch (error) {
    if (shouldReport && isApiError(error) && error.status !== undefined) {
      if (isProtocolUpgradeError(error.status, error.protocolStatus)) {
        emitApiStatus({
          type: 'protocol-upgrade',
          statusCode: 503,
          message: formatProtocolUpgradeMessage(error.protocolStatus, error.requiredVersion) ?? error.message,
          requiredVersion: error.requiredVersion,
          protocolStatus: error.protocolStatus,
        });
      } else {
        const statusType = getStatusTypeFromCode(error.status);
        if (statusType) {
          const message = error.status === 429
            ? 'API rate limited. Requests may be slow.'
            : `API error (${error.status}). Some features may be unavailable.`;
          emitApiStatus({
            type: statusType,
            statusCode: error.status,
            message,
            retryAfter: error.retryAfter,
          });
        }
      }
    }
    throw error;
  }
}

/**
 * Unified smart client that automatically selects appropriate timeouts
 * based on URL patterns and provides built-in retry logic
 */
export const apiClient = {
  /**
   * GET request with automatic timeout selection
   */
  async get<T = unknown>(url: string, config?: RequestConfig): Promise<ApiResponse<T>> {
    const timeout = config?.timeout || getTimeoutForUrl(url);
    const fullUrl = buildUrl(url, config?.params);

    return executeRequest(fullUrl, () => fetchWithTimeout<T>(fullUrl, {
      method: 'GET',
      cache: config?.cache,
      headers: config?.headers ? { ...config.headers } : undefined,
      timeout,
    }, config?.signal), config);
  },

  /**
   * POST request with automatic timeout selection
   */
  async post<T = unknown>(url: string, data?: unknown, config?: RequestConfig): Promise<ApiResponse<T>> {
    const timeout = config?.timeout || getTimeoutForUrl(url);
    const fullUrl = buildUrl(url, config?.params);

    // Determine body and content-type
    let body: string | undefined;
    const contentType = config?.headers?.['Content-Type'] || 'application/json';

    if (data !== null && data !== undefined) {
      if (contentType.includes('application/json')) {
        body = JSON.stringify(data);
      } else {
        body = String(data);
      }
    }

    // A Content-Type describes a body. Declaring application/json on a POST that has none (the
    // Counterparty broadcast carries its hex in the query) buys nothing and costs a CORS preflight
    // round trip before every send, so the header goes out only with a body.
    const { 'Content-Type': _declared, ...otherHeaders } = config?.headers ?? {};
    const headers = body === undefined
      ? otherHeaders
      : { 'Content-Type': contentType, ...otherHeaders };

    return executeRequest(fullUrl, () => fetchWithTimeout<T>(fullUrl, {
      method: 'POST',
      headers,
      body,
      timeout,
    }, config?.signal), config);
  },

  /**
   * PUT request with automatic timeout selection
   */
  async put<T = unknown>(url: string, data?: unknown, config?: RequestConfig): Promise<ApiResponse<T>> {
    const timeout = config?.timeout || getTimeoutForUrl(url);
    const fullUrl = buildUrl(url, config?.params);

    // Use explicit null/undefined check to allow falsy values like 0, "", false
    const body = data !== null && data !== undefined ? JSON.stringify(data) : undefined;

    return executeRequest(fullUrl, () => fetchWithTimeout<T>(fullUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...config?.headers,
      },
      body,
      timeout,
    }, config?.signal), config);
  },

  /**
   * DELETE request with automatic timeout selection
   */
  async delete<T = unknown>(url: string, config?: RequestConfig): Promise<ApiResponse<T>> {
    const timeout = config?.timeout || getTimeoutForUrl(url);
    const fullUrl = buildUrl(url, config?.params);

    return executeRequest(fullUrl, () => fetchWithTimeout<T>(fullUrl, {
      method: 'DELETE',
      headers: config?.headers ? { ...config.headers } : undefined,
      timeout,
    }, config?.signal), config);
  },

  /**
   * PATCH request with automatic timeout selection
   */
  async patch<T = unknown>(url: string, data?: unknown, config?: RequestConfig): Promise<ApiResponse<T>> {
    const timeout = config?.timeout || getTimeoutForUrl(url);
    const fullUrl = buildUrl(url, config?.params);

    // Use explicit null/undefined check to allow falsy values like 0, "", false
    const body = data !== null && data !== undefined ? JSON.stringify(data) : undefined;

    return executeRequest(fullUrl, () => fetchWithTimeout<T>(fullUrl, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...config?.headers,
      },
      body,
      timeout,
    }, config?.signal), config);
  },
};
