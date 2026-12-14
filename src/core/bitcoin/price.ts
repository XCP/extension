import { CacheTTL, KeyedTTLCache } from '@/core/api/cache';
import { apiClient } from '@/core/api/client';
import { DataFetchError } from '@/core/errors';
import { toFiniteNumber } from "@/core/numeric";

/**
 * Supported fiat currencies for price display.
 */
export type FiatCurrency = 'usd' | 'eur' | 'gbp' | 'jpy' | 'cad' | 'aud' | 'cny';

/**
 * Price display unit preference.
 * - 'btc': Show prices in BTC
 * - 'sats': Show prices in satoshis
 * - 'fiat': Show prices in user's preferred fiat currency
 */
export type PriceUnit = 'btc' | 'sats' | 'fiat';

/**
 * Display metadata for each fiat currency.
 */
export interface CurrencyInfo {
  symbol: string;
  name: string;
  decimals: number;
}

/**
 * Currency display information indexed by currency code.
 */
export const CURRENCY_INFO: Record<FiatCurrency, CurrencyInfo> = {
  usd: { symbol: '$', name: 'US Dollar', decimals: 2 },
  eur: { symbol: '€', name: 'Euro', decimals: 2 },
  gbp: { symbol: '£', name: 'British Pound', decimals: 2 },
  jpy: { symbol: '¥', name: 'Japanese Yen', decimals: 0 },
  cad: { symbol: 'C$', name: 'Canadian Dollar', decimals: 2 },
  aud: { symbol: 'A$', name: 'Australian Dollar', decimals: 2 },
  cny: { symbol: '¥', name: 'Chinese Yuan', decimals: 2 },
};

/**
 * All supported fiat currencies as an array (for validation).
 */
export const FIAT_CURRENCIES: FiatCurrency[] = ['usd', 'eur', 'gbp', 'jpy', 'cad', 'aud', 'cny'];

/**
 * All supported price units as an array (for validation).
 */
export const PRICE_UNITS: PriceUnit[] = ['btc', 'sats', 'fiat'];

/**
 * Interface for Bitcoin price data.
 */
export interface PriceData {
  bitcoin: { usd: number };
}

/**
 * Fetches Bitcoin price from Coinbase API.
 * @returns Price data in USD.
 * @throws {DataFetchError} If the API response is invalid.
 */
export async function fetchFromCoinbase(): Promise<PriceData> {
  const response = await apiClient.get<{ data?: { amount?: string } }>("https://api.coinbase.com/v2/prices/spot?currency=USD", { retries: 0, reportStatus: false, timeout: SPOT_SOURCE_TIMEOUT_MS });
  const data = response.data;
  if (!data || !data.data || !data.data.amount) {
    throw new DataFetchError("Invalid response data", "coinbase.com", {
      endpoint: "/v2/prices/spot",
    });
  }
  const usd = toFiniteNumber(data.data.amount);
  if (usd === undefined) {
    throw new DataFetchError("Invalid response data", "coinbase.com", {
      endpoint: "/v2/prices/spot",
    });
  }
  return { bitcoin: { usd } };
}

/**
 * Fetches Bitcoin price from Kraken API.
 * @returns Price data in USD.
 * @throws {DataFetchError} If the API response is invalid.
 */
export async function fetchFromKraken(): Promise<PriceData> {
  const response = await apiClient.get<{ result?: { XXBTZUSD?: { c?: string[] } } }>("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { retries: 0, reportStatus: false, timeout: SPOT_SOURCE_TIMEOUT_MS });
  const data = response.data;
  if (!data.result || !data.result.XXBTZUSD || !data.result.XXBTZUSD.c) {
    throw new DataFetchError("Invalid response data", "kraken.com", {
      endpoint: "/0/public/Ticker",
    });
  }
  const price = toFiniteNumber(data.result.XXBTZUSD.c[0]);
  if (price === undefined) {
    throw new DataFetchError("Invalid response data", "kraken.com", {
      endpoint: "/0/public/Ticker",
    });
  }
  return { bitcoin: { usd: price } };
}

/**
 * Fetches Bitcoin price from Mempool.space API.
 * @returns Price data in USD.
 * @throws {DataFetchError} If the API response is invalid.
 */
export async function fetchFromMempool(): Promise<PriceData> {
  const response = await apiClient.get<{ USD?: number }>("https://mempool.space/api/v1/prices", { retries: 0, reportStatus: false, timeout: SPOT_SOURCE_TIMEOUT_MS });
  const data = response.data;
  if (!data || typeof data.USD !== "number") {
    throw new DataFetchError("Invalid response data", "mempool.space", {
      endpoint: "/api/v1/prices",
    });
  }
  return { bitcoin: { usd: data.USD } };
}

// Ordered list of price fetcher functions
const priceFetchers = [
  fetchFromCoinbase,
  fetchFromKraken,
  fetchFromMempool,
];

/**
 * How long one spot source may take before the next is asked. The sources are tried in order
 * rather than raced, so a source that hangs must not hold the price for the client's default
 * thirty seconds.
 */
const SPOT_SOURCE_TIMEOUT_MS = 5_000;

/** How long a spot quote is reused. A review screen mounts several price consumers at once. */
const SPOT_PRICE_TTL_MS = 60_000;

let spotQuote: { price: number; at: number } | null = null;
let spotInflight: Promise<number | null> | null = null;

function isUsablePrice(price: unknown): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price > 0;
}

async function firstUsablePrice(fetchers: Array<() => Promise<PriceData>>): Promise<number | null> {
  for (const fetcher of fetchers) {
    try {
      const data = await fetcher();
      const price = data.bitcoin?.usd;
      if (isUsablePrice(price)) return price;
    } catch {
      // Try the next source.
    }
  }
  console.error("All BTC price fetchers failed");
  return null;
}

/**
 * Bitcoin price in USD from the first source, in order, that answers with a usable quote.
 *
 * In order rather than raced: racing sent three requests for every quote to use one. Quotes from
 * the default sources are kept for a minute and concurrent callers share one request, so a screen
 * that asks several times costs one round trip. A failure is never cached, and no quote older than
 * the minute is reused when the sources fail.
 * @param fetchers - Price sources in preference order. Custom lists bypass the shared cache.
 * @returns Bitcoin price in USD or null if all fail.
 */
export async function getBtcPrice(
  fetchers: Array<() => Promise<PriceData>> = priceFetchers
): Promise<number | null> {
  if (fetchers !== priceFetchers) return firstUsablePrice(fetchers);

  if (spotQuote && Date.now() - spotQuote.at < SPOT_PRICE_TTL_MS) return spotQuote.price;
  if (spotInflight) return spotInflight;

  const request = firstUsablePrice(fetchers).then((price) => {
    if (price !== null) spotQuote = { price, at: Date.now() };
    return price;
  });
  spotInflight = request;
  try {
    return await request;
  } finally {
    if (spotInflight === request) spotInflight = null;
  }
}

/**
 * Price point for historical data
 */
export interface PricePoint {
  timestamp: number;  // Unix milliseconds
  price: number;      // Fiat units requested by the caller; XCP history is USD
}

/**
 * Time range for historical price data.
 * Limited to 1h/24h due to CoinGecko API rate limits on longer ranges.
 */
export type TimeRange = '1h' | '24h';

/**
 * 24h price statistics
 */
export interface BtcStats {
  price: number;
  change24h: number;
  high24h?: number;
  low24h?: number;
}

/**
 * Maps time range to CoinGecko days parameter
 */
const timeRangeToDays: Record<TimeRange, number> = {
  '1h': 1,
  '24h': 1,
};

/**
 * Maps time range to CoinCap interval parameter
 */
const timeRangeToCoinCapInterval: Record<TimeRange, string> = {
  '1h': 'm5',    // 5 minute intervals
  '24h': 'h1',   // hourly
};

/**
 * Maps time range to milliseconds
 */
const timeRangeToMs: Record<TimeRange, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
};

/**
 * Keyed caches for price data to avoid rate limits.
 * 10 minute TTL to balance freshness vs API rate limits.
 * Clone functions prevent callers from mutating cached data.
 */
const priceHistoryCache = new KeyedTTLCache<string, PricePoint[]>(
  CacheTTL.VERY_LONG,
  (arr) => arr.map((p) => ({ ...p })) // Deep clone array of price points
);
const statsCache = new KeyedTTLCache<string, BtcStats>(
  CacheTTL.VERY_LONG,
  (stats) => ({ ...stats }) // Shallow clone (no nested objects)
);

function getCacheKey(range: TimeRange, currency: FiatCurrency): string {
  return `${range}-${currency}`;
}

/** Inflight requests for deduplication - prevents duplicate API calls */
const inflightHistory = new Map<string, Promise<PricePoint[]>>();
const inflightStats = new Map<string, Promise<BtcStats | null>>();

/**
 * Fetches historical BTC price data from CoinGecko (supports multiple currencies)
 */
async function fetchHistoryFromCoinGecko(range: TimeRange, currency: FiatCurrency): Promise<PricePoint[]> {
  const days = timeRangeToDays[range];
  const url = `https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=${currency}&days=${days}`;

  const response = await apiClient.get<{ prices?: [number, number][] }>(url, { retries: 0, reportStatus: false });
  const data = response.data;
  if (!data.prices || !Array.isArray(data.prices)) {
    throw new DataFetchError("Invalid response data", "coingecko.com", {
      endpoint: "/api/v3/coins/bitcoin/market_chart",
    });
  }

  let prices: PricePoint[] = data.prices
    .map(([timestamp, price]: [number, number]) => ({
      timestamp,
      price,
    }))
    .filter((point) => Number.isFinite(point.timestamp) && isUsablePrice(point.price));

  // For 1h range, filter to last hour only
  if (range === '1h') {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    prices = prices.filter(p => p.timestamp >= oneHourAgo);
  }

  return prices;
}

/**
 * Fetches historical BTC price data from CoinCap (USD only)
 */
async function fetchHistoryFromCoinCap(range: TimeRange): Promise<PricePoint[]> {
  const interval = timeRangeToCoinCapInterval[range];
  const now = Date.now();
  const start = now - timeRangeToMs[range];

  const url = `https://api.coincap.io/v2/assets/bitcoin/history?interval=${interval}&start=${start}&end=${now}`;

  const response = await apiClient.get<{ data?: { time: number; priceUsd: string }[] }>(url, { retries: 0, reportStatus: false });
  const data = response.data;
  if (!data.data || !Array.isArray(data.data)) {
    throw new DataFetchError("Invalid response data", "coincap.io", {
      endpoint: "/v2/assets/bitcoin/history",
    });
  }

  return data.data
    .map((point: { time: number; priceUsd: string }) => ({
      timestamp: point.time,
      price: toFiniteNumber(point.priceUsd),
    }))
    .filter((point): point is PricePoint => Number.isFinite(point.timestamp) && isUsablePrice(point.price));
}

/**
 * Fetches current BTC price from CoinCap (USD only)
 */
async function fetchStatsFromCoinCap(): Promise<BtcStats> {
  const url = 'https://api.coincap.io/v2/assets/bitcoin';

  const response = await apiClient.get<{ data?: { priceUsd: string; changePercent24Hr: string } }>(url, { retries: 0, reportStatus: false });
  const data = response.data;
  if (!data.data || !data.data.priceUsd) {
    throw new DataFetchError("Invalid response data", "coincap.io", {
      endpoint: "/v2/assets/bitcoin",
    });
  }

  const price = toFiniteNumber(data.data.priceUsd);
  if (!isUsablePrice(price)) {
    throw new DataFetchError("Invalid response data", "coincap.io", {
      endpoint: "/v2/assets/bitcoin",
    });
  }

  return {
    price,
    change24h: toFiniteNumber(data.data.changePercent24Hr) ?? 0,
  };
}

/**
 * Fetches historical BTC price data with fallback sources
 * @param range - Time range for historical data
 * @param currency - Fiat currency for prices (default: usd)
 * @returns Array of price points
 */
export async function getBtcPriceHistory(
  range: TimeRange,
  currency: FiatCurrency = 'usd',
  forceRefresh = false,
): Promise<PricePoint[]> {
  const cacheKey = getCacheKey(range, currency);

  // Return cached data if still valid (unless caller explicitly requested a refresh)
  if (!forceRefresh) {
    const cached = priceHistoryCache.get(cacheKey);
    if (cached !== null) {
      console.log(`[BTC Price] Using cached ${range} data for ${currency}`);
      return cached;
    }

    // Deduplicate concurrent requests - share the same promise
    const inflight = inflightHistory.get(cacheKey);
    if (inflight) {
      console.log(`[BTC Price] Joining inflight request for ${cacheKey}`);
      return inflight;
    }
  }

  console.log(`[BTC Price] Fetching ${range} data for ${currency}`);

  // Create and track the fetch promise
  const fetchPromise = (async (): Promise<PricePoint[]> => {
    // Try CoinGecko first
    try {
      const prices = await fetchHistoryFromCoinGecko(range, currency);
      console.log(`[BTC Price] CoinGecko returned ${prices.length} data points`);
      priceHistoryCache.set(cacheKey, prices);
      return prices;
    } catch (geckoError) {
      console.warn('[BTC Price] CoinGecko failed:', geckoError);

      // Try CoinCap as fallback (USD only)
      if (currency === 'usd') {
        try {
          console.log('[BTC Price] Trying CoinCap fallback...');
          const prices = await fetchHistoryFromCoinCap(range);
          console.log(`[BTC Price] CoinCap returned ${prices.length} data points`);
          priceHistoryCache.set(cacheKey, prices);
          return prices;
        } catch (capError) {
          console.warn('[BTC Price] CoinCap fallback failed:', capError);
        }
      }

      // Return stale cache if available (for stale-while-revalidate pattern)
      const staleData = priceHistoryCache.getStale(cacheKey);
      if (staleData !== null) {
        console.log('[BTC Price] Using stale cache');
        return staleData;
      }

      throw geckoError;
    }
  })();

  inflightHistory.set(cacheKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inflightHistory.get(cacheKey) === fetchPromise) {
      inflightHistory.delete(cacheKey);
    }
  }
}

/**
 * Fetches current BTC price with 24h statistics with fallback sources.
 * Cached current quotes are usable only within the 10 minute TTL. Expired
 * statistics cannot be reused as spot prices or cross-currency conversion rates.
 * @param currency - Fiat currency for prices (default: usd)
 * @param forceRefresh - Bypass fresh cache to request a live quote
 * @returns Fresh BTC stats including price and change percentage, or null if unavailable
 */
export async function getBtc24hStats(
  currency: FiatCurrency = 'usd',
  forceRefresh = false,
): Promise<BtcStats | null> {
  const cacheKey = `stats-${currency}`;

  // Return cached data if still valid (unless caller explicitly requested a refresh)
  if (!forceRefresh) {
    const cached = statsCache.get(cacheKey);
    if (cached !== null) {
      console.log(`[BTC Price] Using cached stats for ${currency}`);
      return cached;
    }

    // Deduplicate concurrent requests - share the same promise
    const inflight = inflightStats.get(cacheKey);
    if (inflight) {
      console.log(`[BTC Price] Joining inflight stats request for ${cacheKey}`);
      return inflight;
    }
  }

  // Create and track the fetch promise
  const fetchPromise = (async (): Promise<BtcStats | null> => {
    // Try CoinGecko first
    try {
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=${currency}&include_24hr_change=true`;
      const response = await apiClient.get<{ bitcoin?: Record<string, number> }>(url, { retries: 0, reportStatus: false });
      const data = response.data;
      if (!data.bitcoin) {
        throw new DataFetchError("Invalid response data", "coingecko.com", {
          endpoint: "/api/v3/simple/price",
        });
      }

      const price = data.bitcoin[currency];
      const change24h = data.bitcoin[`${currency}_24h_change`];
      if (!isUsablePrice(price) || typeof change24h !== 'number' || !Number.isFinite(change24h)) {
        // Fall through to the CoinCap fallback instead of caching undefineds
        throw new DataFetchError("Invalid response data", "coingecko.com", {
          endpoint: "/api/v3/simple/price",
        });
      }
      const stats: BtcStats = { price, change24h };

      statsCache.set(cacheKey, stats);
      return stats;
    } catch (geckoError) {
      console.warn('[BTC Price] CoinGecko stats failed:', geckoError);

      // Try CoinCap as fallback (USD only)
      if (currency === 'usd') {
        try {
          console.log('[BTC Price] Trying CoinCap stats fallback...');
          const stats = await fetchStatsFromCoinCap();
          statsCache.set(cacheKey, stats);
          return stats;
        } catch (capError) {
          console.warn('[BTC Price] CoinCap stats fallback failed:', capError);
        }
      }

      // History has a separate fallback policy. A failed current quote must not
      // revive an expired price and mix it with fresh quotes to derive fiat FX.
      return null;
    }
  })();

  inflightStats.set(cacheKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inflightStats.get(cacheKey) === fetchPromise) {
      inflightStats.delete(cacheKey);
    }
  }
}
