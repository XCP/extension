import { serializeRawInteger } from "@/core/amount-contract/amounts";
/**
 * Counterparty API Client
 *
 * Provides typed functions for interacting with the Counterparty REST API.
 * All functions handle pagination, error handling, and response normalization.
 *
 * @see https://counterpartycore.docs.apiary.io/ for API documentation
 */

import { apiClient } from '@/core/api/client';
import {
  clearSharedApiCache,
  clearSharedApiCacheMatching,
  DEFAULT_API_CACHE_TTL_MS,
  getCachedApiValue,
  METADATA_CACHE_TTL_MS,
  setCachedApiValue,
} from '@/core/counterparty/apiCache';
import { collectPages } from '@/core/counterparty/pagination';
import { type RateLimitRefusal, RequestGate, type RequestGateRunOptions } from '@/core/counterparty/requestGate';
import { CounterpartyApiError } from '@/core/errors';
import { asBaseUnits, asDisplayUnits, type BaseUnits, type DisplayUnits, toBigNumber } from '@/core/numeric';
import { getActiveSettings } from '@/core/settings';

// =============================================================================
// CONSTANTS
// =============================================================================

const DEFAULT_LIMIT = 10;
const CACHE_TTL_MS = DEFAULT_API_CACHE_TTL_MS;
/** Medium TTL for low-churn existence probes like the Home UTXO-tab check. */
const UTXO_PROBE_CACHE_TTL_MS = 5 * 60_000; // 5 minutes

// =============================================================================
// PACE
// =============================================================================

/**
 * Every Counterparty read goes through one gate, so a screen that asks ten questions at once is
 * answered a few at a time, and a node that says 429 is obeyed by everyone until its Retry-After
 * passes. See `requestGate.ts` for why.
 */
const requestGate = new RequestGate({ maxServerCooldownMs: 60_000 });

/** A 429 from the API client, with the wait the node asked for when it said. */
function rateLimitRefusal(error: unknown): RateLimitRefusal | null {
  if (!error || typeof error !== 'object') return null;
  const { status, retryAfter } = error as { status?: unknown; retryAfter?: unknown };
  if (status !== 429) return null;
  return {
    retryAfterMs: typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
  };
}

/**
 * Send one Counterparty request that does not go through `cpApiGet` — compose, decode, unpack,
 * broadcast, raw-transaction lookups — under the same gate, so it is paced with every other
 * request to the node and a 429 is waited out and sent again instead of surfacing as a failure.
 * The request function is the whole request: this adds no caching and no error translation.
 */
export function runCounterpartyRequest<T>(
  request: () => Promise<T>,
  options: RequestGateRunOptions = {},
): Promise<T> {
  return requestGate.run(request, rateLimitRefusal, options);
}

/**
 * Generate a cache key from URL and params.
 * Params are sorted for consistent keys regardless of object property order.
 */
function getCacheKey(url: string, params?: Record<string, string | number | boolean>): string {
  if (!params || Object.keys(params).length === 0) return url;
  // Values are encoded so a value containing & or = cannot forge a separator. Without it
  // { cursor: '1&limit=2' } and { cursor: '1', limit: '2' } produce the same key, and whichever
  // ran first has its response served to the other. Cursors come from the API, so their contents
  // are not ours to assume.
  const sortedParams = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${url}?${sortedParams}`;
}

/**
 * Choose a cache TTL suited to how quickly the endpoint's response can change.
 * Manual refreshes and broadcasts still clear matching entries immediately.
 */
function getCacheTtlMs(path: string, params?: Record<string, string | number | boolean>): number {
  // Single-asset metadata (/v2/assets/<asset>) rarely changes (divisibility and longname are immutable).
  if (/^\/v2\/assets\/[^/]+$/.test(path)) {
    return METADATA_CACHE_TTL_MS;
  }
  // Confirmed transaction lookup by hash (/v2/transactions/<64-hex>).
  if (/^\/v2\/transactions\/[0-9a-f]{64}$/i.test(path)) {
    return METADATA_CACHE_TTL_MS;
  }
  // Home UTXO-tab existence probe (`type=utxo&limit=1`) runs on every popup open and address switch.
  if (/^\/v2\/addresses\/[^/]+\/balances$/.test(path) && params?.type === 'utxo' && params?.limit === 1) {
    return UTXO_PROBE_CACHE_TTL_MS;
  }
  return CACHE_TTL_MS;
}

/**
 * Whether an endpoint's responses should persist across popup/sidepanel opens in session storage.
 * High-frequency, low-churn reads (single-asset metadata, confirmed transactions, per-address
 * balances including the UTXO-tab probe) persist; live market/fairminter/mempool feeds stay
 * in-memory only so reopening the popup always reflects fresh market state.
 */
function shouldPersistInSession(path: string): boolean {
  return (
    /^\/v2\/assets\/[^/]+$/.test(path)
    || /^\/v2\/transactions\/[0-9a-f]{64}$/i.test(path)
    || /^\/v2\/addresses\/[^/]+\/balances$/.test(path)
  );
}

function setInCache<T>(key: string, data: T, ttlMs: number = CACHE_TTL_MS, persist = true): void {
  setCachedApiValue(key, data, ttlMs, { persist });
}

/**
 * The reads that have been sent and not yet answered, by cache key.
 *
 * The response cache above can only collapse a repeat once the first answer is
 * back. It does nothing for the case that actually produces a 429 storm: a
 * screen mounting and asking the same question several times in the same tick.
 * Every one of those misses the empty cache and every one goes to the node.
 *
 * That is not hypothetical here. The refusals that started this work were
 * seventy-odd 429s for a single URL — `/v2/addresses/mempool` for one address
 * with one event filter — which is one question asked many times at once, not
 * many questions. `fetchMempoolLedgerEvents` even documents the intent:
 * "several parts of a screen ask this at once ... collapsing those into one
 * call matters more than a few seconds of freshness." The cache could not
 * deliver that. This does.
 *
 * The entry is dropped as soon as the request settles, so this shares work
 * rather than storing it: a caller never receives an answer older than one it
 * would have fetched itself, and a failure is never remembered. How long an
 * answer stays good remains the response cache's business.
 *
 * `skipCache` callers join too, and should. Asking to skip the cache means
 * "not a stored answer from up to a minute ago", not "open a second socket
 * alongside the identical request already in the air".
 */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Clear the API cache. Call after mutations (send, create order, etc.)
 * to ensure fresh data on next read.
 */
export function clearApiCache(): void {
  clearSharedApiCache();
  // A read already on its way was sent before the mutation, so its answer will
  // not contain it. Dropping the entry does not cancel that request — its own
  // caller still gets it — but it stops anyone who asks next from joining an
  // answer that predates the thing they are refreshing to see.
  inFlight.clear();
}

/**
 * Clear cache entries matching a pattern (e.g., for a specific address).
 */
export function clearApiCacheMatching(pattern: string): void {
  clearSharedApiCacheMatching(pattern);
  // Same reasoning as clearApiCache, narrowed to the keys being invalidated.
  for (const key of inFlight.keys()) {
    if (key.includes(pattern)) {
      inFlight.delete(key);
    }
  }
}

export const OrderStatus = {
  OPEN: 'open',
  COMPLETED: 'completed',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;
export type OrderStatusType = (typeof OrderStatus)[keyof typeof OrderStatus];

// =============================================================================
// TYPES - Generic
// =============================================================================

/**
 * An integer field the API may return above JavaScript's safe range.
 *
 * Counterparty quantities are unsigned 64-bit. Values above 2^53-1 arrive as strings so that no
 * digits are lost in parsing (see core/api/losslessJson.ts); smaller ones stay numbers. Pass these
 * to numeric.ts — toBigNumber and fromSatoshis accept either and are exact with both — rather than
 * doing arithmetic on them directly, where a string would concatenate instead of add.
 */
export type ApiQuantity = BaseUnits;

export interface PaginatedResponse<T> {
  result: T[];
  result_count: number;
  next_cursor?: string | number | null;
}

export interface PaginationOptions {
  limit?: number;
  offset?: number;
  verbose?: boolean;
}

// =============================================================================
// TYPES - Assets & Balances
// =============================================================================

export interface AssetInfo {
  asset: string;
  asset_longname: string | null;
  description?: string;
  issuer?: string;
  owner?: string;
  divisible: boolean;
  locked: boolean;
  description_locked?: boolean;
  supply?: string | number;
  supply_normalized: DisplayUnits;
  fair_minting?: boolean;
  first_issuance_block_index?: number;
  last_issuance_block_index?: number;
  first_issuance_block_time?: number;
  last_issuance_block_time?: number;
}

export interface TokenBalance {
  asset: string;
  asset_info?: {
    asset_longname: string | null;
    description: string;
    issuer: string;
    divisible: boolean;
    locked: boolean;
    supply?: number | string;
  };
  quantity?: ApiQuantity;
  quantity_normalized: DisplayUnits;
  address?: string | null;
  utxo?: string | null;
  utxo_address?: string | null;
}

export interface UtxoBalance extends TokenBalance {
  utxo: string;
  utxo_address: string;
}

export interface OwnedAsset {
  asset: string;
  asset_longname: string | null;
  supply_normalized: DisplayUnits;
  description: string;
  locked: boolean;
  /** Description frozen — core refuses any later issuance that carries a description. */
  description_locked?: boolean;
}

/**
 * One row of an asset's issuance history.
 *
 * The most recent valid row is the asset's live state as counterparty-core sees it:
 * `issuance.validate` reads `fair_minting`, `description_locked`, `locked` and `issuer` off
 * exactly this record (`last_issuance`), and core keeps it current by *appending* rows rather
 * than mutating the asset — closing a fairminter, for instance, writes a fresh issuance with
 * `fair_minting: false` and any `lock_quantity`/`lock_description` the sale asked for
 * (`messages/fairminter.py`, `close_fairminter`).
 */
export interface AssetIssuance {
  tx_hash: string;
  block_index: number;
  asset: string;
  asset_longname: string | null;
  quantity: ApiQuantity;
  quantity_normalized: DisplayUnits;
  divisible: boolean;
  source: string;
  /** The owner as of this issuance — a transfer records the destination here. */
  issuer: string;
  transfer: boolean;
  description: string;
  /** Supply frozen. Sticky: once any issuance sets it, the asset stays locked. */
  locked: boolean;
  /** Description frozen — core refuses any later issuance that carries a description. */
  description_locked?: boolean;
  /** A fairminter is open or pending on this asset; every reissuance is refused while set. */
  fair_minting?: boolean;
  reset: boolean;
  status?: string;
  asset_events?: string;
  block_time?: number;
}

// =============================================================================
// TYPES - Orders & Trading
// =============================================================================

export interface Order {
  tx_hash: string;
  block_time: number;
  give_asset: string;
  get_asset: string;
  /**
   * Present on verbose responses. A subasset's `give_asset`/`get_asset` is its numeric name
   * (A123…); the PARENT.child the user knows lives in `asset_longname` here, and displays must
   * prefer it — an order list showing A95428956661682177 names nothing anyone typed. The shapes
   * are the ones OrderDetails always declared, hoisted so plain order lists get them too.
   */
  give_asset_info?: {
    divisible: boolean;
    asset_longname: string | null;
    description: string;
    locked: boolean;
    issuer: string | null;
  };
  get_asset_info?: {
    asset_longname: string | null;
    description: string;
    issuer: string;
    divisible: boolean;
    locked: boolean;
  };
  give_quantity_normalized: DisplayUnits;
  get_quantity_normalized: DisplayUnits;
  give_remaining_normalized: DisplayUnits;
  get_remaining_normalized: DisplayUnits;
  status: string;
  expire_index: number;
  market_price_normalized?: DisplayUnits;
}

export interface OrderDetails extends Order {
  source: string;
  give_quantity: ApiQuantity;
  get_quantity: ApiQuantity;
  fee_required: number;
  fee_provided: number;
  fee_required_remaining: number;
  fee_provided_remaining: number;
  give_price: number;
  get_price: number;
  confirmed: boolean;
  give_price_normalized?: DisplayUnits;
  get_price_normalized?: DisplayUnits;
  fee_provided_normalized?: DisplayUnits;
  fee_required_normalized?: DisplayUnits;
  fee_required_remaining_normalized?: DisplayUnits;
  fee_provided_remaining_normalized?: DisplayUnits;
}

export interface OrderMatch {
  id: string;
  tx0_hash: string;
  tx0_index: number;
  tx0_address: string;
  tx1_hash: string;
  tx1_index: number;
  tx1_address: string;
  forward_asset: string;
  forward_quantity: number;
  forward_quantity_normalized: DisplayUnits;
  backward_asset: string;
  backward_quantity: number;
  backward_quantity_normalized: DisplayUnits;
  tx0_block_index: number;
  tx1_block_index: number;
  block_index: number;
  block_time: number;
  match_expire_index: number;
  fee_paid: number;
  fee_paid_normalized: DisplayUnits;
  status: string;
  confirmed?: boolean;
  market_price_normalized?: DisplayUnits;
}

// =============================================================================
// TYPES - AMM Pools
// =============================================================================

export interface Pool {
  tx_hash?: string;
  tx_index?: number;
  block_index?: number;
  block_time?: number;
  source?: string;
  asset_a: string;
  asset_b: string;
  reserve_a: number;
  reserve_b: number;
  lp_asset: string;
  status?: string;
  reserve_a_normalized?: DisplayUnits;
  reserve_b_normalized?: DisplayUnits;
  confirmed?: boolean;
  [key: string]: unknown;
}

export interface PoolPosition extends Pool {
  quantity: ApiQuantity;
  quantity_normalized?: DisplayUnits;
}

export interface PoolQuote {
  estimated_output?: number;
  pool_output?: number;
  book_output?: number;
  book_orders_matched?: number;
  give_remaining?: ApiQuantity;
  effective_price?: number;
  price_impact?: number;
  pool_exists?: boolean;
  fee_bps?: number;
  fee_amount?: number;
  message?: string;
  [key: string]: unknown;
}

export interface PoolDepositQuote {
  first_deposit: boolean;
  asset_a?: string;
  asset_b?: string;
  quantity_a_required?: number | null;
  quantity_b_required?: number | null;
  quantity_minted_estimate?: number | null;
  message?: string;
  [key: string]: unknown;
}

export interface PoolWithdrawQuote {
  pool_exists: boolean;
  asset_a?: string;
  asset_b?: string;
  quantity?: ApiQuantity;
  supply?: ApiQuantity;
  quantity_a_estimate?: number;
  quantity_b_estimate?: number;
  reserve_a?: number;
  reserve_b?: number;
  message?: string;
  [key: string]: unknown;
}

// =============================================================================
// TYPES - Dispensers
// =============================================================================

export interface Dispenser {
  tx_hash: string;
  source: string;
  asset: string;
  oracle_address?: string | null;
  status: number;
  give_remaining: ApiQuantity;
  give_remaining_normalized: DisplayUnits;
  asset_info?: {
    asset_longname: string | null;
    description: string;
    issuer: string | null;
    divisible: boolean;
    locked: boolean;
  };
}

export interface DispenserDetails extends Dispenser {
  /** Opening transaction index; block_index can change after a refill or dispense. */
  tx_index?: number;
  give_quantity: ApiQuantity;
  give_quantity_normalized: DisplayUnits;
  satoshirate: ApiQuantity;
  satoshirate_normalized: DisplayUnits;
  escrow_quantity: ApiQuantity;
  escrow_quantity_normalized: DisplayUnits;
  block_index: number;
  block_time: number;
  confirmed?: boolean;
  price: ApiQuantity;
  satoshi_price: number;
}

export interface Dispense {
  tx_hash: string;
  tx_index: number;
  block_index: number | null;
  block_time: number;
  source: string;
  destination: string;
  asset: string;
  dispense_quantity: number;
  dispense_quantity_normalized: DisplayUnits;
  dispenser_tx_hash: string;
  btc_amount: number;
  btc_amount_normalized: DisplayUnits;
  confirmed?: boolean;
}

// =============================================================================
// TYPES - Transactions
// =============================================================================

export interface Transaction {
  tx_hash: string;
  tx_index?: number;
  block_index: number;
  block_time: number;
  block_hash?: string;
  source: string;
  destination: string;
  type?: string;
  status?: string;
  transaction_type?: string;
  btc_amount?: number;
  btc_amount_normalized?: DisplayUnits;
  fee?: number;
  data: Record<string, any>;
  supported: boolean;
  confirmed?: boolean;
  unpacked_data: {
    message_type: string;
    message_type_id?: number;
    message_data?: any;
    params?: any;
  };
  events?: Array<{
    event_index: number;
    event: string;
    params: any;
    tx_hash: string;
    block_index: number;
    block_time: number;
  }>;
}

// =============================================================================
// TYPES - Dividends
// =============================================================================

export interface Dividend {
  tx_hash: string;
  block_index: number;
  block_time: number;
  source: string;
  asset: string;
  dividend_asset: string;
  quantity_per_unit: ApiQuantity;
  quantity_per_unit_normalized: DisplayUnits;
  total_distributed: number;
  total_distributed_normalized: DisplayUnits;
  fee_paid: number;
  fee_paid_normalized: DisplayUnits;
  status?: string;
  confirmed?: boolean;
}

// =============================================================================
// TYPES - Server
// =============================================================================

export interface ServerInfo {
  server_ready: boolean;
  network: 'mainnet' | 'testnet' | 'regtest';
  version: string;
  backend_height: number;
  counterparty_height: number;
  documentation: string;
  routes: string;
  blueprint: string;
}

// =============================================================================
// INTERNAL HELPERS
// =============================================================================

async function getApiBase(): Promise<string> {
  const settings = getActiveSettings();
  return settings.counterpartyApiBase;
}

/**
 * URL-encodes a path segment for safe URL construction.
 */
function encodePath(segment: string): string {
  return encodeURIComponent(segment);
}

/**
 * Generic API GET helper with proper error handling and caching.
 * Uses unknown instead of any for type safety.
 *
 * @param path - API path (e.g., '/v2/addresses/...')
 * @param params - Query parameters
 * @param options - Options including skipCache to bypass caching
 */
async function cpApiGet<T = unknown>(
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
  options?: { skipCache?: boolean; priority?: boolean }
): Promise<T> {
  const base = await getApiBase();
  const url = `${base}${path}`;

  // Filter out undefined values from params
  const filteredParams = params
    ? Object.fromEntries(
        Object.entries(params).filter(([, v]) => v !== undefined)
      ) as Record<string, string | number | boolean>
    : undefined;

  // Check cache first (unless explicitly skipped)
  const cacheKey = getCacheKey(url, filteredParams);
  const ttlMs = getCacheTtlMs(path, filteredParams);
  const persist = shouldPersistInSession(path);
  if (!options?.skipCache) {
    const cached = await getCachedApiValue<T>(cacheKey, { persist });
    if (cached !== null) {
      return cached;
    }
  }

  // Join a request for the same thing that is already on its way, rather than
  // opening a second one beside it.
  const running = inFlight.get(cacheKey) as Promise<T> | undefined;
  if (running) return running;

  const started = (async () => {
    const response = await requestGate.run(
      // One retry, not the client's three. The retry holds a gate slot while it backs off, and a
      // read that failed twice is better reported than queued ahead of everything behind it.
      () => apiClient.get<T | { error: string }>(url, { params: filteredParams, retries: 1 }),
      rateLimitRefusal,
      options?.priority ? { priority: true } : undefined,
    );

    if (response.data && typeof response.data === 'object' && 'error' in response.data) {
      throw new CounterpartyApiError(
        (response.data as { error: string }).error,
        path,
        { statusCode: response.status }
      );
    }

    return response.data as T;
  })().catch((error: unknown) => {
    // Normalize inside the shared promise so joined callers receive the same
    // error type and status (including the 404 used by new-asset issuance).
    if (error instanceof CounterpartyApiError) throw error;

    // Handle errors with response data
    const err = error as { response?: { data?: { error?: string }; status?: number }; message?: string };
    if (err.response?.data?.error) {
      throw new CounterpartyApiError(err.response.data.error, path, {
        statusCode: err.response.status,
        cause: error instanceof Error ? error : undefined,
      });
    }

    const message = error instanceof Error ? error.message : 'API request failed';
    throw new CounterpartyApiError(message, path, {
      cause: error instanceof Error ? error : undefined,
    });
  });

  inFlight.set(cacheKey, started);

  try {
    const data = await started;
    // Invalidation revokes ownership of this key. An older response may still
    // reach its original caller, but cannot repopulate or overwrite the cache.
    if (inFlight.get(cacheKey) === started) setInCache(cacheKey, data, ttlMs, persist);
    return data;
  } finally {
    // Only clear our own entry: a later caller may already have started the
    // next request under the same key.
    if (inFlight.get(cacheKey) === started) inFlight.delete(cacheKey);
  }
}

/** Complete reads share the same pacing, lossless JSON, and cache as single pages. */
function cpApiGetAll<T>(
  path: string,
  params: Record<string, string | number | boolean>,
  options: { skipCache?: boolean; cursorOnly?: boolean; priority?: boolean } = {}
): Promise<PaginatedResponse<T>> {
  return collectPages<T>(
    page => cpApiGet<PaginatedResponse<T>>(path, { ...params, ...page }, options),
    { cursorOnly: options.cursorOnly }
  );
}

// =============================================================================
// API - Balances & Assets
// =============================================================================

/**
 * Fetch one page of token balances for an address.
 * @param address - Bitcoin address to query
 * @param options - Pagination, sorting, and type filter options
 * @returns Array of token balances with asset info
 */
export async function fetchTokenBalances(
  address: string,
  options: PaginationOptions & { sort?: string; type?: 'all' | 'utxo' | 'address' } = {}
): Promise<TokenBalance[]> {
  return (await fetchTokenBalancesPage(address, options)).result;
}

/**
 * One page of token balances with the node's total row count, so a caller can tell a complete
 * list (and therefore that an asset missing from it has no balance) from a first page.
 * `result_count` is null when the node did not report a usable count.
 */
export async function fetchTokenBalancesPage(
  address: string,
  options: PaginationOptions & { sort?: string; type?: 'all' | 'utxo' | 'address' } = {}
): Promise<{ result: TokenBalance[]; result_count: number | null }> {
  const data = await cpApiGet<PaginatedResponse<TokenBalance>>(
    `/v2/addresses/${encodePath(address)}/balances`,
    {
      verbose: options.verbose ?? true,
      limit: options.limit ?? DEFAULT_LIMIT,
      offset: options.offset ?? 0,
      ...(options.sort && { sort: options.sort }),
      ...(options.type && { type: options.type }),
    }
  );
  const count = data.result_count;
  return {
    result: data.result ?? [],
    result_count: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
  };
}

/** The row `fetchTokenBalance` answers with when the address holds none of the asset. */
export function emptyTokenBalance(asset: string): TokenBalance {
  return {
    asset,
    quantity: asBaseUnits(0),
    quantity_normalized: asDisplayUnits('0'),
    asset_info: { asset_longname: null, description: '', issuer: '', divisible: true, locked: false },
  };
}

/**
 * Fetch balance for a specific token at an address.
 * @param address - Bitcoin address to query
 * @param asset - Asset name (e.g., 'XCP', 'PEPECASH')
 * @param options - Options for excluding UTXOs and verbosity
 * @returns Token balance with aggregated quantity
 */
export async function fetchTokenBalance(
  address: string,
  asset: string,
  options: { type?: 'all' | 'utxo' | 'address'; verbose?: boolean } = {}
): Promise<TokenBalance> {
  const data = await cpApiGetAll<TokenBalance>(
    `/v2/addresses/${encodePath(address)}/balances/${encodePath(asset)}`,
    {
      verbose: options.verbose ?? true,
      ...(options.type && { type: options.type }),
    }
  );

  const emptyBalance = emptyTokenBalance(asset);

  if (!data.result?.length) return emptyBalance;

  const balances = data.result;
  if (!balances.length) return emptyBalance;

  return {
    asset,
    // Summed as BigNumber and kept as a string: these are 64-bit asset quantities, and adding
    // them as doubles loses digits for exactly the large balances where the total matters most.
    quantity: asBaseUnits(
      balances
        .reduce((sum, b) => sum.plus(toBigNumber(b.quantity ?? 0)), toBigNumber(0))
        .toFixed(0)
    ),
    quantity_normalized: asDisplayUnits(
      balances
        .reduce((sum, b) => sum.plus(toBigNumber(b.quantity_normalized)), toBigNumber(0))
        .toString()
    ),
    asset_info: balances[0]!.asset_info,
  };
}

/**
 * Fetch UTXO-attached balances for a specific token.
 * @param address - Bitcoin address to query
 * @param asset - Asset name
 * @param options - Verbosity options
 * @returns Array of UTXO-attached token balances
 */
export async function fetchTokenUtxos(
  address: string,
  asset: string,
  options: { verbose?: boolean } = {}
): Promise<TokenBalance[]> {
  const data = await cpApiGetAll<TokenBalance>(
    `/v2/addresses/${encodePath(address)}/balances/${encodePath(asset)}`,
    { verbose: options.verbose ?? true, type: 'utxo' }
  );
  return (data.result ?? []).filter((b) => !!b.utxo);
}

/**
 * The asset's most recent valid issuance — the record core validates against.
 *
 * `/v2/assets/{asset}` cannot answer this: its `assets_info` projection carries no `fair_minting`
 * column at all, so that flag reads `undefined` for every asset including ones actively minting.
 * The issuances endpoint already filters to `status: "valid"` and returns newest first, so one row
 * is the whole answer.
 *
 * Returns null when the asset has no issuance history or the lookup fails — an unknown state, not
 * a negative one.
 */
export async function fetchAssetLatestIssuance(asset: string): Promise<AssetIssuance | null> {
  const data = await cpApiGet<PaginatedResponse<AssetIssuance>>(
    `/v2/assets/${encodePath(asset)}/issuances`,
    { verbose: true, limit: 1, offset: 0 }
  );
  return data.result?.[0] ?? null;
}

/**
 * Fetch detailed information about an asset.
 * @param asset - Asset name to query
 * @param options - Verbosity options
 * @returns Asset details or null if not found
 */
export async function fetchAssetDetails(
  asset: string,
  options: { verbose?: boolean } = {}
): Promise<AssetInfo | null> {
  const data = await cpApiGet<{ result: Omit<AssetInfo, 'asset'> | null }>(
    `/v2/assets/${encodePath(asset)}`,
    { verbose: options.verbose ?? true }
  );
  return data.result ? { asset, ...data.result } : null;
}

/**
 * Fetch all token balances attached to a specific UTXO.
 * @param utxo - UTXO identifier (txid:vout)
 * @param options - Supply limit/offset for a single page; otherwise read every attached balance.
 * @returns Complete UTXO balances by default, or the explicitly requested page
 */
export async function fetchUtxoBalances(
  utxo: string,
  options: PaginationOptions & {
    /** Bypass the response cache: the caller must see the ledger as of now, not a minute ago. */
    fresh?: boolean;
  } = {}
): Promise<PaginatedResponse<UtxoBalance>> {
  // Transaction summaries and move/detach forms need every attached asset. Explicit
  // pagination remains available for callers that render a paged list.
  if (options.limit === undefined && options.offset === undefined) {
    return cpApiGetAll<UtxoBalance>(
      `/v2/utxos/${encodePath(utxo)}/balances`,
      { verbose: options.verbose ?? true },
      options.fresh ? { skipCache: true, priority: true } : {},
    );
  }
  return cpApiGet<PaginatedResponse<UtxoBalance>>(`/v2/utxos/${encodePath(utxo)}/balances`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * A Bitcoin transaction as the Counterparty node's own backend sees it, uncached.
 *
 * Zero confirmations means unconfirmed; an absent field means the backend omitted chain status.
 * Callers deciding
 * whether the Counterparty ledger can already reflect this transaction must compare it with
 * `fetchLedgerHeights`, fetched afterwards.
 */
export async function fetchBackendTransaction(
  txid: string
): Promise<{ hex: string; confirmations?: number }> {
  const data = await cpApiGet<{ result?: { hex?: unknown; confirmations?: unknown } }>(
    `/v2/bitcoin/transactions/${encodePath(txid)}`,
    undefined,
    { skipCache: true, priority: true },
  );
  const hex = data?.result?.hex;
  if (typeof hex !== 'string' || hex.length === 0) {
    throw new CounterpartyApiError('Transaction has no raw hex', '/v2/bitcoin/transactions');
  }
  const confirmations = data.result?.confirmations;
  return {
    hex,
    // Some Core backends return decoded bytes without chain status. Missing is not zero.
    ...(typeof confirmations === 'number' && Number.isSafeInteger(confirmations) && confirmations >= 0
      ? { confirmations }
      : {}),
  };
}

/** The node's Bitcoin tip and the last block its Counterparty ledger has parsed, uncached. */
export async function fetchLedgerHeights(): Promise<{ backendHeight: number; counterpartyHeight: number }> {
  const data = await cpApiGet<{ result?: Partial<ServerInfo> }>('/v2/', undefined, { skipCache: true, priority: true });
  const backendHeight = data?.result?.backend_height;
  const counterpartyHeight = data?.result?.counterparty_height;
  if (
    typeof backendHeight !== 'number' || !Number.isSafeInteger(backendHeight)
    || typeof counterpartyHeight !== 'number' || !Number.isSafeInteger(counterpartyHeight)
  ) {
    throw new CounterpartyApiError('Server info has no block heights', '/v2/');
  }
  return { backendHeight, counterpartyHeight };
}

/**
 * UTXOs per `/v2/utxos/withbalances` request. Core's membership query has a 100-row default, so a
 * batch must stay below it, and each outpoint costs about 72 URL characters once `:` and `,` are
 * percent-encoded: 80 keeps the request line under ~6 KB, inside what proxies reliably accept.
 */
const UTXOS_WITH_BALANCES_BATCH = 80;

/** Check candidates, not an arbitrarily capped list of an address's asset balances. */
export async function fetchUtxosWithBalances(utxos: string[]): Promise<Set<string>> {
  const unique = [...new Set(utxos)];
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += UTXOS_WITH_BALANCES_BATCH) {
    batches.push(unique.slice(offset, offset + UTXOS_WITH_BALANCES_BATCH));
  }
  // Sent together and paced by the gate, rather than one after another: the answers are
  // independent, and every batch must still answer for every one of its UTXOs below.
  const answers = await Promise.all(batches.map(batch =>
    cpApiGet<{ result: Record<string, boolean> }>('/v2/utxos/withbalances',
      { utxos: batch.join(','), verbose: false }, { skipCache: true, priority: true })));
  const withBalances = new Set<string>();
  batches.forEach((batch, index) => {
    const data = answers[index];
    for (const utxo of batch) {
      if (typeof data?.result?.[utxo] !== 'boolean') throw new Error('Unable to verify assets on transaction inputs.');
      if (data.result[utxo]) withBalances.add(utxo);
    }
  });
  return withBalances;
}

/**
 * Fetch assets owned (issued) by an address.
 * @param address - Bitcoin address to query
 * @param options - Pagination options
 * @returns Array of owned assets
 */
export async function fetchOwnedAssets(
  address: string,
  options: PaginationOptions = {}
): Promise<OwnedAsset[]> {
  const data = await cpApiGet<PaginatedResponse<OwnedAsset>>(
    `/v2/addresses/${encodePath(address)}/assets/owned`,
    {
      verbose: options.verbose ?? true,
      limit: options.limit ?? DEFAULT_LIMIT,
      offset: options.offset ?? 0,
    }
  );
  return data.result ?? [];
}

// =============================================================================
// API - Orders
// =============================================================================

/**
 * Fetch orders for an address.
 * @param address - Bitcoin address to query
 * @param options - Pagination and status filter options
 * @returns Paginated order list
 */
export async function fetchOrders(
  address: string,
  options: PaginationOptions & { status?: OrderStatusType } = {}
): Promise<PaginatedResponse<Order>> {
  return cpApiGet<PaginatedResponse<Order>>(`/v2/addresses/${encodePath(address)}/orders`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.status && { status: options.status }),
  });
}

/**
 * Fetch details for a specific order by hash.
 * @param orderHash - Order transaction hash
 * @param options - Verbosity and unconfirmed options
 * @returns Order details or null if not found
 */
export async function fetchOrder(
  orderHash: string,
  options: { verbose?: boolean } = {}
): Promise<OrderDetails | null> {
  const data = await cpApiGet<{ result: OrderDetails | null }>(`/v2/orders/${encodePath(orderHash)}`, {
    verbose: options.verbose ?? true,
  });
  return data.result ?? null;
}

/**
 * Fetch orders for a specific trading pair.
 * @param giveAsset - Asset being offered (e.g., 'XCP', 'PEPECASH')
 * @param getAsset - Asset being requested (e.g., 'BTC', 'XCP')
 * @param options - Pagination and status filter options
 * @returns Paginated list of orders for the trading pair
 */
export async function fetchOrdersByPair(
  giveAsset: string,
  getAsset: string,
  options: PaginationOptions & { status?: OrderStatusType } = {}
): Promise<PaginatedResponse<Order>> {
  return cpApiGet<PaginatedResponse<Order>>(`/v2/orders/${encodePath(giveAsset)}/${encodePath(getAsset)}`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.status && { status: options.status }),
  });
}

/**
 * Fetch matches for a specific order.
 * @param orderHash - Transaction hash of the order
 * @param options - Pagination options
 * @returns Paginated list of order matches
 */
export async function fetchOrderMatches(
  orderHash: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<OrderMatch>> {
  return cpApiGet<PaginatedResponse<OrderMatch>>(`/v2/orders/${encodePath(orderHash)}/matches`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Fetch order matches for a specific trading pair.
 * @param giveAsset - Asset being offered in the pair
 * @param getAsset - Asset being requested in the pair
 * @param options - Pagination options
 * @returns Paginated list of order matches for the pair
 */
export async function fetchOrderMatchesByPair(
  giveAsset: string,
  getAsset: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<OrderMatch>> {
  return cpApiGet<PaginatedResponse<OrderMatch>>(`/v2/orders/${encodePath(giveAsset)}/${encodePath(getAsset)}/matches`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Fetch all order matches across all trading pairs.
 * @param options - Pagination and status filter options
 * @returns Paginated list of all order matches
 */
export async function fetchAllOrderMatches(
  options: PaginationOptions & { status?: 'pending' | 'completed' | 'expired' } = {}
): Promise<PaginatedResponse<OrderMatch>> {
  return cpApiGet<PaginatedResponse<OrderMatch>>('/v2/order_matches', {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.status && { status: options.status }),
  });
}

/** An order match id: the two order hashes, `tx0Hash_tx1Hash`. */
const ORDER_MATCH_ID = /^([0-9a-f]{64})_([0-9a-f]{64})$/;

/**
 * Fetch a single order match by its id (`tx0Hash_tx1Hash`), or null when the node has no such match.
 *
 * Used by the approval screen for a BTCPay: the match carries `match_expire_index`, and a payment
 * landing after it does nothing at all — the match is gone and the BTC is spent for no effect. The
 * in-wallet BTCPay composer also reads it, to hold the payment to the payee and amount it names.
 *
 * Core has no route for one match by id (`/v2/order_matches/<id>` answers "Not found"), so this
 * reads every match of the first order (`/v2/orders/<tx0_hash>/matches`, which lists matches on
 * either side) and picks the one whose id and both hashes agree. A failed read throws; only a
 * complete list without the match gives null.
 */
export async function fetchOrderMatch(matchId: string): Promise<OrderMatch | null> {
  const id = matchId.trim().toLowerCase();
  const parts = ORDER_MATCH_ID.exec(id);
  if (!parts) return null;
  const [, tx0Hash, tx1Hash] = parts as unknown as [string, string, string];
  const matches = await cpApiGetAll<OrderMatch>(`/v2/orders/${encodePath(tx0Hash)}/matches`, { verbose: true });
  return matches.result.find(match =>
    String(match.id).toLowerCase() === id
    && String(match.tx0_hash).toLowerCase() === tx0Hash
    && String(match.tx1_hash).toLowerCase() === tx1Hash
  ) ?? null;
}

/**
 * Count of distinct addresses holding an asset.
 *
 * Core bills a dividend at `0.0002 XCP × holder_count` (`messages/dividend.py`), so this is what
 * decides the XCP half of what a dividend costs.
 */
export async function fetchAssetHolderCount(asset: string): Promise<number | null> {
  const data = await cpApiGet<{ result_count?: number }>(
    `/v2/assets/${encodePath(asset)}/holders`,
    { verbose: true, limit: 1, offset: 0 }
  );
  return typeof data.result_count === 'number' ? data.result_count : null;
}

/**
 * A fairminter as the API returns it, from either `/v2/fairminters` or
 * `/v2/assets/<asset>/fairminters` with verbose=true.
 *
 * One type for both endpoints, because they return the same row and the screens that read them —
 * the mint form, its summary and its review — must agree on what a mint costs. `price` and
 * `quantity_by_price` are required because the cost cannot be stated without them; everything
 * verbose adds is optional.
 */
export interface FairminterDetails {
  tx_hash: string;
  asset: string;
  /** `pending` until `start_block`, then `open`, then `closed`. */
  status: string;
  /** The block the sale opens on. Core flips the status in `before_block`, ahead of that block's transactions. */
  start_block?: number;
  /** The address that opened the fairminter, and where the payment goes unless it is burned. */
  source?: string;
  description?: string;
  divisible?: boolean;
  /** XCP charged per lot, in base units. */
  price: ApiQuantity;
  /** XCP per whole unit; core derives it as price / quantity_by_price. */
  price_normalized?: DisplayUnits;
  /** Assets released per lot paid for, i.e. the lot size. */
  quantity_by_price: ApiQuantity;
  quantity_by_price_normalized?: DisplayUnits;
  /** True burns the payment, false sends it to `source`. Not whether the mint is free. */
  burn_payment?: boolean;
  /**
   * XCP set aside to seed a liquidity pool once the soft cap is reached. When this is set the
   * payment goes to the pool, not to `source` — so it decides the destination ahead of
   * `burn_payment`, and ahead of `source` being worth naming at all.
   */
  pool_quantity?: ApiQuantity;
  /** Display-unit companion added by Counterparty Core 11.3 under `verbose=true`. */
  pool_quantity_normalized?: DisplayUnits;
  /** The LP asset the pool issues, e.g. `A690210627902342169`. */
  lp_asset?: string;
  max_mint_per_tx?: ApiQuantity;
  max_mint_per_tx_normalized?: DisplayUnits;
  max_mint_per_address?: ApiQuantity;
  max_mint_per_address_normalized?: DisplayUnits;
  hard_cap?: ApiQuantity;
  hard_cap_normalized?: DisplayUnits;
  /** While this is unmet, core escrows both the payment and the minted assets. */
  soft_cap?: ApiQuantity;
  soft_cap_normalized?: DisplayUnits;
  soft_cap_deadline_block?: number;
}

/** One browsing page; callers decide when to request the next 20 listings. */
export function fetchOpenFairminters(options: PaginationOptions = {}): Promise<PaginatedResponse<FairminterDetails>> {
  return cpApiGet('/v2/fairminters', {
    status: 'open', verbose: true, limit: options.limit ?? 20, offset: options.offset ?? 0,
  });
}

/**
 * The fairminter behind an asset, whose price is what a fairmint of it costs.
 *
 * Defaults to the live one. An asset accumulates fairminters over its life and the endpoint returns
 * them unfiltered, so asking without a status can hand back a closed sale while the current one
 * sits behind it. `pending` counts as live because a sale opening on the next block can already be
 * minted from — see `isFairminterMintableNow`.
 *
 * At most one row comes back for the default: core writes `fair_minting` on the asset when a
 * fairminter is created, whatever its start block, and refuses another while it is set
 * (`messages/fairminter.py`, "Fair minter already opened"). So there is no open-versus-pending tie
 * to break here.
 */
export async function fetchAssetFairminter(
  asset: string,
  options: PaginationOptions & { status?: string } = {}
): Promise<FairminterDetails | null> {
  const data = await cpApiGet<{ result: FairminterDetails[] | null }>(
    `/v2/assets/${encodePath(asset)}/fairminters`,
    {
      verbose: options.verbose ?? true,
      status: options.status ?? 'open,pending',
      limit: options.limit ?? 5,
      offset: options.offset ?? 0,
    }
  );
  return data.result?.[0] ?? null;
}

/**
 * How much of an asset an address has already fairminted, in display units.
 *
 * Core enforces `already_minted + quantity <= max_mint_per_address` against this same total, so
 * the mint form needs it to stop offering a Max that will be rejected. Returns null when the
 * lookup fails: an unknown total is not zero, and treating it as zero offers the full allowance.
 */
export async function fetchAddressFairmintTotal(
  address: string,
  asset: string
): Promise<string | null> {
  try {
    const data = await cpApiGetAll<{ earn_quantity_normalized?: DisplayUnits }>(
      `/v2/addresses/${encodePath(address)}/fairmints/${encodePath(asset)}`,
      { verbose: true }
    );
    if (!data.result) return null;
    return data.result
      .reduce((total, fairmint) => total.plus(toBigNumber(fairmint.earn_quantity_normalized ?? 0)), toBigNumber(0))
      .toString();
  } catch {
    return null;
  }
}

/**
 * Fetch all orders across all addresses.
 * @param options - Pagination and status filter options (defaults to 'open' status)
 * @returns Paginated list of orders with full details
 */
export async function fetchAllOrders(
  options: PaginationOptions & { status?: OrderStatusType } = {}
): Promise<PaginatedResponse<OrderDetails>> {
  return cpApiGet<PaginatedResponse<OrderDetails>>('/v2/orders', {
    verbose: options.verbose ?? true,
    status: options.status ?? 'open',
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Fetch orders for a specific asset.
 * @param asset - Asset name to query orders for
 * @param options - Pagination and status filter options (defaults to 'open' status)
 * @returns Paginated list of orders involving the asset
 */
export async function fetchAssetOrders(
  asset: string,
  options: PaginationOptions & { status?: OrderStatusType } = {}
): Promise<PaginatedResponse<OrderDetails>> {
  return cpApiGet<PaginatedResponse<OrderDetails>>(`/v2/assets/${encodePath(asset)}/orders`, {
    verbose: options.verbose ?? true,
    status: options.status ?? 'open',
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

// =============================================================================
// API - AMM Pools
// =============================================================================

export async function fetchPools(
  options: PaginationOptions = {}
): Promise<PaginatedResponse<Pool>> {
  return cpApiGet<PaginatedResponse<Pool>>('/v2/pools', {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

export async function fetchPool(
  asset1: string,
  asset2: string,
  options: { verbose?: boolean } = {}
): Promise<Pool | null> {
  const data = await cpApiGet<{ result: Pool | null }>(
    `/v2/pools/${encodePath(asset1)}/${encodePath(asset2)}`,
    { verbose: options.verbose ?? true }
  );
  return data.result ?? null;
}

export async function fetchPoolQuote(
  asset1: string,
  asset2: string,
  quantity: number | string
): Promise<PoolQuote> {
  const data = await cpApiGet<{ result: PoolQuote }>(
    `/v2/pools/${encodePath(asset1)}/${encodePath(asset2)}/quote`,
    { quantity: serializeRawInteger(quantity, { min: 1n }) },
    { skipCache: true }
  );
  return data.result;
}

export async function fetchPoolDepositQuote(
  asset1: string,
  asset2: string,
  quantity: number | string
): Promise<PoolDepositQuote> {
  const data = await cpApiGet<{ result: PoolDepositQuote }>(
    `/v2/pools/${encodePath(asset1)}/${encodePath(asset2)}/quote/deposit`,
    { quantity: serializeRawInteger(quantity, { min: 1n }) },
    { skipCache: true }
  );
  return data.result;
}

export async function fetchPoolWithdrawQuote(
  asset1: string,
  asset2: string,
  quantity: number | string
): Promise<PoolWithdrawQuote> {
  const data = await cpApiGet<{ result: PoolWithdrawQuote }>(
    `/v2/pools/${encodePath(asset1)}/${encodePath(asset2)}/quote/withdraw`,
    { quantity: serializeRawInteger(quantity, { min: 1n }) },
    { skipCache: true }
  );
  return data.result;
}

export async function fetchAddressPools(
  address: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<PoolPosition>> {
  return cpApiGet<PaginatedResponse<PoolPosition>>(
    `/v2/addresses/${encodePath(address)}/pools`,
    {
      verbose: options.verbose ?? true,
      limit: options.limit ?? 100,
      offset: options.offset ?? 0,
    }
  );
}

export async function fetchAddressPoolByLpAsset(
  address: string,
  lpAsset: string,
  options: PaginationOptions = {}
): Promise<PoolPosition | null> {
  const limit = options.limit ?? 100;
  let offset = options.offset ?? 0;

  while (true) {
    const page = await fetchAddressPools(address, { ...options, limit, offset });
    const pool = page.result.find((position) => position.lp_asset === lpAsset);
    if (pool) return pool;

    offset += limit;
    if (page.result.length < limit || offset >= page.result_count) {
      return null;
    }
  }
}

// =============================================================================
// API - Dispensers
// =============================================================================

type AddressDispenserOptions = PaginationOptions & {
  status?: 'open' | 'closed' | 'closing' | 'open_empty_address' | 'open,closing';
};

/**
 * Fetch dispensers owned by an address.
 * @param address - Bitcoin address to query
 * @param options - Pagination and status filter options
 * @returns Paginated list of dispensers owned by the address
 */
export async function fetchAddressDispensers(
  address: string,
  options: AddressDispenserOptions = {}
): Promise<PaginatedResponse<DispenserDetails>> {
  return cpApiGet<PaginatedResponse<DispenserDetails>>(`/v2/addresses/${encodePath(address)}/dispensers`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.status && { status: options.status }),
  });
}

/**
 * Complete address inventory for selectors and purchase previews. Market lists use the paged
 * function above; a payment preview must include every dispenser the payment can trigger.
 * Never return a partial inventory when a later page fails.
 */
export async function fetchAllAddressDispensers(
  address: string,
  options: Pick<AddressDispenserOptions, 'status' | 'verbose'> = {}
): Promise<PaginatedResponse<DispenserDetails>> {
  const limit = 100;
  let offset = 0;
  const dispensers = new Map<string, DispenserDetails>();
  while (true) {
    const page = await fetchAddressDispensers(address, { ...options, limit, offset });
    if (page.result.length === 0) {
      if (offset < page.result_count) throw new Error('Unable to load all dispensers: the API returned an incomplete list.');
      break;
    }
    const previousSize = dispensers.size;
    for (const dispenser of page.result) dispensers.set(dispenser.tx_hash, dispenser);
    if (dispensers.size - previousSize !== page.result.length) {
      throw new Error('Unable to load all dispensers: the API repeated a page or returned overlapping rows. Please retry.');
    }
    offset += page.result.length;
    // Advance by the returned size in case a node applies a smaller page limit. Counts may be
    // absent on older nodes; in that case a short page marks the end.
    if (typeof page.result_count === 'number') {
      if (offset >= page.result_count) break;
    } else if (page.result.length < limit) break;
  }
  return { result: [...dispensers.values()], result_count: dispensers.size };
}

/**
 * Fetch dispenser details by transaction hash.
 * @param txHash - Transaction hash of the dispenser creation
 * @param options - Verbosity options
 * @returns Dispenser details or null if not found
 */
export async function fetchDispenserByHash(
  txHash: string,
  options: { verbose?: boolean } = {}
): Promise<Dispenser | null> {
  const data = await cpApiGet<{ result: Dispenser | null }>(`/v2/dispensers/${encodePath(txHash)}`, {
    verbose: options.verbose ?? true,
  });
  return data.result ?? null;
}

/**
 * Fetch dispenses (purchases) for a specific dispenser.
 * @param dispenserHash - Transaction hash of the dispenser
 * @param options - Pagination and unconfirmed options
 * @returns Paginated list of dispense records
 */
export async function fetchDispenserDispenses(
  dispenserHash: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<Dispense>> {
  return cpApiGet<PaginatedResponse<Dispense>>(`/v2/dispensers/${encodePath(dispenserHash)}/dispenses`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Ledger movements the node has parsed out of its own mempool for these addresses.
 *
 * The events are the same DEBIT/CREDIT core emits for confirmed transactions, so a caller can total
 * what is in flight without re-deriving which message types debit what — see
 * `core/balances/pending.ts`.
 *
 * Two things about this endpoint shape the caller. It matches addresses with a SQL `LIKE` against a
 * joined column, so results are a superset and must be filtered on each event's own
 * `params.address`. And it goes through the ordinary short-lived cache: several parts of a screen
 * ask this at once — a pool form reads two assets, a list reads many — and collapsing those into
 * one call matters more than a few seconds of freshness. The refresh button clears the cache for
 * the address before reloading, so the moment freshness is promised is the moment it is delivered.
 */
export async function fetchMempoolLedgerEvents(
  addresses: string[],
  options: { verbose?: boolean } = {}
): Promise<PaginatedResponse<{ tx_hash: string; event: string; params?: Record<string, unknown> }>> {
  return cpApiGetAll('/v2/addresses/mempool', {
    addresses: addresses.join(','),
    event_name: 'DEBIT,CREDIT',
    verbose: options.verbose ?? true,
  }, { cursorOnly: true });
}

/**
 * Cancel and close events the node has parsed out of its own mempool for these addresses.
 *
 * The companion to `fetchMempoolLedgerEvents`, asking a different question: not "what quantities
 * are in flight" but "which orders and dispensers already have their ending pending". Same
 * endpoint, same LIKE-superset address matching (filter on each event's own `params.source` —
 * `core/balances/pending.ts` does).
 *
 * Unlike its sibling this skips the response cache: the moment that matters is right after the
 * user's own cancel broadcasts, and a cached "nothing pending" from 59 seconds ago would leave
 * the Cancel button live for exactly the duplicate this read exists to prevent. One caller, one
 * paged read per Manage view — freshness is worth more than collapsing requests here. Raw params
 * carry everything the fold reads, so no verbose enrichment either.
 */
export async function fetchMempoolStatusEvents(
  addresses: string[]
): Promise<PaginatedResponse<{ tx_hash: string; event: string; params?: Record<string, unknown> }>> {
  return cpApiGetAll('/v2/addresses/mempool', {
    addresses: addresses.join(','),
    event_name: 'CANCEL_ORDER,DISPENSER_UPDATE',
    verbose: false,
  }, { skipCache: true, cursorOnly: true });
}

export async function fetchMempoolDispenses(dispenserAddress: string): Promise<Dispense[]> {
  const data = await cpApiGetAll<{ params: Dispense }>('/v2/addresses/mempool', {
    addresses: dispenserAddress, event_name: 'DISPENSE', verbose: true,
  }, { skipCache: true, cursorOnly: true });
  return (data.result ?? [])
    .map((event) => event.params)
    .filter((dispense) => dispense.source === dispenserAddress);
}

/**
 * Fetch all dispenses across all dispensers.
 * @param options - Pagination options
 * @returns Paginated list of all dispense records
 */
export async function fetchAllDispenses(
  options: PaginationOptions = {}
): Promise<PaginatedResponse<Dispense>> {
  return cpApiGet<PaginatedResponse<Dispense>>('/v2/dispenses', {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Fetch dispenses for a specific asset.
 * @param asset - Asset name to query dispenses for
 * @param options - Pagination options
 * @returns Paginated list of dispenses for the asset
 */
export async function fetchAssetDispenses(
  asset: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<Dispense>> {
  return cpApiGet<PaginatedResponse<Dispense>>(`/v2/assets/${encodePath(asset)}/dispenses`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

/**
 * Fetch all dispensers across all addresses.
 * @param options - Pagination, status filter, and sort options (defaults to 'open' status)
 * @returns Paginated list of all dispensers with full details
 */
export async function fetchAllDispensers(
  options: PaginationOptions & { status?: 'open' | 'closed' | 'closing'; sort?: string } = {}
): Promise<PaginatedResponse<DispenserDetails>> {
  return cpApiGet<PaginatedResponse<DispenserDetails>>('/v2/dispensers', {
    verbose: options.verbose ?? true,
    status: options.status ?? 'open',
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.sort && { sort: options.sort }),
  });
}

/**
 * Fetch dispensers for a specific asset.
 * @param asset - Asset name to query dispensers for
 * @param options - Pagination and status filter options (defaults to 'open' status)
 * @returns Paginated list of dispensers for the asset
 */
export async function fetchAssetDispensers(
  asset: string,
  options: PaginationOptions & { status?: 'open' | 'closed' | 'closing'; sort?: string; excludeWithOracle?: boolean } = {}
): Promise<PaginatedResponse<DispenserDetails>> {
  return cpApiGet<PaginatedResponse<DispenserDetails>>(`/v2/assets/${encodePath(asset)}/dispensers`, {
    verbose: options.verbose ?? true,
    status: options.status ?? 'open',
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
    ...(options.sort && { sort: options.sort }),
    ...(options.excludeWithOracle !== undefined && { exclude_with_oracle: options.excludeWithOracle }),
  });
}

// =============================================================================
// API - Transactions
// =============================================================================

/**
 * Fetch a Counterparty transaction by hash.
 * @param txHash - Transaction hash
 * @param options - Verbosity and unconfirmed options
 * @returns Transaction details or null if not found
 */
export async function fetchTransaction(
  txHash: string,
  options: { verbose?: boolean } = {}
): Promise<Transaction | null> {
  const data = await cpApiGet<{ result: Transaction | null }>(`/v2/transactions/${encodePath(txHash)}`, {
    verbose: options.verbose ?? true,
  });
  return data.result ?? null;
}

/** One ledger event a transaction caused, as `/v2/transactions/{hash}/events` lists it. */
export type TransactionEvent = NonNullable<Transaction['events']>[number];

/**
 * Every event of one kind a transaction caused, across all pages.
 *
 * `/v2/transactions/{hash}` embeds only some of a transaction's events: a sweep's there are its
 * SWEEP and ownership transfers, never the CREDIT and DEBIT rows that say which balances moved.
 * Those are read here. A failed or incomplete read throws, so a caller never shows part of a list
 * as the whole of it.
 */
export async function fetchTransactionEvents(txHash: string, eventName: string): Promise<TransactionEvent[]> {
  const data = await cpApiGetAll<TransactionEvent>(`/v2/transactions/${encodePath(txHash)}/events`, {
    event_name: eventName,
    verbose: true,
  });
  return data.result;
}

/**
 * Fetch Counterparty transactions for an address.
 * @param address - Bitcoin address to query
 * @param options - Pagination and unconfirmed options
 * @returns Paginated transaction list
 */
export async function fetchTransactions(
  address: string,
  options: PaginationOptions & { showUnconfirmed?: boolean } = {}
): Promise<PaginatedResponse<Transaction>> {
  return cpApiGet<PaginatedResponse<Transaction>>(`/v2/addresses/${encodePath(address)}/transactions`, {
    verbose: options.verbose ?? true,
    show_unconfirmed: options.showUnconfirmed ?? false,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

// =============================================================================
// API - Dividends
// =============================================================================

/**
 * Fetch dividends distributed for a specific asset.
 * @param asset - Asset name that received dividends
 * @param options - Pagination options
 * @returns Paginated list of dividend distributions
 */
export async function fetchDividendsByAsset(
  asset: string,
  options: PaginationOptions = {}
): Promise<PaginatedResponse<Dividend>> {
  return cpApiGet<PaginatedResponse<Dividend>>(`/v2/assets/${encodePath(asset)}/dividends`, {
    verbose: options.verbose ?? true,
    limit: options.limit ?? DEFAULT_LIMIT,
    offset: options.offset ?? 0,
  });
}

// =============================================================================
// API - Server
// =============================================================================

/**
 * Fetch Counterparty server information.
 * @returns Server info including version and network status
 * @throws CounterpartyApiError if server is unavailable
 */
export async function fetchServerInfo(): Promise<ServerInfo> {
  const data = await cpApiGet<{ result: ServerInfo }>('/v2/');
  if (!data.result) {
    throw new CounterpartyApiError('Invalid API response: missing result', '/v2/');
  }
  return data.result;
}

/** An order still in the node's mempool: the fields a quote replay needs. */
export interface MempoolOpenOrder {
  tx_hash: string;
  source: string;
  give_asset: string;
  get_asset: string;
  give_quantity: ApiQuantity;
  get_quantity: ApiQuantity;
}

/**
 * Orders broadcast but not yet confirmed, chain-wide.
 *
 * Read fresh every time: the point of asking is to price a trade against what
 * lands in the next block, and a cached answer from a minute ago is exactly the
 * one that misses the order which just went in ahead of it.
 */
export async function fetchMempoolOpenOrders(): Promise<MempoolOpenOrder[]> {
  const data = await cpApiGetAll<{ tx_hash: string; params: Omit<MempoolOpenOrder, 'tx_hash'> & { status?: string } }>(
    '/v2/mempool/events/OPEN_ORDER',
    { verbose: false },
    { skipCache: true }
  );
  return (data.result ?? [])
    .filter((event) => event.params.status === undefined || event.params.status === 'open')
    .map((event) => ({ tx_hash: event.tx_hash, ...event.params }));
}

/** A resting order in raw units, as the non-verbose pair endpoint returns it. */
export interface RawBookOrder {
  give_asset: string;
  get_asset: string;
  give_quantity: ApiQuantity;
  get_quantity: ApiQuantity;
  give_remaining: ApiQuantity;
  get_remaining: ApiQuantity;
}

/**
 * The open orders on a pair, raw. Non-verbose on purpose: a quote replay wants
 * the integer quantities consensus matches on, not display strings.
 */
export async function fetchOpenBookOrders(giveAsset: string, getAsset: string): Promise<RawBookOrder[]> {
  const data = await cpApiGetAll<RawBookOrder>(
    `/v2/orders/${encodePath(giveAsset)}/${encodePath(getAsset)}`,
    { verbose: false, status: 'open' },
    { skipCache: true }
  );
  return data.result ?? [];
}
