/**
 * Shared Esplora API failover with per-host sticky cooldowns.
 *
 * Multiple modules query Bitcoin Esplora endpoints (UTXOs, raw transactions, confirmation status).
 * Without shared failover state, an outage, 429, or ISP block on the primary host makes every
 * subsequent request stall for a full timeout before falling back.
 *
 * Security boundary:
 * - `TRUSTED_ESPLORA_BASES` (`mempool.space`, `blockstream.info`) is used for confirmation-status
 *   proofs where a dishonest third-party mirror could falsely report an unconfirmed attach as
 *   confirmed.
 * - `EXTENDED_ESPLORA_BASES` adds `btcscan.org` as a last-resort sequential fallback for UTXO
 *   lists and self-authenticating raw transaction hex (verified against double-SHA256 txid by
 *   callers). Normal traffic never contacts the 3rd mirror unless both primary hosts fail.
 */

import { apiClient, isApiError, isCancel, type RequestConfig } from '@/core/api/client';

/** High-reputation Esplora hosts used for confirmation-status checks. */
export const TRUSTED_ESPLORA_BASES = [
  'https://mempool.space/api',
  'https://blockstream.info/api',
] as const;

/** Extended Esplora hosts adding an independent 3rd mirror for UTXOs and self-verifying raw hex. */
export const EXTENDED_ESPLORA_BASES = [
  'https://mempool.space/api',
  'https://blockstream.info/api',
  'https://btcscan.org/api',
] as const;

/** Tighter timeout while another mirror remains, so failover stays responsive. */
export const ESPLORA_FALLBACK_TIMEOUT_MS = 5_000;

/** Default cooldown applied to a host after a rate limit, 5xx, timeout, or network failure. */
const DEFAULT_HOST_COOLDOWN_MS = 60_000;
const MIN_HOST_COOLDOWN_MS = 1_000;
const MAX_HOST_COOLDOWN_MS = 5 * 60_000;

const hostCooldownUntil = new Map<string, number>();

/** Reset per-host failover cooldown state (used on cache clears and between tests). */
export function resetEsploraHealth(): void {
  hostCooldownUntil.clear();
}

/**
 * Determine how long to cool down a host after an error, or null when the error is a normal
 * client/not-found answer (e.g. HTTP 404) or cancellation that should not penalize the host.
 */
function cooldownDurationMs(error: unknown): number | null {
  if (isCancel(error)) return null;
  if (isApiError(error)) {
    if (error.status === 429) {
      if (typeof error.retryAfter === 'number' && Number.isFinite(error.retryAfter) && error.retryAfter > 0) {
        return Math.min(Math.max(error.retryAfter * 1000, MIN_HOST_COOLDOWN_MS), MAX_HOST_COOLDOWN_MS);
      }
      return DEFAULT_HOST_COOLDOWN_MS;
    }
    // 4xx other than 429 (such as 404 unknown txid) is an informative answer, not a host outage.
    if (error.status !== undefined && error.status >= 400 && error.status < 500) {
      return null;
    }
    return DEFAULT_HOST_COOLDOWN_MS;
  }
  return DEFAULT_HOST_COOLDOWN_MS;
}

/** Mark an Esplora base as temporarily unhealthy when it fails with a transient/outage error. */
export function recordEsploraFailure(base: string, error: unknown, now = Date.now()): void {
  const duration = cooldownDurationMs(error);
  if (duration === null) return;
  hostCooldownUntil.set(base, Math.max(hostCooldownUntil.get(base) ?? 0, now + duration));
}

/** Clear any cooldown on an Esplora base once it answers cleanly. */
export function recordEsploraSuccess(base: string): void {
  hostCooldownUntil.delete(base);
}

/**
 * Order candidate Esplora bases with healthy hosts first (preserving preference order), followed
 * by cooled-down hosts sorted by earliest expiry so all mirrors are still tried if every host is
 * currently in cooldown.
 */
export function orderedEsploraBases(bases: readonly string[], now = Date.now()): string[] {
  const healthy: string[] = [];
  const cooling: Array<{ base: string; until: number }> = [];
  for (const base of bases) {
    const until = hostCooldownUntil.get(base);
    if (until !== undefined && until > now) {
      cooling.push({ base, until });
    } else {
      if (until !== undefined) hostCooldownUntil.delete(base);
      healthy.push(base);
    }
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map(entry => entry.base)];
}

export interface FetchEsploraOptions<T> {
  /** Candidate Esplora API base URLs (e.g. `TRUSTED_ESPLORA_BASES` or `EXTENDED_ESPLORA_BASES`). */
  bases: readonly string[];
  signal?: AbortSignal;
  cache?: RequestCache;
  /** Explicit timeout override for every leg. Defaults to 5s while fallbacks remain. */
  timeout?: number;
  /** Optional response validator; returning false tries the next mirror. */
  validate?: (data: unknown) => data is T;
}

/**
 * Fetch a relative path (e.g. `/tx/${txid}/status`) from Esplora mirrors with sticky failover.
 * Returns the first valid payload, or null when every mirror fails or returns invalid data.
 * Re-throws cancellation errors immediately without cooling down any host.
 */
export async function fetchEsplora<T>(
  path: string,
  options: FetchEsploraOptions<T>,
): Promise<T | null> {
  const ordered = orderedEsploraBases(options.bases);
  for (let index = 0; index < ordered.length; index += 1) {
    const base = ordered[index]!;
    const hasFallback = index < ordered.length - 1;
    const config: RequestConfig = {
      retries: 0,
      reportStatus: false,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cache ? { cache: options.cache } : {}),
      ...(options.timeout !== undefined
        ? { timeout: options.timeout }
        : hasFallback
          ? { timeout: ESPLORA_FALLBACK_TIMEOUT_MS }
          : {}),
    };
    try {
      const response = await apiClient.get<unknown>(`${base}${path}`, config);
      const data = response.data;
      if (options.validate ? !options.validate(data) : data === null || data === undefined) {
        continue;
      }
      recordEsploraSuccess(base);
      return data as T;
    } catch (error) {
      if (isCancel(error)) {
        throw error;
      }
      recordEsploraFailure(base, error);
    }
  }
  return null;
}

export type EsploraProbeResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'not_found' }
  | { status: 'error' };

/**
 * Probe an Esplora path when HTTP 404 carries distinct meaning (e.g. confirming a transaction is
 * affirmatively unknown to the network). Fails over across healthy mirrors on outage/429/5xx,
 * while returning `{ status: 'not_found' }` immediately on an affirmative HTTP 404.
 */
export async function probeEsplora<T>(
  path: string,
  options: FetchEsploraOptions<T>,
): Promise<EsploraProbeResult<T>> {
  const ordered = orderedEsploraBases(options.bases);
  for (let index = 0; index < ordered.length; index += 1) {
    const base = ordered[index]!;
    const hasFallback = index < ordered.length - 1;
    const config: RequestConfig = {
      retries: 0,
      reportStatus: false,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cache ? { cache: options.cache } : {}),
      ...(options.timeout !== undefined
        ? { timeout: options.timeout }
        : hasFallback
          ? { timeout: ESPLORA_FALLBACK_TIMEOUT_MS }
          : {}),
    };
    try {
      const response = await apiClient.get<unknown>(`${base}${path}`, config);
      const data = response.data;
      if (options.validate ? !options.validate(data) : data === null || data === undefined) {
        continue;
      }
      recordEsploraSuccess(base);
      return { status: 'ok', data: data as T };
    } catch (error) {
      if (isCancel(error)) {
        throw error;
      }
      if (isApiError(error) && error.status === 404) {
        recordEsploraSuccess(base);
        return { status: 'not_found' };
      }
      recordEsploraFailure(base, error);
    }
  }
  return { status: 'error' };
}
