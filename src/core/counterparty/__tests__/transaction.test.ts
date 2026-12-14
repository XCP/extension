import { asBaseUnits, asDisplayUnits } from '@/core/numeric';

/**
 * Tests for Counterparty Transaction Decoding Utilities
 *
 * Tests decodeRawTransaction, fetchInputValues, decodeCounterpartyMessage,
 * describeCounterpartyMessage, hasCounterpartyPrefix, and enrichWithAssetInfo.
 */

import * as btc from '@scure/btc-signer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import { clearApiStatus } from '@/core/api/status';
import { fetchPreviousRawTransaction } from '@/core/bitcoin/utxo';
import { clearSharedApiCache } from '@/core/counterparty/apiCache';
import { getActiveSettings } from '@/core/settings';
import {
  type DecodedBitcoinTransaction,
  decodeCounterpartyMessage,
  decodeRawTransaction,
  describeCounterpartyMessage,
  fetchInputPrevouts,
  fetchInputValues,
  hasCounterpartyPrefix,
  type UnpackedCounterpartyData,
  unpackCounterpartyData,
} from '../transaction';
import { COUNTERPARTY_PREFIX_HEX } from '../unpack/messageTypes';

// Mock dependencies
vi.mock('@/core/api/client');
vi.mock('@/core/bitcoin/utxo', () => ({ fetchPreviousRawTransaction: vi.fn() }));
vi.mock('@/core/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/settings')>()),
  getActiveSettings: vi.fn().mockReturnValue({
    counterpartyApiBase: 'https://api.counterparty.io',
  }),
}));
vi.mock('../api', () => ({
  runCounterpartyRequest: (request: () => Promise<unknown>) => request(),
  fetchAssetDetails: vi.fn().mockImplementation(async (asset: string) => {
    if (asset === 'BTC' || asset === 'XCP') return { divisible: true };
    if (asset === 'PEPECASH') return { divisible: false };
    return null;
  }),
}));

const mockedApiClient = vi.mocked(apiClient, true);
const mockedFetchRawTx = vi.mocked(fetchPreviousRawTransaction);
const mockedGetSettings = vi.mocked(getActiveSettings);
const mockedGetTrustedBroadcastPrevout = vi.fn();

const mockApiBase = 'https://api.counterparty.io';

beforeEach(() => {
  vi.clearAllMocks();
  clearSharedApiCache();
  clearApiStatus();
  mockedGetTrustedBroadcastPrevout.mockResolvedValue(null);
  mockedGetSettings.mockReturnValue({
    counterpartyApiBase: mockApiBase,
  } as any);
});

afterEach(() => {
  clearSharedApiCache();
  clearApiStatus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ── hasCounterpartyPrefix ───────────────────────────────────────────

describe('hasCounterpartyPrefix', () => {
  it('returns true when data contains CNTRPRTY prefix', () => {
    expect(hasCounterpartyPrefix(COUNTERPARTY_PREFIX_HEX + '020000')).toBe(true);
  });

  it('returns true when prefix is embedded in data', () => {
    expect(hasCounterpartyPrefix('aabb' + COUNTERPARTY_PREFIX_HEX + 'ccdd')).toBe(true);
  });

  it('returns false for data without prefix', () => {
    expect(hasCounterpartyPrefix('deadbeef0102030405060708')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(hasCounterpartyPrefix('')).toBe(false);
  });

  it('returns false for partial prefix', () => {
    expect(hasCounterpartyPrefix('434e54525052')).toBe(false);
  });
});

// ── describeCounterpartyMessage ─────────────────────────────────────

describe('describeCounterpartyMessage', () => {
  it('describes enhanced_send', () => {
    // `/v2/transactions/unpack` names this field `address`, not `destination`.
    // The fixture used to disagree with production, so this test passed while
    // the approval headline rendered "to undefined".
    const desc = describeCounterpartyMessage('enhanced_send', {
      quantity: asBaseUnits(100000000),
      asset: 'XCP',
      address: 'bc1qtest',
    });
    expect(desc).toContain('Send');
    expect(desc).toContain('XCP');
    expect(desc).toContain('bc1qtest');
    expect(desc).not.toContain('undefined');
  });

  it('describes a send that supplies destination instead of address', () => {
    const desc = describeCounterpartyMessage('send', {
      quantity: asBaseUnits(100000000),
      asset: 'XCP',
      destination: 'bc1qlegacy',
    });
    expect(desc).toContain('bc1qlegacy');
    expect(desc).not.toContain('undefined');
  });

  it('never renders undefined when neither recipient key is present', () => {
    const desc = describeCounterpartyMessage('enhanced_send', {
      quantity: asBaseUnits(100000000),
      asset: 'XCP',
    });
    expect(desc).not.toContain('undefined');
  });

  it('describes send (legacy)', () => {
    const desc = describeCounterpartyMessage('send', {
      quantity: asBaseUnits(50000),
      asset: 'PEPECASH',
      destination: '1Abc',
    });
    expect(desc).toContain('Send');
    expect(desc).toContain('PEPECASH');
  });

  it('describes order with give/get assets', () => {
    const desc = describeCounterpartyMessage('order', {
      give_quantity: asBaseUnits(100000000),
      give_asset: 'XCP',
      get_quantity: asBaseUnits(50000),
      get_asset: 'BTC',
    });
    // No "DEX Order" prefix: the type is already the label above the headline, and repeating it
    // there cost a line that could state the trade instead.
    expect(desc).not.toMatch(/^DEX Order/);
    expect(desc).toContain('XCP');
    expect(desc).toContain('BTC');
  });

  it('describes dispense without inventing a dispenser field', () => {
    // core's dispense.unpack returns only { data } — the marker byte. Reading a
    // `dispenser` key rendered "Dispense from undefined" on every dispense.
    const desc = describeCounterpartyMessage('dispense', { data: '0d' });
    expect(desc).not.toContain('undefined');
    expect(desc.toLowerCase()).toContain('dispenser');
  });

  it('describes dispenser', () => {
    const desc = describeCounterpartyMessage('dispenser', {
      give_quantity: asBaseUnits(1000),
      asset: 'PEPECASH',
      mainchainrate: 10000,
    });
    expect(desc).not.toMatch(/^Dispenser/);
    expect(desc).toContain('PEPECASH');
    // give_quantity, not quantity: reading the wrong field rendered every dispenser as "? XCP".
    expect(desc).toContain('1,000');
    expect(desc).not.toContain('?');
  });

  it('distinguishes closing a dispenser from opening one', () => {
    // core messages/dispenser.py: status 10 is a close, which refunds the escrow and shuts the
    // dispenser down. It carries the same fields as an open, so describing them alike stated the
    // opposite of what half of these messages do.
    const open = describeCounterpartyMessage('dispenser', {
      give_quantity: asBaseUnits(1000),
      asset: 'PEPECASH',
      mainchainrate: 10000,
      status: 0,
    });
    const close = describeCounterpartyMessage('dispenser', {
      give_quantity: asBaseUnits(0),
      asset: 'PEPECASH',
      mainchainrate: 0,
      status: 10,
    });

    expect(close).toContain('Close');
    expect(close).toContain('PEPECASH');
    expect(close).not.toBe(open);
  });

  it('describes issuance', () => {
    const desc = describeCounterpartyMessage('issuance', {
      asset: 'MYTOKEN',
      quantity: asBaseUnits(1000000),
    });
    expect(desc).not.toMatch(/^Issue Asset/);
    expect(desc).toContain('MYTOKEN');
  });

  it('describes dividend', () => {
    const desc = describeCounterpartyMessage('dividend', {
      quantity_per_unit: asBaseUnits(100),
      dividend_asset: 'XCP',
      asset: 'PEPECASH',
    });
    expect(desc).not.toMatch(/^Dividend/);
    expect(desc).toContain('XCP per unit');
    expect(desc).toContain('PEPECASH');
  });

  it('describes cancel', () => {
    const desc = describeCounterpartyMessage('cancel', {
      offer_hash: 'abc123',
    });
    // With no resolved order, the headline says what is being done. The hash is 64 characters
    // nobody can check by eye, so it belongs in the detail list rather than the one prominent line.
    expect(desc).toBe('Cancel a DEX order');
    expect(desc).not.toContain('abc123');
  });

  it('describes btcpay', () => {
    const desc = describeCounterpartyMessage('btcpay', {});
    // The label above the headline already says "BTC Payment"; the headline says what it does.
    expect(desc).not.toMatch(/^BTC Pay/);
    expect(desc).toContain('matched order');
  });

  it('describes sweep', () => {
    const desc = describeCounterpartyMessage('sweep', {
      destination: 'bc1qsweep',
    });
    expect(desc).toContain('Sweep');
    expect(desc).toContain('bc1qsweep');
  });

  it('describes broadcast', () => {
    const desc = describeCounterpartyMessage('broadcast', {
      text: 'Hello World',
    });
    expect(desc).not.toMatch(/^Broadcast/);
    expect(desc).toContain('Hello World');
  });

  it('describes fairminter', () => {
    const desc = describeCounterpartyMessage('fairminter', {
      asset: 'FAIRTOKEN',
    });
    expect(desc).not.toMatch(/^Fairminter/);
    expect(desc).toContain('FAIRTOKEN');
  });

  it('describes fairmint', () => {
    const desc = describeCounterpartyMessage('fairmint', {
      asset: 'FAIRTOKEN',
    });
    // No quantity in the message: name the asset rather than formatting nothing as "?".
    expect(desc).not.toContain('?');
    expect(desc).toContain('FAIRTOKEN');
  });

  it('describes pooldeposit as its two legs', () => {
    const desc = describeCounterpartyMessage('pooldeposit', {
      asset_a: 'XCP',
      asset_b: 'POOLTEST',
      quantity_a: 100000000,
      quantity_b: 500000000,
      asset_a_info: { divisible: true },
      asset_b_info: { divisible: true },
    });
    expect(desc).toContain('1.00000000 XCP / 5.00000000 POOLTEST');
    // The implied price reads on the second line.
    expect(desc).toContain('1 XCP = 5 POOLTEST');
  });

  it('describes poolwithdraw as the LP burn over the pool pair', () => {
    const desc = describeCounterpartyMessage('poolwithdraw', {
      asset_a: 'XCP',
      asset_b: 'POOLTEST',
      quantity: asBaseUnits(1000000),
    });
    expect(desc).toContain('Destroy 0.01000000 LP Tokens');
    expect(desc).toContain('POOLTEST / XCP');
  });

  it('describes attach', () => {
    const desc = describeCounterpartyMessage('attach', {
      quantity: asBaseUnits(500),
      asset: 'PEPECASH',
    });
    expect(desc).toContain('Attach');
    expect(desc).toContain('PEPECASH');
  });

  it('describes detach', () => {
    const desc = describeCounterpartyMessage('detach', {});
    expect(desc).toContain('Detach');
  });

  it('describes destroy', () => {
    const desc = describeCounterpartyMessage('destroy', {
      quantity: asBaseUnits(100),
      asset: 'XCP',
    });
    expect(desc).toContain('Destroy');
    expect(desc).toContain('XCP');
  });

  it('describes a utxo move under the type name actually used', () => {
    // The API and the local unpack both call this type 'utxo'. The case matched 'utxo_move',
    // which neither produces, so every move rendered "Counterparty utxo transaction" — and this
    // test asserted the dead string, which is why CI stayed green.
    const desc = describeCounterpartyMessage('utxo', {
      destination: 'bc1qdest',
      asset: 'XCP',
      quantity: asBaseUnits(100000000),
      asset_info: { divisible: true },
    });
    expect(desc).toContain('Move');
    expect(desc).toContain('1.00000000');
    expect(desc).toContain('XCP');
    expect(desc).toContain('bc1qdest');
  });

  it('handles unknown message type', () => {
    const desc = describeCounterpartyMessage('unknown_type', {});
    expect(desc).toContain('Counterparty');
    expect(desc).toContain('unknown_type');
  });

  it('uses _normalized quantity when available', () => {
    const desc = describeCounterpartyMessage('enhanced_send', {
      quantity: asBaseUnits(100000000),
      quantity_normalized: asDisplayUnits('1.00000000'),
      asset: 'XCP',
      destination: 'bc1q',
    });
    expect(desc).toContain('1.00000000');
  });

  it('normalizes quantity using asset_info divisibility', () => {
    const desc = describeCounterpartyMessage('enhanced_send', {
      quantity: asBaseUnits(100000000),
      asset: 'XCP',
      asset_info: { divisible: true },
      destination: 'bc1q',
    });
    // fromSatoshis(100000000) = "1.00000000"
    expect(desc).toContain('1');
  });

  it('handles broadcast with no text', () => {
    const desc = describeCounterpartyMessage('broadcast', {});
    // The text is the headline, so an empty broadcast says so rather than being prefixed.
    expect(desc).not.toMatch(/^Broadcast/);
    expect(desc).toContain('message');
  });
});

// ── decodeRawTransaction ────────────────────────────────────────────

describe('decodeRawTransaction', () => {
  const mockDecodedTx: DecodedBitcoinTransaction = {
    txid: 'abc123',
    vin: [{ txid: 'input1', vout: 0 }],
    vout: [{
      value: 0.001,
      n: 0,
      scriptPubKey: { asm: 'OP_DUP', hex: '76a914...88ac', address: 'bc1qtest', type: 'pubkeyhash' },
    }],
  };

  it('returns decoded transaction on success', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: { result: mockDecodedTx },
    } as any);

    const result = await decodeRawTransaction('0200000001...');
    expect(result).toEqual(mockDecodedTx);
    expect(mockedApiClient.get).toHaveBeenCalledWith(
      expect.stringContaining('/v2/bitcoin/transactions/decode'),
      expect.any(Object)
    );
  });

  it('passes rawtx and verbose params', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: { result: mockDecodedTx },
    } as any);

    await decodeRawTransaction('deadbeef', false);
    const callUrl = mockedApiClient.get.mock.calls[0]![0];
    expect(callUrl).toContain('rawtx=deadbeef');
    expect(callUrl).toContain('verbose=false');
  });

  it('throws on non-200 status', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 500,
      data: null,
    } as any);

    await expect(decodeRawTransaction('bad')).rejects.toThrow('Failed to decode transaction');
  });

  it('throws when result is missing', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: {},
    } as any);

    await expect(decodeRawTransaction('bad')).rejects.toThrow('Failed to decode transaction');
  });

  it('uses counterpartyApiBase from settings', async () => {
    mockedGetSettings.mockReturnValue({
      counterpartyApiBase: 'https://custom-api.example.com',
    } as any);

    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: { result: mockDecodedTx },
    } as any);

    await decodeRawTransaction('0200');
    const callUrl = mockedApiClient.get.mock.calls[0]![0];
    expect(callUrl).toContain('https://custom-api.example.com/v2/bitcoin/transactions/decode');
  });

  it('defaults API base when setting is empty', async () => {
    mockedGetSettings.mockReturnValue({} as any);

    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: { result: mockDecodedTx },
    } as any);

    await decodeRawTransaction('0200');
    const callUrl = mockedApiClient.get.mock.calls[0]![0];
    expect(callUrl).toContain('https://api.counterparty.io/v2/bitcoin/transactions/decode');
  });
});

// ── fetchInputValues ────────────────────────────────────────────────

/** A parent transaction paying `values` to a P2PKH script, as raw bytes and its txid. */
function parentTransaction(values: number[], seed = 0x33): { hex: string; txid: string } {
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32).fill(seed), index: 0 });
  for (const value of values) tx.addOutputAddress(P2PKH_ADDRESS, BigInt(value));
  return { hex: tx.hex, txid: tx.id };
}

const P2PKH_ADDRESS = '19QWXpMXeLkoEKEJv2xo9rn8wkPCyxACSX';
const P2PKH_SCRIPT = '76a9145c333992ab554e7573df3d2a412df750a60d1f5b88ac';

describe('fetchInputPrevouts', () => {
  it('prefers a trusted just-broadcast prevout without fetching anything', async () => {
    mockedGetTrustedBroadcastPrevout.mockResolvedValueOnce({
      txid: 'tx1',
      vout: 0,
      value: 50000,
      address: 'bc1qowner',
      scriptPubKey: '0014' + '11'.repeat(20),
      rawTxHex: '00',
    });

    const result = await fetchInputPrevouts(
      [{ txid: 'tx1', vout: 0 }],
      mockedGetTrustedBroadcastPrevout
    );

    expect(result.get('tx1:0')).toEqual({ value: 50000, address: 'bc1qowner', scriptPubKey: '0014' + '11'.repeat(20) });
    expect(mockedFetchRawTx).not.toHaveBeenCalled();
    expect(mockedApiClient.get).not.toHaveBeenCalled();
  });

  it('reads the value, script and owning address from the parent\'s own bytes', async () => {
    const parent = parentTransaction([50000]);
    mockedFetchRawTx.mockResolvedValue(parent.hex);

    const result = await fetchInputPrevouts([{ txid: parent.txid, vout: 0 }]);
    // Without the address, every movement summary reports "couldn't be determined".
    expect(result.get(`${parent.txid}:0`)).toEqual({ value: 50000, address: P2PKH_ADDRESS, scriptPubKey: P2PKH_SCRIPT });
  });

  // A legacy input's signature does not commit to its amount, so the fee check is the only thing
  // that bounds the fee. An explorer's decoded JSON is not bound to the txid; the bytes are.
  it('does not take an explorer\'s word for an amount', async () => {
    const parent = parentTransaction([100000]);
    mockedFetchRawTx.mockResolvedValue(parent.hex);
    mockedApiClient.get.mockResolvedValue({ status: 200, data: { vout: [{ value: 1 }] } } as any);

    const result = await fetchInputValues([{ txid: parent.txid, vout: 0 }]);
    expect(result.get(`${parent.txid}:0`)).toBe(100000);
  });

  it('resolves nothing from bytes that belong to another transaction', async () => {
    const asked = parentTransaction([50000], 0x33);
    const other = parentTransaction([1], 0x44);
    mockedFetchRawTx.mockResolvedValue(other.hex);

    const result = await fetchInputPrevouts([{ txid: asked.txid, vout: 0 }]);
    expect(result.size).toBe(0);
  });

  it('resolves nothing for an output the parent does not have', async () => {
    const parent = parentTransaction([50000]);
    mockedFetchRawTx.mockResolvedValue(parent.hex);

    const result = await fetchInputPrevouts([{ txid: parent.txid, vout: 3 }]);
    expect(result.size).toBe(0);
  });

  it('skips an index that is not an output number without losing the other parents', async () => {
    const good = parentTransaction([40000], 0x55);
    const bad = parentTransaction([50000], 0x66);
    mockedFetchRawTx.mockImplementation(async (txid: string) => (txid === good.txid ? good.hex : bad.hex));

    const result = await fetchInputPrevouts([
      { txid: bad.txid, vout: -1 },
      { txid: bad.txid, vout: 1.5 },
      { txid: good.txid, vout: 0 },
    ]);
    expect(result.get(`${good.txid}:0`)?.value).toBe(40000);
    expect(result.size).toBe(1);
  });

  it('fetches a parent once however its txid is cased', async () => {
    const parent = parentTransaction([25000, 35000]);
    mockedFetchRawTx.mockResolvedValue(parent.hex);
    const upper = parent.txid.toUpperCase();

    const result = await fetchInputPrevouts([{ txid: parent.txid, vout: 0 }, { txid: upper, vout: 1 }]);
    expect(mockedFetchRawTx).toHaveBeenCalledTimes(1);
    expect(result.get(`${parent.txid}:0`)?.value).toBe(25000);
    expect(result.get(`${upper}:1`)?.value).toBe(35000);
  });
});

describe('fetchInputValues', () => {
  it('returns map of txid:vout to satoshi values, fetching each parent once', async () => {
    const parent = parentTransaction([50000, 100000]);
    mockedFetchRawTx.mockResolvedValue(parent.hex);

    const result = await fetchInputValues([
      { txid: parent.txid, vout: 0 },
      { txid: parent.txid, vout: 1 },
    ]);
    expect(result.get(`${parent.txid}:0`)).toBe(50000);
    expect(result.get(`${parent.txid}:1`)).toBe(100000);
    expect(mockedFetchRawTx).toHaveBeenCalledTimes(1);
  });

  it('returns an empty map when no parent can be fetched', async () => {
    mockedFetchRawTx.mockResolvedValue(null);
    expect((await fetchInputValues([{ txid: 'ab'.repeat(32), vout: 0 }])).size).toBe(0);

    mockedFetchRawTx.mockRejectedValue(new Error('all down'));
    expect((await fetchInputValues([{ txid: 'ab'.repeat(32), vout: 0 }])).size).toBe(0);
  });

  it('resolves several parents, a few at a time', async () => {
    const parents = Array.from({ length: 9 }, (_, index) => parentTransaction([1000 + index], 0x10 + index));
    let inFlight = 0;
    let peak = 0;
    mockedFetchRawTx.mockImplementation(async (txid: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 0));
      inFlight -= 1;
      return parents.find(parent => parent.txid === txid)?.hex ?? null;
    });

    const result = await fetchInputValues(parents.map(parent => ({ txid: parent.txid, vout: 0 })));
    expect(parents.map(parent => result.get(`${parent.txid}:0`))).toEqual(parents.map((_, index) => 1000 + index));
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('returns empty map for empty inputs', async () => {
    const result = await fetchInputValues([]);
    expect(result.size).toBe(0);
    expect(mockedFetchRawTx).not.toHaveBeenCalled();
  });
});

// ── decodeCounterpartyMessage ───────────────────────────────────────

describe('decodeCounterpartyMessage', () => {
  const mockUnpackResult: UnpackedCounterpartyData = {
    message_type: 'enhanced_send',
    message_type_id: 2,
    message_data: {
      asset: 'XCP',
      quantity: asBaseUnits(100000000),
      destination: 'bc1qtest',
    },
  };

  it('returns decoded message with description', async () => {
    // Mock the unpack API call
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: { result: mockUnpackResult },
    } as any);

    const result = await decodeCounterpartyMessage(COUNTERPARTY_PREFIX_HEX + '020000');

    expect(result).not.toBeNull();
    expect(result!.messageType).toBe('enhanced_send');
    expect(result!.messageTypeId).toBe(2);
    expect(result!.description).toContain('Send');
    expect(result!.description).toContain('XCP');
  });

  it('returns null when unpack API fails', async () => {
    mockedApiClient.get.mockRejectedValueOnce(new Error('API error'));

    const result = await decodeCounterpartyMessage('deadbeef');
    expect(result).toBeNull();
  });

  it('returns null when unpack returns error in message_data', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: {
        result: {
          message_type: 'unknown',
          message_type_id: 999,
          message_data: { error: 'Invalid data' },
        },
      },
    } as any);

    const result = await decodeCounterpartyMessage('baddata');
    expect(result).toBeNull();
  });

  it('returns null on non-200 response', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 500,
      data: null,
    } as any);

    const result = await decodeCounterpartyMessage('data');
    expect(result).toBeNull();
  });

  it('enriches BTC/XCP with divisibility info', async () => {
    mockedApiClient.get.mockResolvedValueOnce({
      status: 200,
      data: {
        result: {
          message_type: 'order',
          message_type_id: 10,
          message_data: {
            give_asset: 'XCP',
            give_quantity: asBaseUnits(100000000),
            get_asset: 'BTC',
            get_quantity: asBaseUnits(50000),
          },
        },
      },
    } as any);

    const result = await decodeCounterpartyMessage(COUNTERPARTY_PREFIX_HEX);

    expect(result).not.toBeNull();
    // BTC and XCP should get asset_info injected
    expect(result!.messageData.give_asset_info).toEqual({ divisible: true });
    expect(result!.messageData.get_asset_info).toEqual({ divisible: true });
  });
});

// ── unpackCounterpartyData ──────────────────────────────────────────

describe('unpackCounterpartyData', () => {
  it('returns null without retrying or caching on HTTP 200 structured MPMA message_data.error', async () => {
    const { apiClient: realApiClient } = await vi.importActual<typeof import('@/core/api/client')>('@/core/api/client');
    mockedApiClient.get.mockImplementation((...args) => realApiClient.get(...args));

    const mpmaError = 'Invalid MPMA address table: recipient index out of range';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => Response.json({
      result: {
        message_type: 'mpma_send',
        message_type_id: 3,
        message_data: { error: mpmaError },
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const malformedMpmaHex = `${COUNTERPARTY_PREFIX_HEX}03ff01`;
    const first = await unpackCounterpartyData(malformedMpmaHex, true);
    expect(first).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('Counterparty unpack error:', mpmaError);

    // Structured unpack errors must not be cached: a subsequent call hits the API again.
    const second = await unpackCounterpartyData(malformedMpmaHex, true);
    expect(second).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails fast without retrying or caching on 503 protocol_upgrade_required', async () => {
    const { apiClient: realApiClient } = await vi.importActual<typeof import('@/core/api/client')>('@/core/api/client');
    mockedApiClient.get.mockImplementation((...args) => realApiClient.get(...args));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        error: 'protocol_upgrade_required',
        protocol_status: { status: 'incompatible', required_version: '11.7.0' },
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'incompatible',
          'X-COUNTERPARTY-REQUIRED-VERSION': '11.7.0',
        },
      }
    ));
    vi.stubGlobal('fetch', fetchMock);

    const payloadHex = `${COUNTERPARTY_PREFIX_HEX}020001`;
    const result = await unpackCounterpartyData(payloadHex, true);
    expect(result).toBeNull();
    // unpackCounterpartyData passes retries: 1, yet 503 protocol_upgrade_required must not retry.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('Failed to unpack Counterparty data:', expect.objectContaining({
      status: 503,
      protocolStatus: 'incompatible',
      requiredVersion: '11.7.0',
    }));

    // Failed unpack responses must not be cached either.
    const retryResult = await unpackCounterpartyData(payloadHex, true);
    expect(retryResult).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
