import { CacheTTL, TTLCache } from '@/core/api/cache';
import { apiClient } from '@/core/api/client';
import {
  ESPLORA_FALLBACK_TIMEOUT_MS,
  orderedEsploraBases,
  recordEsploraFailure,
  recordEsploraSuccess,
  TRUSTED_ESPLORA_BASES,
} from '@/core/bitcoin/esplora';
import { DataFetchError } from '@/core/errors';
import { maximum, toBigNumber, toNumber } from '@/core/numeric';
import { MAX_FEE_RATE } from '@/core/validation/fee';

export interface FeeRates {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
}

/** Presets are quoted to the two decimals the custom fee input accepts. */
const QUOTED_DECIMALS = 2;
/** And clamped to the same 0.1 sat/vB floor that input enforces. */
const MIN_QUOTED_FEE_RATE = 0.1;

/**
 * External fee APIs are untrusted: reject non-finite values and quotes above the wallet's
 * maximum fee rate so a buggy or compromised source cannot pre-fill an absurd preset or
 * raise provider high-fee warning thresholds.
 */
function isValidQuotedRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value <= MAX_FEE_RATE;
}

/**
 * Brings a source's rate to the precision the wallet quotes.
 *
 * Sources now report sub-sat/vB rates (mempool.space's precise endpoint answers 0.408 where the
 * recommended one rounded to 1), which is the point of using them — but a preset still has to be a
 * value the fee input itself would accept. Rounding is upward so a preset never sits below the
 * estimate it came from.
 */
function quoteRate(rate: number): number {
  const rounded = toBigNumber(rate).decimalPlaces(QUOTED_DECIMALS, 2); // ROUND_CEIL = 2
  return toNumber(maximum(rounded, MIN_QUOTED_FEE_RATE));
}

/**
 * Cache for fee rates to reduce API calls.
 * Fee rates change slowly (~10 min blocks) so 30 second cache is safe.
 */
const feeRateCache = new TTLCache<FeeRates>(CacheTTL.MEDIUM, (rates) => ({ ...rates }));

/** Inflight request for deduplication - prevents duplicate API calls */
let inflightRequest: Promise<FeeRates> | null = null;

/**
 * Fetch fee rates from mempool.space.
 *
 * The precise endpoint rather than the recommended one: same fields, but unrounded, so a quiet
 * mempool reads 0.41 sat/vB instead of the 1 sat/vB the rounded endpoint reports as its floor.
 *
 * Expected response shape (economyFee and minimumFee are also returned, and unused):
 * {
 *   fastestFee: number,
 *   halfHourFee: number,
 *   hourFee: number
 * }
 */
export async function fetchFromMempoolSpace(): Promise<FeeRates> {
  const response = await apiClient.get<Record<string, number>>('https://mempool.space/api/v1/fees/precise', {
    retries: 0,
    reportStatus: false,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
  });
  const data = response.data;
  if (
    !data || typeof data !== 'object' ||
    !isValidQuotedRate(data.fastestFee) ||
    !isValidQuotedRate(data.halfHourFee) ||
    !isValidQuotedRate(data.hourFee)
  ) {
    throw new DataFetchError('Invalid response data format', 'mempool.space', {
      endpoint: '/api/v1/fees/precise',
    });
  }
  return {
    fastestFee: quoteRate(data.fastestFee),
    halfHourFee: quoteRate(data.halfHourFee),
    hourFee: quoteRate(data.hourFee),
  };
}

/**
 * Fetch fee rates from blockstream.info.
 *
 * The API returns an object mapping confirmation targets (in blocks)
 * to fee rates. We extract:
 *   - fastestFee: confirmation within 2 blocks (data["2"])
 *   - halfHourFee: confirmation within 3 blocks (data["3"])
 *   - hourFee: confirmation within 6 blocks (data["6"])
 */
export async function fetchFromBlockstream(): Promise<FeeRates> {
  const response = await apiClient.get<Record<string, number>>('https://blockstream.info/api/fee-estimates', {
    retries: 0,
    reportStatus: false,
    timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
  });
  const data = response.data;
  const fastestFee = data && typeof data === 'object' ? data["2"] : undefined;
  const halfHourFee = data && typeof data === 'object' ? data["3"] : undefined;
  const hourFee = data && typeof data === 'object' ? data["6"] : undefined;
  if (
    !isValidQuotedRate(fastestFee) ||
    !isValidQuotedRate(halfHourFee) ||
    !isValidQuotedRate(hourFee)
  ) {
    throw new DataFetchError('Invalid response data format', 'blockstream.info', {
      endpoint: '/api/fee-estimates',
    });
  }
  return {
    fastestFee: quoteRate(fastestFee),
    halfHourFee: quoteRate(halfHourFee),
    hourFee: quoteRate(hourFee),
  };
}

const FEE_RATE_FETCHERS_BY_BASE: Record<string, () => Promise<FeeRates>> = {
  'https://mempool.space/api': fetchFromMempoolSpace,
  'https://blockstream.info/api': fetchFromBlockstream,
};

/**
 * Internal fetch function with sticky Esplora failover.
 * Prefers healthy mirrors first and cools down failing hosts across requests.
 */
async function fetchFeeRatesWithFallback(): Promise<FeeRates> {
  for (const base of orderedEsploraBases(TRUSTED_ESPLORA_BASES)) {
    const fetcher = FEE_RATE_FETCHERS_BY_BASE[base];
    if (!fetcher) continue;
    try {
      const rates = await fetcher();
      // Check that the returned rates are valid.
      if (
        isValidQuotedRate(rates.fastestFee) &&
        isValidQuotedRate(rates.halfHourFee) &&
        isValidQuotedRate(rates.hourFee)
      ) {
        recordEsploraSuccess(base);
        return rates;
      }
    } catch (error) {
      recordEsploraFailure(base, error);
      console.error(error);
      continue;
    }
  }
  throw new DataFetchError('Unable to fetch fee rates from any source', 'fee-rates');
}

/**
 * Attempts to fetch fee rates from multiple APIs sequentially.
 * Uses a 30-second cache to reduce API calls.
 * Deduplicates concurrent requests - only one API call when multiple callers request simultaneously.
 * If no source returns valid data, an error is thrown.
 *
 * @returns The fee rates object.
 * @throws {DataFetchError} If all sources fail.
 */
export async function getFeeRates(): Promise<FeeRates> {
  // Check cache first (TTLCache.get() returns cloned data or null)
  const cached = feeRateCache.get();
  if (cached !== null) {
    return cached;
  }

  // Deduplicate concurrent requests - share the same promise
  if (inflightRequest !== null) {
    const result = await inflightRequest;
    return { ...result }; // Clone for caller
  }

  // Execute fetch and cache result
  inflightRequest = fetchFeeRatesWithFallback();
  try {
    const rates = await inflightRequest;
    feeRateCache.set(rates);
    return { ...rates }; // Clone for caller
  } finally {
    inflightRequest = null;
  }
}
