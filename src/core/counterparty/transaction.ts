/**
 * Counterparty Transaction Decoding Utilities
 *
 * Handles decoding Bitcoin transactions via Counterparty API and
 * unpacking Counterparty protocol messages from OP_RETURN data.
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { API_TIMEOUTS, apiClient } from '@/core/api/client';
import { decodeAddressFromScript } from '@/core/bitcoin/address';
import { parseConsensusTransaction } from '@/core/bitcoin/rawTransaction';
import { noTrustedPrevout, type TrustedPrevoutResolver } from '@/core/bitcoin/trustedPrevout';
import { fetchPreviousRawTransaction } from '@/core/bitcoin/utxo';
import { fetchAssetDetails, runCounterpartyRequest } from '@/core/counterparty/api';
import {
  getCachedApiValue,
  METADATA_CACHE_TTL_MS,
  setCachedApiValue,
} from '@/core/counterparty/apiCache';
import { type DescribableMessage, describeMessage } from '@/core/counterparty/describe';
import { COUNTERPARTY_PREFIX_HEX } from '@/core/counterparty/unpack/messageTypes';
import { formatAmount } from '@/core/format';
import { fromSatoshis, toSafeInteger } from '@/core/numeric';
import { getActiveSettings } from '@/core/settings';

/**
 * Counterparty message decoded from OP_RETURN
 */
export interface CounterpartyMessage {
  messageType: string;     // e.g., "enhanced_send", "order", "dispenser"
  messageTypeId: number;
  messageData: Record<string, unknown>;
  /** Human-readable description of what this message does */
  description: string;
}

/**
 * Decoded Bitcoin transaction from Counterparty API
 */
export interface DecodedBitcoinTransaction {
  txid: string;
  size?: number;
  vsize?: number;
  weight?: number;
  vin: Array<{
    txid: string;
    vout: number;
    scriptSig?: { asm: string; hex: string };
  }>;
  vout: Array<{
    value: number;
    n: number;
    scriptPubKey: {
      asm: string;
      hex: string;
      address?: string;
      type: string;
    };
  }>;
}

/**
 * Unpacked Counterparty data result
 */
export interface UnpackedCounterpartyData {
  message_type: string;
  message_type_id: number;
  message_data: Record<string, unknown>;
}

/**
 * Call Counterparty API to decode a raw transaction
 */
export async function decodeRawTransaction(
  rawTxHex: string,
  verbose: boolean = true
): Promise<DecodedBitcoinTransaction> {
  const settings = getActiveSettings();
  const apiBase = settings.counterpartyApiBase || 'https://api.counterparty.io';

  const url = `${apiBase}/v2/bitcoin/transactions/decode`;
  const params = new URLSearchParams({
    rawtx: rawTxHex,
    verbose: verbose.toString(),
  });

  // Paced with the node's other requests, ahead of queued reads: a review screen waits on this.
  // No Content-Type: a GET has no body, and the header would force a CORS preflight.
  const response = await runCounterpartyRequest(() => apiClient.get<{ result: DecodedBitcoinTransaction }>(`${url}?${params}`, {
    timeout: API_TIMEOUTS.DEFAULT,
    retries: 1,
  }), { priority: true });

  if (response.status !== 200 || !response.data?.result) {
    throw new Error('Failed to decode transaction');
  }

  return response.data.result;
}

/** Parent transactions fetched at once while resolving input values. */
const PARENT_FETCH_CONCURRENCY = 4;

/** A resolved previous output: what an input is actually spending. */
export interface InputPrevout {
  value: number;
  /** Owning address, when the source API could attribute the script. */
  address?: string;
  /** The output script, hex, when the source supplied it. */
  scriptPubKey?: string;
}

/**
 * Look up input values for a decoded transaction.
 * Returns a map of "txid:vout" → satoshi value.
 */
export async function fetchInputValues(
  inputs: Array<{ txid: string; vout: number }>,
  resolveTrustedPrevout: TrustedPrevoutResolver = noTrustedPrevout
): Promise<Map<string, number>> {
  const prevouts = await fetchInputPrevouts(inputs, resolveTrustedPrevout);
  return new Map([...prevouts].map(([key, prevout]) => [key, prevout.value]));
}

/**
 * Look up both the value and the owning address of each input's previous
 * output. The address matters because a movement summary that cannot tell
 * whose input it is has to report the net effect as undetermined.
 */
export async function fetchInputPrevouts(
  inputs: Array<{ txid: string; vout: number }>,
  resolveTrustedPrevout: TrustedPrevoutResolver = noTrustedPrevout
): Promise<Map<string, InputPrevout>> {
  const values = new Map<string, InputPrevout>();

  // Resolve our own just-broadcast change locally first. The provider broadcast path stores these
  // prevouts from the signed parent bytes, so fee and movement review do not briefly become
  // unknown while public Bitcoin indexers catch up.
  await Promise.all(inputs.map(async (input) => {
    const prevout = await resolveTrustedPrevout(input.txid, input.vout);
    if (!prevout) return;
    values.set(`${input.txid}:${input.vout}`, {
      value: prevout.value,
      address: prevout.address,
      ...(prevout.scriptPubKey ? { scriptPubKey: prevout.scriptPubKey } : {}),
    });
  }));

  // Every other value is read from the parent transaction's own bytes, checked against the txid
  // asked for. An explorer's decoded JSON is not tied to any txid, and for a legacy input it is the
  // only thing bounding the fee — that sighash does not commit to amounts — so a source that
  // misstated a value could hide a fee the signer would then pay. The bytes are the same ones the
  // signer fetches (`fetchPreviousRawTransaction` caches them), so signing pays nothing extra.
  const unresolvedInputs = inputs.filter((input) => !values.has(`${input.txid}:${input.vout}`));
  const uniqueTxids = [...new Set(unresolvedInputs.map(i => i.txid.toLowerCase()))];

  const resolveParent = async (txid: string): Promise<void> => {
    const rawHex = await fetchPreviousRawTransaction(txid).catch(() => null);
    if (!rawHex) return;
    let parent: ReturnType<typeof parseConsensusTransaction>;
    try {
      parent = parseConsensusTransaction(rawHex);
    } catch {
      return;
    }
    // Bytes for some other transaction say nothing about this one's outputs.
    if (parent.id !== txid) return;

    for (const input of unresolvedInputs) {
      if (input.txid.toLowerCase() !== txid) continue;
      // An index the parent does not have resolves nothing, and must not throw: the parents
      // fetched alongside this one still count.
      const output = Number.isSafeInteger(input.vout) && input.vout >= 0 && input.vout < parent.outputsLength
        ? parent.getOutput(input.vout)
        : undefined;
      const value = output?.amount === undefined ? undefined : toSafeInteger(output.amount);
      if (!output?.script || value === undefined) continue;
      const scriptPubKey = bytesToHex(output.script);
      const address = decodeAddressFromScript(scriptPubKey);
      values.set(`${input.txid}:${input.vout}`, { value, ...(address ? { address } : {}), scriptPubKey });
    }
  };

  // A few parents at a time: a transaction with many inputs would otherwise burst the explorers.
  for (let start = 0; start < uniqueTxids.length; start += PARENT_FETCH_CONCURRENCY) {
    await Promise.all(uniqueTxids.slice(start, start + PARENT_FETCH_CONCURRENCY).map(resolveParent));
  }

  return values;
}

const inFlightUnpacks = new Map<string, Promise<UnpackedCounterpartyData | null>>();

/**
 * Call Counterparty API to unpack a data hex payload.
 *
 * Unpack results are deterministic for a given `(apiBase, dataHex, verbose)` tuple, so successful
 * decodes are deduplicated in flight and cached (including across popup/background via the session
 * cache backing) to avoid re-hitting `/v2/transactions/unpack` on approval re-renders or retries.
 */
export async function unpackCounterpartyData(
  dataHex: string,
  verbose: boolean = true
): Promise<UnpackedCounterpartyData | null> {
  const settings = getActiveSettings();
  const apiBase = settings.counterpartyApiBase || 'https://api.counterparty.io';
  const cacheKey = `${apiBase}/v2/transactions/unpack?verbose=${verbose}&datahex=${dataHex.toLowerCase()}`;

  const cached = await getCachedApiValue<UnpackedCounterpartyData>(cacheKey);
  if (cached !== null) {
    return cached;
  }

  const existing = inFlightUnpacks.get(cacheKey);
  if (existing) return existing;

  const url = `${apiBase}/v2/transactions/unpack`;
  const params = new URLSearchParams({
    datahex: dataHex,
    verbose: verbose.toString(),
  });

  const pending = (async (): Promise<UnpackedCounterpartyData | null> => {
    try {
      const response = await runCounterpartyRequest(() => apiClient.get<{ result: UnpackedCounterpartyData }>(`${url}?${params}`, {
        timeout: API_TIMEOUTS.DEFAULT,
        retries: 1,
      }), { priority: true });

      if (response.status !== 200 || !response.data?.result) {
        return null;
      }

      const result = response.data.result;

      // Check for unpack errors
      if (result.message_data?.error) {
        console.warn('Counterparty unpack error:', result.message_data.error);
        return null;
      }

      setCachedApiValue(cacheKey, result, METADATA_CACHE_TTL_MS);
      return result;
    } catch (err) {
      console.warn('Failed to unpack Counterparty data:', err);
      return null;
    }
  })();

  inFlightUnpacks.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    if (inFlightUnpacks.get(cacheKey) === pending) {
      inFlightUnpacks.delete(cacheKey);
    }
  }
}

/**
 * Generate human-readable description for a Counterparty message
 */
export function describeCounterpartyMessage(
  messageType: string,
  messageData: Record<string, unknown>
): string {
  const described = describeMessage(messageType, fromApiDecode(messageData));
  // The generic form is kept only for a type the shared describer does not cover, so an
  // unrecognised message still says something rather than rendering blank.
  return described ?? `Counterparty ${messageType} transaction`;
}

/**
 * Adapt an API decode into the shared describer's view.
 *
 * The endpoint uses snake_case and carries `*_info` divisibility, so this is where quantities can
 * be rendered in display units. Where divisibility is absent the quantity is labelled rather than
 * guessed — printing a bare integer reads as an amount and is off by 1e8 for a divisible asset.
 */
function fromApiDecode(messageData: Record<string, unknown>): DescribableMessage {
  const infoFor = (assetField?: string): Record<string, unknown> | undefined => {
    const key = assetField ? `${assetField}_info` : 'asset_info';
    return messageData[key] as Record<string, unknown> | undefined;
  };

  /** Map a value back to the field it came from, so the right `*_info` is consulted. */
  const assetFieldOf = (asset?: string): string | undefined => {
    for (const key of Object.keys(messageData)) {
      if ((key === 'asset' || key.endsWith('_asset') || key === 'asset_a' || key === 'asset_b')
        && messageData[key] === asset) {
        return key;
      }
    }
    return undefined;
  };

  const format = (quantity: unknown, asset?: string): string => {
    if (quantity == null) return '?';

    // A normalized value from the endpoint is already in display units.
    const field = assetFieldOf(asset);
    const normalizedKey = field === 'asset' || field === undefined ? 'quantity_normalized' : null;
    if (normalizedKey && messageData[normalizedKey] != null) {
      return String(messageData[normalizedKey]);
    }

    const divisible = infoFor(field)?.divisible;
    if (divisible === true) return fromSatoshis(String(quantity));
    const whole = formatAmount({ value: BigInt(String(quantity)).toString(), maximumFractionDigits: 0 });
    if (divisible === false) return whole;
    return `${whole} (base units)`;
  };

  /**
   * The display-unit value as a bare number string, for figures that are divided rather than shown.
   *
   * Deliberately not `format`'s output with the separators stripped: that output can carry a
   * "(base units)" caveat, and parsing a number back out of it would turn an honest
   * "we do not know the scale" into NaN or, worse, a plausible wrong number.
   */
  const numeric = (quantity: unknown, asset?: string): string | undefined => {
    if (quantity == null) return undefined;
    const field = assetFieldOf(asset);
    const divisible = infoFor(field)?.divisible;
    if (divisible === true) return fromSatoshis(String(quantity), { removeTrailingZeros: true });
    if (divisible === false) return BigInt(String(quantity)).toString();
    return undefined;
  };

  const name = (asset?: string): string => {
    const info = infoFor(assetFieldOf(asset));
    const longname = info?.asset_longname;
    if (typeof longname === 'string' && longname) return longname;

    // Core resolves an asset name through a ledger lookup and `get_asset_name` returns 0 for an
    // asset the node does not know, which the endpoint serializes as the number 0. Rendering that
    // as the name produced "Deposit liquidity: 1.00000000 XCP and 200,000,000 base units 0" — a
    // sentence in which 0 reads as an asset. The same marker already had to be handled in the
    // comparator, where it was reported as tampering.
    //
    // The bytes do name the asset: the local unpack derives it arithmetically from the id. Until
    // the two sources are merged, an unresolvable name is stated as unknown rather than printed.
    const text = String(asset ?? '');
    return text === '' || text === '0' ? 'an unnamed asset' : text;
  };

  const num = (key: string): number | undefined =>
    messageData[key] == null ? undefined : Number(messageData[key]);

  return {
    asset: messageData.asset as string | undefined,
    quantity: messageData.quantity,
    // `/v2/transactions/unpack` names the recipient `address` for both send variants while sweep
    // and utxo use `destination`, so both keys are read rather than assuming one shape.
    destination: (messageData.address ?? messageData.destination) as string | undefined,
    giveAsset: messageData.give_asset as string | undefined,
    giveQuantity: messageData.give_quantity,
    getAsset: messageData.get_asset as string | undefined,
    getQuantity: messageData.get_quantity,
    expiration: num('expiration'),
    escrowQuantity: messageData.escrow_quantity,
    mainchainrate: messageData.mainchainrate,
    dividendAsset: messageData.dividend_asset as string | undefined,
    quantityPerUnit: messageData.quantity_per_unit,
    offerHash: messageData.offer_hash as string | undefined,
    text: (messageData.text ?? messageData.description) as string | undefined,
    assetA: messageData.asset_a as string | undefined,
    quantityA: messageData.quantity_a,
    assetB: messageData.asset_b as string | undefined,
    quantityB: messageData.quantity_b,
    recipientCount: Array.isArray(messageData) ? messageData.length : undefined,
    subassetLongname: messageData.asset_longname as string | undefined,
    dispenserStatus: num('status'),
    // Issuance switches travel in the message itself, so the describer can scale the issued
    // quantity by the flag being signed instead of falling back to the base-units caveat.
    divisible: messageData.divisible as boolean | undefined,
    lock: messageData.lock as boolean | undefined,
    reset: messageData.reset as boolean | undefined,
    minLpQuantity: messageData.min_lp_quantity,
    minQuantityA: messageData.min_quantity_a,
    minQuantityB: messageData.min_quantity_b,
    price: messageData.price,
    quantityByPrice: messageData.quantity_by_price,
    maxMintPerTx: messageData.max_mint_per_tx,
    maxMintPerAddress: messageData.max_mint_per_address,
    hardCap: messageData.hard_cap,
    softCap: messageData.soft_cap,
    premintQuantity: messageData.premint_quantity,
    startBlock: num('start_block'),
    endBlock: num('end_block'),
    softCapDeadlineBlock: num('soft_cap_deadline_block'),
    mintedAssetCommissionInt: messageData.minted_asset_commission_int,
    burnPayment: messageData.burn_payment as boolean | undefined,
    poolQuantity: messageData.pool_quantity,
    lockDescription: messageData.lock_description as boolean | undefined,
    lockQuantity: messageData.lock_quantity as boolean | undefined,
    format,
    numeric,
    name,
  };
}

/**
 * Check if OP_RETURN data contains Counterparty prefix
 */
export function hasCounterpartyPrefix(opReturnData: string): boolean {
  return opReturnData.includes(COUNTERPARTY_PREFIX_HEX);
}

/**
 * Find all asset field names in messageData using Counterparty naming convention.
 * Fields are either 'asset' or end with '_asset' (e.g., 'give_asset', 'get_asset', 'dividend_asset').
 */
function findAssetFields(data: Record<string, unknown>): string[] {
  // `asset_a` and `asset_b` (pool deposit and withdraw) match neither rule — they start with
  // `asset_` rather than ending with `_asset` — so pool messages were enriched with nothing at
  // all, not even the BTC/XCP shortcut below, and their quantities fell through to the raw-integer
  // branch. A 1.5 XCP deposit read "150,000,000 XCP" on the signing screen.
  return Object.keys(data).filter(
    k => k === 'asset' || k.endsWith('_asset') || k === 'asset_a' || k === 'asset_b'
  );
}

/**
 * Enrich messageData with asset divisibility info.
 * The unpack endpoint doesn't include _info or _normalized fields, so we
 * inject known divisibility for BTC/XCP and fetch from the API for the rest.
 * This allows describeCounterpartyMessage's q() helper to normalize quantities correctly.
 */
async function enrichWithAssetInfo(data: Record<string, unknown>): Promise<void> {
  const assetFields = findAssetFields(data);

  // BTC and XCP are always divisible (protocol-level) — inject directly
  for (const field of assetFields) {
    const name = String(data[field] ?? '').toUpperCase();
    if (name === 'BTC' || name === 'XCP') {
      data[`${field}_info`] = { divisible: true };
    }
  }

  // Fetch divisibility for remaining assets that still need it
  const needsLookup = assetFields
    .filter(f => !data[`${f}_info`])
    .map(f => String(data[f] ?? ''))
    .filter(Boolean);

  if (needsLookup.length === 0) return;

  const unique = [...new Set(needsLookup)];
  const infos = await Promise.all(
    unique.map(a => fetchAssetDetails(a).catch(() => null))
  );

  for (let i = 0; i < unique.length; i++) {
    if (infos[i]) {
      for (const field of assetFields) {
        if (String(data[field]) === unique[i]) {
          data[`${field}_info`] = {
            divisible: infos[i]!.divisible,
            asset_longname: infos[i]!.asset_longname,
          };
        }
      }
    }
  }
}

/** A single mpma_send recipient, resolved from the local unpack. */
export interface MpmaRecipient {
  address: string;
  asset: string;
  /** Display quantity, or the raw integer marked unconfirmed when divisibility is unknown. */
  quantity: string;
}

/**
 * Resolve the recipients of an mpma_send from locally decoded bytes.
 *
 * This type cannot be described from the API. `/v2/transactions/unpack` renders an mpma_send
 * payload as a bare array rather than an object — so every keyed lookup misses and the headline
 * fell through to "Counterparty mpma_send transaction" — and that array has been observed to
 * carry only the first send of a multi-send message. Describing it from the API would therefore
 * name one recipient and silently drop the rest.
 *
 * MPMA destinations travel inside the payload, not as BTC outputs, so unlike an ordinary send
 * they never appear in the outputs list either. If the approval screen does not read them out of
 * the bytes, nothing on it says who is being paid.
 */
export async function resolveMpmaRecipients(
  sends: Array<{ asset: string; destination: string; quantity: bigint }>
): Promise<MpmaRecipient[]> {
  const unique = [...new Set(sends.map(s => s.asset))];
  const divisibility = new Map<string, boolean | null>();

  await Promise.all(
    unique.map(async (asset) => {
      const upper = asset.toUpperCase();
      if (upper === 'XCP' || upper === 'BTC') {
        divisibility.set(asset, true);
        return;
      }
      const info = await fetchAssetDetails(asset).catch(() => null);
      divisibility.set(asset, info ? info.divisible : null);
    })
  );

  return sends.map((send) => {
    const divisible = divisibility.get(send.asset);
    return {
      address: send.destination,
      asset: send.asset,
      // An unknown divisibility is labelled rather than guessed: rendering base units as a
      // decimal (or the reverse) misstates the amount by eight orders of magnitude.
      quantity:
        divisible === true
          ? fromSatoshis(send.quantity.toString())
          : divisible === false
            ? formatAmount({ value: send.quantity.toString(), maximumFractionDigits: 0 })
            : `${send.quantity.toString()} (base units)`,
    };
  });
}

/** Headline for an mpma_send, built from {@link resolveMpmaRecipients}. */
export function describeMpmaSend(recipients: MpmaRecipient[]): string {
  if (recipients.length === 1) {
    const only = recipients[0]!;
    return `Send ${only.quantity} ${only.asset} to ${only.address}`;
  }
  return `Send to ${recipients.length} recipients`;
}

/**
 * Decode Counterparty message from datahex (decrypted OP_RETURN payload with CNTRPRTY prefix).
 * Enriches messageData with asset divisibility info for display normalization.
 * Returns null if unpacking fails.
 */
export async function decodeCounterpartyMessage(
  dataHex: string
): Promise<CounterpartyMessage | null> {
  try {
    const unpacked = await unpackCounterpartyData(dataHex, true);
    if (!unpacked) {
      return null;
    }

    // Enrich with asset divisibility info before generating description
    await enrichWithAssetInfo(unpacked.message_data);

    return {
      messageType: unpacked.message_type,
      messageTypeId: unpacked.message_type_id,
      messageData: unpacked.message_data,
      description: describeCounterpartyMessage(unpacked.message_type, unpacked.message_data),
    };
  } catch {
    return null;
  }
}

