import { parseAmountDraft, serializeDecimal, serializeRawInteger } from "@/core/amount-contract/amounts";
import { apiClient } from '@/core/api/client';
import { lockedOutpoints } from '@/core/bitcoin/coinLockAccess';
import { runCounterpartyRequest } from '@/core/counterparty/api';
import { requireCounterpartyFeature } from '@/core/counterparty/capabilities';
import { assertSpendsNoLockedCoin, explainLockedShortfall, withLockedExcluded } from '@/core/counterparty/composeLocks';
import { recordComposerChoices } from '@/core/counterparty/composerChoices';
import { checkInputPolicy } from '@/core/counterparty/inputPolicy';
import { assertMoveOutputs, moveOutputSats } from '@/core/counterparty/moveOutput';
import { getSourcePubkey } from '@/core/counterparty/sourcePubkey';
import { carriesTaprootReveal } from '@/core/counterparty/taprootEncoding';
import { type SelectedUtxos, selectUtxosForTransaction } from '@/core/counterparty/utxoSelection';
import { CounterpartyApiError, UnofferedInputsError } from '@/core/errors';
import { getActiveSettings, LEGACY_MAX_ORDER_EXPIRATION, MAX_ORDER_EXPIRATION } from '@/core/settings';
import { TransactionInputError } from '@/core/validation/transaction-input-error';
import {
  assertUtxoCarriesNoZeld,
  attachLayoutHolds,
  guardZeldExposure,
  withComposedChangeFirst,
  withDetachZeldKept,
  zeldAttachParams,
} from '@/core/zeld/composeGuard';
import type { ZeldHuntMetadata, ZeldProtectionMetadata, ZeldSendMetadata } from '@/core/zeld/types';

/**
 * Type guard to check if an error has a response with data
 */
function isApiErrorWithResponse(error: unknown): error is {
  response?: { status?: number; data?: { error?: string } };
  status?: number;
  code?: string;
  message?: string;
} {
  return typeof error === 'object' && error !== null;
}

const RAW_INTEGER_FIELDS = new Set(['quantity', 'give_quantity', 'get_quantity', 'escrow_quantity', 'mainchainrate', 'quantity_per_unit', 'lot_price', 'lot_size', 'max_mint_per_tx', 'max_mint_per_address', 'hard_cap', 'premint_quantity', 'soft_cap', 'pool_quantity', 'quantity_a', 'quantity_b', 'min_lp_quantity', 'min_quantity_a', 'min_quantity_b', 'utxo_value', 'destination_vout', 'max_fee', 'fee_required', 'expiration', 'start_block', 'end_block', 'soft_cap_deadline_block', 'timestamp', 'flags', 'status']);

function serializeFraction(value: string | number): string {
  const canonical = serializeDecimal(value, { min: 0, max: 1, maxExclusive: true, maxDecimals: 8 });
  const exact = parseAmountDraft(canonical, { decimals: 8 });
  // Core broadcast.py and fairminter.py currently use int(float * 1e8).
  // Reject a value that loses a unit there; changing the fraction to compensate
  // would change the user's request, while byte equality alone would miss it.
  if (exact.status !== 'valid' || BigInt(Math.trunc(Number(canonical) * 1e8)) !== exact.raw) {
    throw new TransactionInputError('fraction_inexact', 'Counterparty cannot encode this fee or commission fraction exactly. Choose another fraction.');
  }
  return canonical;
}

/**
 * Convert a params object to a string record for URLSearchParams.
 * All values are explicitly converted to strings.
 */
function toStringParams(obj: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) {
      result[key] = RAW_INTEGER_FIELDS.has(key)
        ? serializeRawInteger(value as string | number | bigint)
        : key === 'quantities'
          ? String(value).split(',').map(q => serializeRawInteger(q)).join(',')
          : key === 'minted_asset_commission' || key === 'fee_fraction'
            ? serializeFraction(value as string | number)
            : key === 'value'
              ? serializeDecimal(value as string | number)
              : String(value);
    }
  }
  return result;
}

/**
 * Attempt to select UTXOs from mempool.space for better reliability.
 * Falls back gracefully if selection fails, allowing the Counterparty API to handle it.
 *
 * @param sourceAddress - The address to select UTXOs from
 * @param allowUnconfirmed - Whether to include unconfirmed UTXOs
 * @returns The selection if successful (its inputsSet is what the request sends), undefined otherwise
 */
async function trySelectUtxos(
  sourceAddress: string,
  allowUnconfirmed: boolean
): Promise<SelectedUtxos | undefined> {
  try {
    return await selectUtxosForTransaction(sourceAddress, { allowUnconfirmed });
  } catch {
    return undefined;
  }
}

export interface SignedTxEstimatedSize {
  vsize: number;
  adjusted_vsize: number;
  sigops_count: number;
}

export interface ComposeAssetInfo {
  asset_longname: string | null;
  description: string;
  issuer: string;
  divisible: boolean;
  locked: boolean;
  owner: string;
  supply?: string;
  supply_normalized?: string;
}

/** Parameters vary by operation; absent fields are not evidence of a send. */
export interface ComposeParams {
  source?: string;
  destination?: string;
  address?: string;
  dispenser?: string;
  asset?: string;
  quantity?: string | number;
  memo?: string | null;
  memo_is_hex?: boolean;
  use_enhanced_send?: boolean;
  no_dispense?: boolean;
  skip_validation?: boolean;
  asset_info?: Partial<ComposeAssetInfo>;
  quantity_normalized?: string;
  more_outputs?: string;
  lp_asset?: string;
  asset_longname?: string;
  text?: string;
  value?: string | number;
  fee_fraction?: string | number;
  description?: string;
  dividend_asset?: string;
  quantity_per_unit?: string | number;
  quantity_per_unit_normalized?: string;
  escrow_quantity?: string | number;
  escrow_quantity_normalized?: string;
  give_quantity?: string | number;
  give_quantity_normalized?: string;
  mainchainrate?: string | number;
  get_quantity?: string | number;
  get_quantity_normalized?: string;
  give_asset?: string;
  get_asset?: string;
  give_asset_info?: Partial<ComposeAssetInfo>;
  get_asset_info?: Partial<ComposeAssetInfo>;
  expiration?: string | number;
  fee_required?: string | number;
  lot_price_asset?: string;
  lot_price_normalized?: string;
  lot_size_normalized?: string;
  max_mint_per_address_normalized?: string;
  hard_cap_normalized?: string;
  pool_quantity_normalized?: string;
  soft_cap?: string | number;
  soft_cap_normalized?: string;
  soft_cap_deadline_block?: string | number;
  start_block?: string | number;
  flags?: string | number;
  destination_vout?: string | number | null;
  sourceUtxo?: string;
  utxo?: string;
  asset_a?: string;
  asset_b?: string;
  min_lp_quantity?: string | number;
  min_lp_quantity_normalized?: string;
  quantity_a?: string | number;
  quantity_a_normalized?: string;
  quantity_b?: string | number;
  quantity_b_normalized?: string;
  min_quantity_a?: string | number;
  min_quantity_a_normalized?: string;
  min_quantity_b?: string | number;
  min_quantity_b_normalized?: string;
  order_match_id?: string;
  offer_hash?: string;
  options?: string | number;
  asset_dest_quant_list?: [asset: string, destination: string, quantity: string | number, memo?: string, memoIsHex?: boolean][];
  memos?: string[];
  verified_asset_info?: Record<string, Partial<ComposeAssetInfo>>;
}

export interface ComposeResult {
  rawtransaction: string;
  btc_in: number;
  btc_out: number;
  btc_change: number;
  btc_fee: number;
  xcp_fee?: number;
  data: string;
  lock_scripts: string[];
  inputs_values: number[];
  signed_tx_estimated_size: SignedTxEstimatedSize;
  psbt: string;
  /**
   * Present only for `encoding=taproot` composes. The envelope script carrying the message (an ord
   * envelope for an inscription, a plain data envelope otherwise), closed by the source's key.
   * `rawtransaction` is only the commit, so the message takes effect only once the reveal is
   * broadcast too.
   */
  envelope_script?: string;
  /**
   * Core 11.5 returns an unsigned reveal the wallet signs with the source key: the reveal spending
   * the commit's output 0, its control block, the key that closes the envelope (x-only), and the
   * script and value of the output it spends. All present or none (`taprootEncoding.ts`,
   * `readRevealShape`); verified before either transaction is signed (`verifyUnsignedReveal`).
   */
  reveal_rawtransaction?: string;
  reveal_control_block?: string;
  reveal_pubkey?: string;
  reveal_lock_scripts?: string[];
  reveal_inputs_values?: number[];
  /**
   * Added by the wallet, never by the composer: the reveal's miner fee, computed from the commit
   * output it spends and its own outputs once both were verified. `btc_fee` is the commit's alone.
   */
  reveal_fee?: number;
  /**
   * Added by the wallet, never by the composer: what the ZELD hunt did to this transaction.
   * Present only when hunting is enabled; `rawtransaction` and `psbt` already reflect it.
   */
  zeld_hunt?: ZeldHuntMetadata;
  /** Added by the wallet when a compose spent, or was steered away from, ZELD-bearing outputs. */
  zeld_protection?: ZeldProtectionMetadata;
  /** Added by the wallet's own ZELD send composer (`core/zeld/sendCompose.ts`). */
  zeld_send?: ZeldSendMetadata;
  params: ComposeParams;
  name: string;
}

export interface ApiResponse {
  result: ComposeResult;
}

// Base options shared across all transaction types
export interface BaseComposeOptions {
  sourceAddress: string;
  sat_per_vbyte: number;
  max_fee?: number;
  encoding?: 'auto' | 'opreturn' | 'multisig' | 'taproot';
}

// Transaction-specific options
export interface BroadcastOptions extends BaseComposeOptions {
  text: string;
  value?: string;
  fee_fraction?: string;
  timestamp?: string;
  inscription?: string;  // Core's boolean query parameter, serialized as 'true' or 'false'.
  mime_type?: string;   // MIME type for inscription (e.g., 'image/png', 'text/plain')
}

export interface BTCPayOptions extends BaseComposeOptions {
  order_match_id: string;
}

export interface BurnOptions extends BaseComposeOptions {
  quantity: string | number;
  overburn?: boolean;
}

export interface CancelOptions extends BaseComposeOptions {
  offer_hash: string;
}

export interface DestroyOptions extends BaseComposeOptions {
  asset: string;
  quantity: string | number;
  tag?: string;
}

export interface DispenserOptions extends BaseComposeOptions {
  asset: string;
  give_quantity: string | number;
  escrow_quantity: string | number;
  mainchainrate: string | number;
  status?: string;
  open_address?: string;
  oracle_address?: string;
}

export interface DispenseOptions extends BaseComposeOptions {
  dispenser: string;
  quantity: string | number;
  pubkeys?: string;
}

export interface DividendOptions extends BaseComposeOptions {
  asset: string;
  dividend_asset: string;
  quantity_per_unit: string | number;
}

export interface IssuanceOptions extends BaseComposeOptions {
  asset: string;
  quantity: string | number;
  divisible?: boolean;
  lock: boolean;
  reset: boolean;
  transfer_destination?: string;
  description?: string;
  pubkeys?: string;
  inscription?: string;  // Core's boolean query parameter, serialized as 'true' or 'false'.
  mime_type?: string;   // MIME type for inscription (e.g., 'image/png', 'text/plain')
}

export interface MPMAOptions extends BaseComposeOptions {
  assets: string[];
  destinations: string[];
  quantities: string[];
  /** Per-send memos, one entry per send; empty string means no memo for that send. */
  memos?: string[];
  /** Hex flags for `memos`. Core applies a single flag to every memo, so these must agree. */
  memos_are_hex?: boolean[];
  /** Whole-send memo, used for every send when `memos` is not given; encoded once. */
  memo?: string;
  memo_is_hex?: boolean;
}

export interface OrderOptions extends BaseComposeOptions {
  give_asset: string;
  give_quantity: string | number;
  get_asset: string;
  get_quantity: string | number;
  expiration: number;
  fee_required?: number;
}

export interface SendOptions extends BaseComposeOptions {
  destination: string;
  asset: string;
  quantity: string | number;
  memo?: string;
  memo_is_hex?: boolean;
  no_dispense?: boolean;
  more_outputs?: string;
}

export interface SweepOptions extends BaseComposeOptions {
  destination: string;
  flags: number;
  memo?: string;
  more_outputs?: string;
}

export interface FairminterOptions extends BaseComposeOptions {
  asset: string;
  asset_parent?: string;
  lot_price?: number;
  lot_size?: string | number;
  max_mint_per_tx?: string | number;
  max_mint_per_address?: string | number;
  hard_cap?: string | number;
  premint_quantity?: string | number;
  start_block?: number;
  end_block?: number;
  soft_cap?: string | number;
  soft_cap_deadline_block?: number;
  minted_asset_commission?: number;
  burn_payment?: boolean;
  lock_description?: boolean;
  lock_quantity?: boolean;
  divisible?: boolean;
  description?: string;
  pubkeys?: string;
  inscription?: string;  // Core's boolean query parameter, serialized as 'true' or 'false'.
  mime_type?: string;   // MIME type for inscription (e.g., 'image/png', 'text/plain')
  pool_quantity?: number;
  lp_asset?: string;
}

export interface FairmintOptions extends BaseComposeOptions {
  asset: string;
  quantity?: string | number;
}

export interface PoolDepositOptions extends BaseComposeOptions {
  asset_a: string;
  asset_b: string;
  quantity_a: number | string;
  quantity_b: number | string;
  min_lp_quantity?: number | string;
  lp_asset?: string;
}

export interface PoolWithdrawOptions extends BaseComposeOptions {
  asset_a?: string;
  asset_b?: string;
  quantity: number | string;
  min_quantity_a?: number | string;
  min_quantity_b?: number | string;
  lp_asset?: string;
}

export interface AttachOptions extends BaseComposeOptions {
  asset: string;
  quantity: string | number;
  utxo_value?: number; // Optional value for the new UTXO (disabled after block 871900)
  destination_vout?: number; // Optional output to attach to
}

export interface DetachOptions extends BaseComposeOptions {
  sourceUtxo: string; // The UTXO to detach from (txid:vout)
  destination?: string; // Optional destination address (defaults to UTXO's address)
}

export interface MoveOptions extends BaseComposeOptions {
  sourceUtxo: string; // The UTXO to move from (txid:vout)
  destination: string; // Address to create new UTXO at
}

async function getApiBase() {
  const settings = getActiveSettings();
  return settings.counterpartyApiBase;
}

// ============================================================================
// UTXO Fallback Logic
// ============================================================================
//
// When composing transactions, we fetch UTXOs from mempool.space for better
// reliability. However, the Counterparty API may reject some UTXOs if:
// - The transaction was dropped from mempool (RBF, low fee, etc.)
// - Different Bitcoin nodes have different mempool views
// - The UTXO was spent between our fetch and the API call
//
// We handle this with a 3-attempt fallback strategy:
// 1. Try with all UTXOs from mempool.space
// 2. If "invalid UTXOs" error, remove those UTXOs and retry
// 3. If still failing, let Counterparty API select UTXOs itself

/**
 * Extract error message from error (handles Axios errors and CounterpartyApiError).
 */
function getApiErrorMessage(error: unknown): string | undefined {
  if (error instanceof CounterpartyApiError) {
    return error.message;
  }
  if (isApiErrorWithResponse(error)) {
    return error.response?.data?.error;
  }
  return undefined;
}

/**
 * Check if error message indicates a UTXO-related failure that we should retry.
 * Handles multiple error formats from the Counterparty API:
 * - "invalid UTXOs: txid:vout (transaction not found)"
 * - "UTXO not found for input 0: txid:vout"
 */
function isUtxoError(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  return (
    errorMessage.includes('invalid UTXOs') ||
    errorMessage.includes('UTXO not found') ||
    errorMessage.includes('transaction not found')
  );
}

/**
 * Parse UTXO references from error message.
 * Extracts any txid:vout patterns found in the message.
 */
function parseUtxosFromError(errorMessage: string): string[] {
  const utxoPattern = /([a-f0-9]{64}:\d+)/gi;
  return errorMessage.match(utxoPattern) || [];
}

/**
 * Remove specific UTXOs from inputs_set string.
 */
function removeUtxosFromInputsSet(inputsSet: string, utxosToRemove: string[]): string | undefined {
  const removeSet = new Set(utxosToRemove.map(u => u.toLowerCase()));
  const filtered = inputsSet.split(',').filter(utxo => !removeSet.has(utxo.toLowerCase()));
  return filtered.length > 0 ? filtered.join(',') : undefined;
}

/**
 * Wrap errors in CounterpartyApiError.
 */
function wrapComposeError(error: unknown, endpoint: string): CounterpartyApiError {
  if (error instanceof CounterpartyApiError) return error;

  const message = getApiErrorMessage(error);
  if (message) {
    return new CounterpartyApiError(message, endpoint, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  return new CounterpartyApiError(
    error instanceof Error ? error.message : 'Transaction composition failed',
    endpoint,
    { cause: error instanceof Error ? error : undefined }
  );
}

/**
 * Options for making a compose request.
 */
interface ComposeRequestOptions {
  inputsSet: string | undefined;
  allowUnconfirmed: boolean;
  /** Outpoints the composer must not spend, whoever selects the inputs. */
  excludeUtxos?: string[];
}

/**
 * Execute a compose request with automatic UTXO fallback.
 *
 * Strategy:
 * 1. Try with inputs_set from mempool.space (respects user's unconfirmed setting)
 * 2. If "invalid UTXOs" error, remove those UTXOs and retry
 * 3. If still failing, retry without inputs_set but force confirmed-only
 *    (avoids Counterparty selecting stale unconfirmed UTXOs from its mempool)
 */
async function executeWithUtxoFallback(
  makeRequest: (options: ComposeRequestOptions) => Promise<ApiResponse>,
  inputsSet: string | undefined,
  allowUnconfirmed: boolean,
  endpoint: string
): Promise<ApiResponse> {
  // No inputs_set - just make the request with confirmed-only for safety
  if (!inputsSet) {
    try {
      return await makeRequest({ inputsSet: undefined, allowUnconfirmed: false });
    } catch (error) {
      throw wrapComposeError(error, endpoint);
    }
  }

  // Attempt 1: Try with full inputs_set (respects user's unconfirmed setting)
  try {
    return await makeRequest({ inputsSet, allowUnconfirmed });
  } catch (error) {
    // Not a composer complaining about the selection, so retrying with a different one — or with
    // none — would only widen what it is allowed to spend.
    if (error instanceof UnofferedInputsError) throw error;

    const errorMessage = getApiErrorMessage(error);

    // If it's a UTXO-related error, try fallbacks
    if (isUtxoError(errorMessage)) {
      const badUtxos = parseUtxosFromError(errorMessage || '');
      const filteredInputsSet = removeUtxosFromInputsSet(inputsSet, badUtxos);

      // Attempt 2: Try with filtered inputs_set (still respects user's setting)
      if (filteredInputsSet) {
        try {
          return await makeRequest({ inputsSet: filteredInputsSet, allowUnconfirmed });
        } catch (retryError) {
          // A response that broke the wallet's input policy is not a selection problem: handing
          // the composer free choice of inputs after it would only widen what it may spend.
          if (retryError instanceof UnofferedInputsError) throw retryError;
          // Otherwise fall through to attempt 3
        }
      }

      // Attempt 3: Let Counterparty API select, but force confirmed-only
      // This avoids issues where Counterparty's mempool has stale unconfirmed UTXOs
      try {
        return await makeRequest({ inputsSet: undefined, allowUnconfirmed: false });
      } catch (finalError) {
        throw wrapComposeError(finalError, endpoint);
      }
    }

    // Not a UTXO error - throw immediately
    throw wrapComposeError(error, endpoint);
  }
}

/**
 * The node's front door refuses a request line past 32,768 bytes, and its refusal carries no CORS
 * headers. The browser therefore blocks the response and `fetch` rejects as a failed request, so
 * the wallet reported "Network error. Please check your internet connection." for what was really
 * an oversized URL — the message sent a user checking their router over a 150KB image. Measured
 * against api.counterparty.io:4000: a 32,053-byte URL reached the application, 33,053 came back
 * 503 from the proxy with no `server` header, and past ~65,000 it is a bare 431.
 *
 * The margin under 32,768 covers what `url.length` does not — the request line's method and
 * version, and HTTP/2's encoded header block.
 */
const MAX_COMPOSE_URL_BYTES = 30_000;

/**
 * waitress refuses a form body past 512,000 bytes, answering 500 rather than a size error.
 * Measured the same way: a 491,610-byte body composed, 512,090 did not.
 */
const MAX_COMPOSE_BODY_BYTES = 500_000;

/**
 * The largest file an inscription can carry, for the upload forms to refuse before the user waits
 * on a compose that cannot finish. Derived from the transport rather than asserted next to it —
 * the forms claimed 400KB while anything past ~15KB failed on the wire.
 *
 * Binary content travels hex-encoded (`encodeInscriptionContent`), so a file costs twice its size
 * in the request, and the remaining parameters need a few hundred bytes more. Textual content is
 * sent verbatim and percent-encoded instead, which can cost more than double for non-ASCII;
 * `sendComposeRequest` measures the request that will actually be sent and is the check that
 * cannot be fooled by encoding.
 */
export const MAX_INSCRIPTION_FILE_BYTES = 240 * 1024;

/**
 * Send a compose request, as a POST once the query outgrows what a URL may carry.
 *
 * GET stays the default and is what every ordinary compose still sends: it is cacheable, and it is
 * legible in a network log. Only an inscription approaches the limit, because it carries its file
 * in the query string. Core reads the same parameters from a form-encoded body — repeated keys
 * included, so the MPMA array form survives the switch — and a body is not subject to the request
 * line's limit. `application/x-www-form-urlencoded` is a CORS-safelisted content type, so the POST
 * costs no preflight round trip.
 */
async function sendComposeRequest(
  apiUrl: string,
  query: string,
  endpoint: string
): Promise<ApiResponse> {
  const url = `${apiUrl}?${query}`;
  const fitsInUrl = url.length <= MAX_COMPOSE_URL_BYTES;

  // Said here, where the size is known, rather than left to the node: past the body limit it
  // answers 500 "Internal server error", which the error layer shows as a generic API failure.
  if (!fitsInUrl && query.length > MAX_COMPOSE_BODY_BYTES) {
    throw new CounterpartyApiError(
      'This inscription is too large for the Counterparty API to compose. Use a smaller file.',
      endpoint,
      {}
    );
  }

  // No Content-Type on the GET: it has no body, and the header would make every compose URL pay a
  // CORS preflight first. Paced by the node's gate at priority, so a 429 is waited out rather than
  // shown, and a compose never queues behind a screen's backlog of reads. A timed-out compose is not
  // sent again: the node spent the full minute on it once already.
  const retry = { retries: 1, retryOnTimeout: false };
  const response = await runCounterpartyRequest(() => fitsInUrl
    ? apiClient.get<ApiResponse | { error: string }>(url, retry)
    : apiClient.post<ApiResponse | { error: string }>(apiUrl, query, {
        ...retry,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }), { priority: true });

  if ('error' in response.data) {
    throw new CounterpartyApiError(response.data.error, endpoint, {});
  }
  return response.data as ApiResponse;
}

// ============================================================================
// Compose Functions
// ============================================================================

/**
 * Compose a transaction via the Counterparty API.
 */
/** How a composed transaction may be rearranged before it is verified and reviewed. */
export interface ComposeLayout {
  /**
   * Move the wallet's change to output 0. Only for shapes Counterparty reads without regard to
   * which address output comes first (a plain BTC send, a dispense); see `core/zeld/reorder.ts`.
   * With change first, ZELD on the inputs stays with the wallet and the transaction can hunt.
   */
  changeFirst?: boolean;
  /** With `changeFirst`, place change just after the data output instead of at output 0. */
  afterData?: boolean;
}

export async function composeTransaction<T extends Record<string, unknown>>(
  endpoint: string,
  paramsObj: T,
  sourceAddress: string,
  sat_per_vbyte: number,
  encoding?: string,
  layout: ComposeLayout = {},
): Promise<ApiResponse> {
  const validatedParams = toStringParams(paramsObj);
  const validatedFee = serializeDecimal(sat_per_vbyte, { min: 0.1, max: 5000, maxDecimals: 8 });
  // Core 11.5 returns an unsigned reveal the wallet signs with the source key; an older API cannot
  // compose one, so a Taproot request is refused before it is sent (`capabilities.ts`).
  if (encoding === 'taproot') await requireCounterpartyFeature('taprootReveals');
  const base = await getApiBase();
  const apiUrl = `${base}/v2/addresses/${sourceAddress}/compose/${endpoint}`;
  const settings = getActiveSettings();
  // Sent on every compose, read by core only when the message overflows an OP_RETURN and falls
  // back to bare multisig — where it becomes each data output's recovery key. Without it, core
  // scans the address's spends for a key, and a never-spent address has revealed none: every
  // long-data compose from a fresh wallet failed on "Pubkey not found". Harmless otherwise, and
  // it also pins the recovery key to a value the wallet chose, which is what lets verification
  // check it (`transactionSafety.ts`) instead of trusting whatever key the composer embedded.
  const multisigPubkey = getSourcePubkey(sourceAddress);
  // The wallet's locked coins, excluded from every attempt below whoever picks the inputs, and
  // refused if the composer spends one anyway.
  const locks = await lockedOutpoints(sourceAddress);

  const makeRequest = async ({ inputsSet, allowUnconfirmed, excludeUtxos }: ComposeRequestOptions): Promise<ApiResponse> => {
    const excluded = withLockedExcluded(locks, excludeUtxos);
    const params = new URLSearchParams(toStringParams({
      ...validatedParams,
      sat_per_vbyte: validatedFee,
      exclude_utxos_with_balances: 'true',
      allow_unconfirmed_inputs: allowUnconfirmed.toString(),
      disable_utxo_locks: 'true',
      verbose: 'true',
      ...(encoding && { encoding }),
      ...(inputsSet && { inputs_set: inputsSet }),
      ...(excluded.length > 0 ? { exclude_utxos: excluded.join(',') } : {}),
      ...(multisigPubkey && { multisig_pubkey: multisigPubkey }),
    }));

    const composed = await sendComposeRequest(apiUrl, params.toString(), endpoint);
    assertSpendsNoLockedCoin(composed.result?.rawtransaction ?? '', locks, endpoint);
    // Checked here, where the set actually sent is in scope: the fallbacks below send different
    // ones, and the last sends none at all.
    const inputCheck = checkInputPolicy({
      rawTransaction: composed.result?.rawtransaction ?? '',
      offeredInputs: inputsSet,
    });
    if (!inputCheck.ok) {
      throw new UnofferedInputsError(inputCheck.error ?? 'Unoffered inputs', endpoint);
    }
    return composed;
  };

  // A Taproot compose is never rearranged: its reveal spends output 0 of the commit's txid, so
  // moving change ahead of the commit output would strand the reveal.
  const arrange = (response: ApiResponse): ApiResponse =>
    layout.changeFirst && !carriesTaprootReveal(response.result)
      ? withComposedChangeFirst(response, sourceAddress, layout)
      : response;

  const selection = await trySelectUtxos(sourceAddress, settings.allowUnconfirmedTxs);
  const inputsSet = selection?.inputsSet;
  const composed = await executeWithUtxoFallback(makeRequest, inputsSet, settings.allowUnconfirmedTxs, endpoint)
    .catch((error: unknown) => { throw explainLockedShortfall(error, locks, selection?.totalValue ?? 0, endpoint); });
  return guardZeldExposure(arrange(composed), sourceAddress, endpoint, async (excludeUtxos) => {
    const recomposed = await executeWithUtxoFallback(
      (options) => makeRequest({ ...options, excludeUtxos }),
      inputsSet ? removeUtxosFromInputsSet(inputsSet, excludeUtxos) : undefined,
      settings.allowUnconfirmedTxs,
      endpoint,
    );
    return arrange(recomposed);
  });
}

/**
 * Compose a transaction with array parameters (e.g., MPMA sends).
 */
async function composeTransactionWithArrays<T extends Record<string, unknown>>(
  endpoint: string,
  paramsObj: T,
  arrayParams: { [key: string]: (string | boolean | undefined)[] | undefined },
  sourceAddress: string,
  sat_per_vbyte: number,
  encoding?: string
): Promise<ApiResponse> {
  const validatedParams = toStringParams(paramsObj);
  const validatedFee = serializeDecimal(sat_per_vbyte, { min: 0.1, max: 5000, maxDecimals: 8 });
  // Core 11.5 returns an unsigned reveal the wallet signs with the source key; an older API cannot
  // compose one, so a Taproot request is refused before it is sent (`capabilities.ts`).
  if (encoding === 'taproot') await requireCounterpartyFeature('taprootReveals');
  const base = await getApiBase();
  const apiUrl = `${base}/v2/addresses/${sourceAddress}/compose/${endpoint}`;
  const settings = getActiveSettings();
  // Same as composeTransaction: the recovery key for multisig-encoded data, which MPMA — this
  // path's caller — produces on almost every send.
  const multisigPubkey = getSourcePubkey(sourceAddress);
  const locks = await lockedOutpoints(sourceAddress);

  const makeRequest = async ({ inputsSet, allowUnconfirmed, excludeUtxos }: ComposeRequestOptions): Promise<ApiResponse> => {
    const excluded = withLockedExcluded(locks, excludeUtxos);
    const params = new URLSearchParams(toStringParams({
      ...validatedParams,
      sat_per_vbyte: validatedFee,
      exclude_utxos_with_balances: 'true',
      allow_unconfirmed_inputs: allowUnconfirmed.toString(),
      disable_utxo_locks: 'true',
      verbose: 'true',
      ...(encoding && { encoding }),
      ...(inputsSet && { inputs_set: inputsSet }),
      ...(excluded.length > 0 ? { exclude_utxos: excluded.join(',') } : {}),
      ...(multisigPubkey && { multisig_pubkey: multisigPubkey }),
    }));

    // Array params must be repeated plain keys: core's `query_params()` builds lists from
    // repeated keys and treats a PHP-style `memos[]` as a different, ignored parameter. A
    // form-encoded body carries repeated keys the same way, which is what lets the POST fallback
    // in `sendComposeRequest` serve this path too.
    let query = params.toString();
    for (const [key, values] of Object.entries(arrayParams)) {
      if (Array.isArray(values)) {
        for (const value of values) {
          query += `&${key}=${encodeURIComponent(String(value ?? ''))}`;
        }
      }
    }

    const composed = await sendComposeRequest(apiUrl, query, endpoint);
    assertSpendsNoLockedCoin(composed.result?.rawtransaction ?? '', locks, endpoint);
    // Checked here, where the set actually sent is in scope: the fallbacks below send different
    // ones, and the last sends none at all.
    const inputCheck = checkInputPolicy({
      rawTransaction: composed.result?.rawtransaction ?? '',
      offeredInputs: inputsSet,
    });
    if (!inputCheck.ok) {
      throw new UnofferedInputsError(inputCheck.error ?? 'Unoffered inputs', endpoint);
    }
    return composed;
  };

  const selection = await trySelectUtxos(sourceAddress, settings.allowUnconfirmedTxs);
  const inputsSet = selection?.inputsSet;
  const composed = await executeWithUtxoFallback(makeRequest, inputsSet, settings.allowUnconfirmedTxs, endpoint)
    .catch((error: unknown) => { throw explainLockedShortfall(error, locks, selection?.totalValue ?? 0, endpoint); });
  return guardZeldExposure(composed, sourceAddress, endpoint, (excludeUtxos) => executeWithUtxoFallback(
    (options) => makeRequest({ ...options, excludeUtxos }),
    inputsSet ? removeUtxosFromInputsSet(inputsSet, excludeUtxos) : undefined,
    settings.allowUnconfirmedTxs,
    endpoint,
  ));
}

/**
 * Compose a UTXO-based transaction (detach, move).
 * These don't use inputs_set since the source UTXO is specified directly. The composer adds fee
 * inputs of its own choosing from `sourceAddress`, so that address's locked coins are excluded.
 */
export async function composeUtxoTransaction<T extends Record<string, unknown>>(
  endpoint: string,
  paramsObj: T,
  sourceUtxo: string,
  sat_per_vbyte: number,
  encoding?: string,
  sourceAddress?: string,
): Promise<ApiResponse> {
  const validatedParams = toStringParams(paramsObj);
  const validatedFee = serializeDecimal(sat_per_vbyte, { min: 0.1, max: 5000, maxDecimals: 8 });
  // Core 11.5 returns an unsigned reveal the wallet signs with the source key; an older API cannot
  // compose one, so a Taproot request is refused before it is sent (`capabilities.ts`).
  if (encoding === 'taproot') await requireCounterpartyFeature('taprootReveals');
  const base = await getApiBase();
  const apiUrl = `${base}/v2/utxos/${sourceUtxo}/compose/${endpoint}`;

  // Get user's unconfirmed transaction preference
  const settings = getActiveSettings();
  const locks = sourceAddress ? await lockedOutpoints(sourceAddress) : new Map<string, never>();
  // The source is named by the request, never excluded: a locked source is refused below instead.
  const excluded = withLockedExcluded(locks).filter(outpoint => outpoint !== sourceUtxo.toLowerCase());

  const params = new URLSearchParams(toStringParams({
    ...validatedParams,
    sat_per_vbyte: validatedFee,
    exclude_utxos_with_balances: 'true',
    allow_unconfirmed_inputs: settings.allowUnconfirmedTxs.toString(),
    disable_utxo_locks: 'true',
    verbose: 'true',
    ...(encoding && { encoding }),
    ...(excluded.length > 0 ? { exclude_utxos: excluded.join(',') } : {}),
  }));

  try {
    // Routed through sendComposeRequest for the apiClient timeout (60s for /compose) and retry
    // logic, and for the POST fallback when the query outgrows a URL.
    const composed = await sendComposeRequest(apiUrl, params.toString(), endpoint);
    assertSpendsNoLockedCoin(composed.result?.rawtransaction ?? '', locks, endpoint);
    return composed;
  } catch (error: unknown) {
    if (error instanceof CounterpartyApiError) throw error;

    // Handle timeout errors specifically
    if (isApiErrorWithResponse(error)) {
      const statusCode = error.status ?? error.response?.status;
      if (error.code === 'TIMEOUT') {
        throw new CounterpartyApiError(
          'Transaction composition timed out',
          endpoint,
          { statusCode: statusCode ?? 408, cause: error instanceof Error ? error : undefined }
        );
      }
      if (error.response?.data?.error) {
        throw new CounterpartyApiError(error.response.data.error, endpoint, {
          statusCode,
          cause: error instanceof Error ? error : undefined,
        });
      }
    }

    const message = error instanceof Error ? error.message : 'Transaction composition failed';
    throw new CounterpartyApiError(message, endpoint, {
      statusCode: isApiErrorWithResponse(error) ? (error.status ?? error.response?.status) : undefined,
      cause: error instanceof Error ? error : undefined,
    });
  }
}

export async function composeBroadcast(options: BroadcastOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    text,
    value = '0',
    fee_fraction = '0',
    timestamp = Math.floor(Date.now() / 1000).toString(),
    sat_per_vbyte,
    max_fee,
    encoding,
    inscription,
    mime_type,
  } = options;
  const paramsObj = {
    text, value, fee_fraction, timestamp,
    ...(inscription && { inscription }),
    ...(mime_type && { mime_type }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('broadcast', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeBTCPay(options: BTCPayOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    order_match_id,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    order_match_id,
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('btcpay', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeBurn(options: BurnOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    quantity,
    overburn = false,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    quantity: serializeRawInteger(quantity),
    overburn: overburn.toString(),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('burn', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeCancel(options: CancelOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    offer_hash,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    offer_hash: offer_hash.trim(),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('cancel', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeDestroy(options: DestroyOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    quantity,
    tag,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    asset,
    quantity: serializeRawInteger(quantity),
    tag: tag || '',
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('destroy', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeDispenser(options: DispenserOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    give_quantity,
    escrow_quantity,
    mainchainrate,
    status = '0',
    open_address,
    oracle_address,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  // A close (status != 0) names no quantities: the close forms submit only the asset and the
  // status, so these three arrive undefined and core reads the zeros as "leave them alone" — the
  // packer in `pack/messages.ts` defaults them the same way for the same reason. An open must
  // still name all three; defaulting there would quietly compose a dispenser that gives nothing.
  const statusCode = serializeRawInteger(status);
  const dispenserQuantity = (value: string | number | undefined, field: string): string => {
    if (value === undefined || value === '') {
      if (statusCode === '0') throw new Error(`A dispenser needs a ${field}.`);
      return '0';
    }
    return serializeRawInteger(value);
  };
  const paramsObj = {
    asset,
    give_quantity: dispenserQuantity(give_quantity, 'give quantity'),
    escrow_quantity: dispenserQuantity(escrow_quantity, 'escrow quantity'),
    mainchainrate: dispenserQuantity(mainchainrate, 'price per dispense'),
    status: statusCode,
    ...(open_address && { open_address }),
    ...(oracle_address && { oracle_address }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('dispenser', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeDispense(options: DispenseOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    dispenser,
    quantity,
    encoding,
    pubkeys,
    sat_per_vbyte,
    max_fee,
  } = options;
  const paramsObj = {
    dispenser,
    quantity: serializeRawInteger(quantity),
    ...(pubkeys && { pubkeys }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  // A dispense credits whichever output pays the dispenser, so the buyer's change can come first
  // and keep any ZELD the inputs carry (proved on regtest in e2e/zeld/regtest-dispense-order).
  return composeTransaction('dispense', paramsObj, sourceAddress, sat_per_vbyte, encoding, { changeFirst: true });
}

export async function composeDividend(options: DividendOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    dividend_asset,
    quantity_per_unit,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    asset,
    dividend_asset,
    quantity_per_unit: serializeRawInteger(quantity_per_unit),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('dividend', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeIssuance(options: IssuanceOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    quantity,
    divisible,
    lock,
    reset,
    transfer_destination,
    description,
    sat_per_vbyte,
    max_fee,
    pubkeys,
    encoding,
    inscription,
    mime_type,
  } = options;
  // Boolean values are normalized upstream - convert to API string format
  // Always include divisible to avoid API defaulting to true when we want false
  const paramsObj = {
    asset,
    quantity: serializeRawInteger(quantity),
    divisible: divisible ? 'true' : 'false',
    lock: lock ? 'true' : 'false',
    reset: reset ? 'true' : 'false',
    ...(transfer_destination && { transfer_destination }),
    ...(description && { description }),
    ...(pubkeys && { pubkeys }),
    ...(inscription && { inscription }),
    ...(mime_type && { mime_type }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('issuance', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeMPMA(options: MPMAOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    assets,
    destinations,
    quantities,
    memos,
    memos_are_hex,
    memo,
    memo_is_hex,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  if (
    !Array.isArray(assets) ||
    !Array.isArray(destinations) ||
    !Array.isArray(quantities) ||
    assets.length !== destinations.length ||
    assets.length !== quantities.length
  ) {
    throw new Error('Assets, destinations, and quantities must be arrays of the same length.');
  }

  if (memos && memos.some((memo) => memo !== '')) {
    // Core applies one `memos_are_hex` flag to every memo in the list, so a mix of hex and text
    // memos cannot be expressed over the API and must be rejected before compose.
    const hexFlags = new Set((memos_are_hex ?? []).filter((_, i) => memos[i] !== ''));
    if (hexFlags.size > 1) {
      throw new Error(
        'MPMA memos must be all hex or all text: the API applies a single memos_are_hex flag to every memo.'
      );
    }
    // Core requires exactly one memos entry per send; empty entries mean "no memo for this send".
    if (memos.length !== assets.length) {
      throw new Error('The number of memos must equal the number of sends.');
    }
    return composeTransactionWithArrays('mpma', {
      assets: assets.join(','),
      destinations: destinations.join(','),
      quantities: quantities.map(q => serializeRawInteger(q)).join(','),
      memos_are_hex: (hexFlags.values().next().value ?? false).toString(),
      ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
    }, { memos }, sourceAddress, sat_per_vbyte, encoding);
  }

  const paramsObj = {
    assets: assets.join(','),
    destinations: destinations.join(','),
    quantities: quantities.map(q => serializeRawInteger(q)).join(','),
    ...(memo && { memo, memo_is_hex: (memo_is_hex ?? false).toString() }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('mpma', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeOrder(options: OrderOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    give_asset,
    give_quantity,
    get_asset,
    get_quantity,
    expiration,
    fee_required = 0,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  if (expiration < 0 || expiration > MAX_ORDER_EXPIRATION) {
    throw new Error(`Order expiration must be between 0 and ${MAX_ORDER_EXPIRATION} blocks.`);
  }
  // The v11.1 indefinite_orders gate covers both never-expiring orders and
  // finite expirations above the old 8064-block policy cap.
  if (expiration === 0 || expiration > LEGACY_MAX_ORDER_EXPIRATION) {
    await requireCounterpartyFeature('indefiniteOrders');
  }

  const paramsObj = {
    give_asset,
    give_quantity: serializeRawInteger(give_quantity),
    get_asset,
    get_quantity: serializeRawInteger(get_quantity),
    expiration: serializeRawInteger(expiration),
    fee_required: serializeRawInteger(fee_required),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('order', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeSend(options: SendOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    destination,
    asset,
    quantity,
    memo,
    memo_is_hex,
    no_dispense,
    more_outputs,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    destination,
    asset,
    quantity: serializeRawInteger(quantity),
    ...(memo !== undefined ? { memo } : {}),
    ...(memo_is_hex !== undefined ? { memo_is_hex: memo_is_hex.toString() } : {}),
    ...(no_dispense !== undefined ? { no_dispense: no_dispense.toString() } : {}),
    ...(more_outputs ? { more_outputs } : {}),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  // A plain BTC send carries no Counterparty message, so its outputs may sit in any order; change
  // first keeps ZELD with the wallet. An asset send puts its data output first already, and its
  // extra BTC outputs (`more_outputs`) have no positional meaning, so change goes right after
  // the data.
  const layout = asset === 'BTC' ? { changeFirst: true } : { changeFirst: true, afterData: true };
  return composeTransaction('send', paramsObj, sourceAddress, sat_per_vbyte, encoding, layout);
}

/**
 * Extended send options that support multiple destinations (MPMA convenience).
 * When `destinations` contains multiple comma-separated addresses, automatically
 * converts to an MPMA transaction with the same asset/quantity/memo for each.
 */
export interface SendOrMPMAOptions extends SendOptions {
  destinations?: string; // Comma-separated list for MPMA
}

/**
 * Compose a send transaction, automatically using MPMA when multiple destinations provided.
 * This provides a convenient UX where users can add multiple destinations in the send form.
 */
export async function composeSendOrMPMA(options: SendOrMPMAOptions): Promise<ApiResponse> {
  const { destinations, ...sendOptions } = options;

  // Check if we have multiple destinations (MPMA)
  if (destinations && destinations.includes(',')) {
    const destArray = destinations.split(',').map((d: string) => d.trim());

    // Same asset/quantity for each destination; a memo shared by every send travels once as the
    // whole-send `memo` param.
    const mpmaOptions: MPMAOptions = {
      sourceAddress: options.sourceAddress,
      assets: destArray.map(() => options.asset),
      destinations: destArray,
      quantities: destArray.map(() => serializeRawInteger(options.quantity)),
      sat_per_vbyte: options.sat_per_vbyte,
      ...(options.encoding && { encoding: options.encoding }),
      ...(options.memo && {
        memo: options.memo,
        memo_is_hex: options.memo_is_hex ?? false,
      })
    };

    const response = await composeMPMA(mpmaOptions);
    response.result.name = 'mpma';
    return response;
  }

  // Single destination - regular send
  const response = await composeSend(sendOptions);
  response.result.name = 'send';
  // Preserve more_outputs in result for review page display
  if (sendOptions.more_outputs) {
    response.result.params.more_outputs = sendOptions.more_outputs;
  }
  return response;
}

export async function composeSweep(options: SweepOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    destination,
    flags,
    memo = '',
    more_outputs,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    destination,
    flags: serializeRawInteger(flags),
    memo,
    ...(more_outputs ? { more_outputs } : {}),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  const response = await composeTransaction('sweep', paramsObj, sourceAddress, sat_per_vbyte, encoding);
  if (more_outputs && response.result?.params) {
    response.result.params.more_outputs = more_outputs;
  }
  return response;
}

export async function composeFairminter(options: FairminterOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    asset_parent,
    lot_price = 0,
    lot_size = 1,
    max_mint_per_tx = 0,
    max_mint_per_address = 0,
    hard_cap = 0,
    premint_quantity = 0,
    start_block = 0,
    end_block = 0,
    soft_cap = 0,
    soft_cap_deadline_block = 0,
    minted_asset_commission = 0.0,
    burn_payment = false,
    lock_description = false,
    lock_quantity = false,
    divisible = true,
    description = '',
    encoding = 'auto',
    sat_per_vbyte,
    max_fee,
    pubkeys,
    inscription,
    mime_type,
    pool_quantity = 0,
    lp_asset,
  } = options;
  // Boolean values are normalized upstream - convert to API string format
  const paramsObj = {
    asset,
    ...(asset_parent && { asset_parent }),
    lot_price: serializeRawInteger(lot_price),
    lot_size: serializeRawInteger(lot_size),
    max_mint_per_tx: serializeRawInteger(max_mint_per_tx),
    max_mint_per_address: serializeRawInteger(max_mint_per_address),
    hard_cap: serializeRawInteger(hard_cap),
    premint_quantity: serializeRawInteger(premint_quantity),
    start_block: serializeRawInteger(start_block),
    end_block: serializeRawInteger(end_block),
    soft_cap: serializeRawInteger(soft_cap),
    soft_cap_deadline_block: serializeRawInteger(soft_cap_deadline_block),
    minted_asset_commission: minted_asset_commission.toString(),
    burn_payment: burn_payment ? 'true' : 'false',
    lock_description: lock_description ? 'true' : 'false',
    lock_quantity: lock_quantity ? 'true' : 'false',
    divisible: divisible ? 'true' : 'false',
    pool_quantity: serializeRawInteger(pool_quantity),
    ...(lp_asset && { lp_asset }),
    ...(description && { description }),
    ...(pubkeys && { pubkeys }),
    ...(inscription && { inscription }),
    ...(mime_type && { mime_type }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('fairminter', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composeFairmint(options: FairmintOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    quantity = 0,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    asset,
    quantity: serializeRawInteger(quantity),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('fairmint', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composePoolDeposit(options: PoolDepositOptions): Promise<ApiResponse> {
  await requireCounterpartyFeature('ammPools');

  const {
    sourceAddress,
    asset_a,
    asset_b,
    quantity_a,
    quantity_b,
    min_lp_quantity = 0,
    lp_asset,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    asset_a,
    asset_b,
    quantity_a: serializeRawInteger(quantity_a),
    quantity_b: serializeRawInteger(quantity_b),
    min_lp_quantity: serializeRawInteger(min_lp_quantity),
    ...(lp_asset && { lp_asset }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  return composeTransaction('pooldeposit', paramsObj, sourceAddress, sat_per_vbyte, encoding);
}

export async function composePoolWithdraw(options: PoolWithdrawOptions): Promise<ApiResponse> {
  await requireCounterpartyFeature('ammPools');

  const {
    sourceAddress,
    asset_a,
    asset_b,
    quantity,
    min_quantity_a = 0,
    min_quantity_b = 0,
    lp_asset,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    ...(asset_a && { asset_a }),
    ...(asset_b && { asset_b }),
    quantity: serializeRawInteger(quantity),
    min_quantity_a: serializeRawInteger(min_quantity_a),
    min_quantity_b: serializeRawInteger(min_quantity_b),
    ...(lp_asset && { lp_asset }),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  const response = await composeTransaction('poolwithdraw', paramsObj, sourceAddress, sat_per_vbyte, encoding);
  if (lp_asset && response.result?.params) {
    response.result.params.lp_asset = lp_asset;
  }
  return response;
}

export async function composeAttach(options: AttachOptions): Promise<ApiResponse> {
  const {
    sourceAddress,
    asset,
    quantity,
    utxo_value, // Note: utxo_value is disabled after block 871900
    destination_vout,
    sat_per_vbyte,
    max_fee,
    encoding,
  } = options;
  const paramsObj = {
    asset,
    quantity: serializeRawInteger(quantity),
    ...(utxo_value !== undefined ? { utxo_value: serializeRawInteger(utxo_value) } : {}),
    ...(destination_vout !== undefined ? { destination_vout: serializeRawInteger(destination_vout) } : {}),
    ...(max_fee !== undefined && { max_fee: serializeRawInteger(max_fee) }),
  };
  const composed = await composeTransaction('attach', paramsObj, sourceAddress, sat_per_vbyte, encoding);
  if (destination_vout !== undefined || utxo_value !== undefined) return composed;
  // Unless the caller chose the output, attach to one after the change so ZELD stays on the
  // change rather than on the asset's UTXO. Counterparty validated the attach just above; its API
  // takes `destination_vout` as a string while its validator wants an integer, so the named
  // layout only composes with validation off, and nothing but the output index differs. Change
  // goes right after the data, as on an asset send. If the named compose fails or has no change
  // to put first, the validated default stands.
  try {
    const layout = zeldAttachParams(sourceAddress);
    const named = await composeTransaction(
      'attach',
      { ...paramsObj, ...layout, validate: 'false' },
      sourceAddress,
      sat_per_vbyte,
      encoding,
      { changeFirst: true, afterData: true },
    );
    if (attachLayoutHolds(named, sourceAddress)) {
      // The output this request asked for, so the message is verified against it.
      recordComposerChoices(named, { destination_vout: layout.destination_vout });
      return named;
    }
  } catch {
    // The validated default compose is returned below.
  }
  return composed;
}

export async function composeDetach(options: DetachOptions): Promise<ApiResponse> {
  const {
    sourceUtxo,
    sourceAddress,
    destination,
    sat_per_vbyte,
    encoding,
  } = options;
  const paramsObj = {
    ...(destination && { destination }),
  };
  const composed = await composeUtxoTransaction('detach', paramsObj, sourceUtxo, sat_per_vbyte, encoding, sourceAddress);
  // ZELD on the detached output lands on the change; when there is none, on a small output asked
  // for here.
  return withDetachZeldKept(composed, sourceUtxo, sourceAddress, (extra) =>
    composeUtxoTransaction('detach', { ...paramsObj, ...extra }, sourceUtxo, sat_per_vbyte, encoding, sourceAddress));
}

export async function composeMove(options: MoveOptions): Promise<ApiResponse> {
  const {
    sourceUtxo,
    sourceAddress,
    destination,
    sat_per_vbyte,
    encoding,
  } = options;
  const paramsObj = {
    destination,
    utxo_value: moveOutputSats(destination),
  };
  const composed = await composeUtxoTransaction('movetoutxo', paramsObj, sourceUtxo, sat_per_vbyte, encoding, sourceAddress);
  // A move pays the destination first, so ZELD on the source output would go with the assets.
  await assertUtxoCarriesNoZeld(sourceUtxo, 'movetoutxo');
  assertMoveOutputs(composed.result.rawtransaction, destination, sourceAddress);
  return composed;
}
