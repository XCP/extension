import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { Transaction } from '@scure/btc-signer';
import { beforeEach, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import { clearBitcoinCaches, fetchUTXOs } from '@/core/bitcoin/utxo';
import { clearApiCache } from '@/core/counterparty/api';
import { assertFundingIsAssetFree } from '@/core/counterparty/fundingAssetGuard';
import captured from './fixtures/core-missing-confirmations.json';

vi.mock('@/core/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/api/client')>();
  return {
    ...actual,
    apiClient: { get: vi.fn() },
  };
});

// Shape returned by Core's Bitcoin endpoint: decoded transaction bytes, no confirmations.
const parent = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
parent.addInput({ txid: '11'.repeat(32), index: 0 });
parent.addOutput({ script: hexToBytes(`0014${'22'.repeat(20)}`), amount: 54840n });
const spending = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
spending.addInput({ txid: parent.id, index: 0 });
spending.addOutput({ script: hexToBytes(`0014${'22'.repeat(20)}`), amount: 54000n });
const raw = bytesToHex(spending.toBytes(true, false));
let chainStatus: unknown;
let ledgerHeight: number;
let balances: unknown[];

beforeEach(() => {
  clearApiCache();
  clearBitcoinCaches();
  vi.clearAllMocks();
  chainStatus = { confirmed: true, block_height: 100 };
  ledgerHeight = 100;
  balances = [];
  vi.mocked(apiClient.get).mockImplementation(async (url) => {
    let data: unknown;
    if (url.endsWith(`/bitcoin/transactions/${parent.id}`)) {
      data = { result: { hex: bytesToHex(parent.toBytes(true, false)) } };
    } else if (url.endsWith('/withbalances')) {
      data = { result: { [`${parent.id}:0`]: balances.length > 0 } };
    } else if (url.endsWith('/balances')) {
      data = { result: balances };
    } else if (url.endsWith(`/tx/${parent.id}/status`)) {
      data = chainStatus;
    } else if (url.endsWith('/v2/')) {
      data = { result: { backend_height: 100, counterparty_height: ledgerHeight } };
    } else {
      throw new Error(`Unexpected request: ${url}`);
    }
    return { data, status: 200 } as never;
  });
});

it('allows confirmed indexed clean funding when Core omits confirmations', async () => {
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).resolves.toBeUndefined();
  expect(vi.mocked(apiClient.get).mock.calls.some(([url]) => url.endsWith('/status'))).toBe(true);
});

it('does not treat missing explorer status as clean', async () => {
  chainStatus = null;
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).rejects.toThrow('asset-free');
});

it('does not accept a confirmed output ahead of the ledger', async () => {
  ledgerHeight = 99;
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).rejects.toThrow('asset-free');
});

it('still rejects actual attached assets', async () => {
  balances = [{ asset: 'XCPETS', quantity_normalized: '1', quantity: '100000000' }];
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).rejects.toThrow('asset-free');
});

it('still checks ancestors for an actually unconfirmed output', async () => {
  chainStatus = { confirmed: false };
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).rejects.toThrow('asset-free');
});

it('accepts the reported holder’s confirmed clean output using captured public API responses', async () => {
  const tx = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  tx.addInput({ txid: captured.txid, index: captured.vout });
  tx.addOutput({ script: hexToBytes(`0014${'22'.repeat(20)}`), amount: 54000n });
  vi.mocked(apiClient.get).mockImplementation(async (url) => {
    const data = url.endsWith(`/bitcoin/transactions/${captured.txid}`) ? captured.transaction
      : url.endsWith('/withbalances') ? captured.membership
      : url.endsWith('/balances') ? captured.balances
      : url.endsWith(`/tx/${captured.txid}/status`) ? captured.status
      : url.endsWith('/v2/') ? captured.heights
      : undefined;
    if (!data) throw new Error(`Unexpected request: ${url}`);
    return { data, status: 200 } as never;
  });
  await expect(assertFundingIsAssetFree(bytesToHex(tx.toBytes(true, false)), { composeType: 'destroy' }))
    .resolves.toBeUndefined();
});

it('does not accept a confirmed status without a block height', async () => {
  chainStatus = { confirmed: true };
  await expect(assertFundingIsAssetFree(raw, { composeType: 'destroy' })).rejects.toThrow('asset-free');
});

it('proves a multi-input confirmed indexed transaction in 3 bounded Counterparty calls without parent hex downloads', async () => {
  const multi = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  const txids = Array.from({ length: 10 }, (_, i) => (i + 1).toString(16).padStart(2, '0').repeat(32));
  for (const txid of txids) multi.addInput({ txid, index: 0 });
  multi.addOutput({ script: hexToBytes(`0014${'22'.repeat(20)}`), amount: 500_000n });

  vi.mocked(apiClient.get).mockImplementation(async (url) => {
    if (url.endsWith('/v2/')) {
      return { data: { result: { backend_height: 900_000, counterparty_height: 900_000 } }, status: 200 } as never;
    }
    if (url.endsWith('/withbalances')) {
      return { data: { result: Object.fromEntries(txids.map(id => [`${id}:0`, false])) }, status: 200 } as never;
    }
    if (url.endsWith('/status')) {
      return { data: { confirmed: true, block_height: 899_500 }, status: 200 } as never;
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await expect(assertFundingIsAssetFree(bytesToHex(multi.toBytes(true, false)), { composeType: 'send' }))
    .resolves.toBeUndefined();

  const calledUrls = vi.mocked(apiClient.get).mock.calls.map(([url]) => url);
  // 1 initial /withbalances + 1 /v2/ height check + 1 fresh post-height /withbalances batch.
  expect(calledUrls.filter(url => new URL(url).hostname === 'api.counterparty.io')).toHaveLength(3);
  expect(calledUrls.some(url => url.includes('/bitcoin/transactions/'))).toBe(false);
  expect(calledUrls.some(url => url.endsWith('/balances'))).toBe(false);
});

it('reuses recently fetched UTXO confirmed heights buried >= 2 blocks beneath ledger tip with zero explorer status calls', async () => {
  const txids = Array.from({ length: 5 }, (_, i) => (i + 20).toString(16).padStart(2, '0').repeat(32));
  const multi = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  for (const txid of txids) multi.addInput({ txid, index: 0 });
  multi.addOutput({ script: hexToBytes(`0014${'22'.repeat(20)}`), amount: 250_000n });

  vi.mocked(apiClient.get).mockImplementation(async (url) => {
    if (url.endsWith('/utxo')) {
      return {
        data: txids.map(txid => ({
          txid,
          vout: 0,
          value: 60_000,
          status: { confirmed: true, block_height: 899_900, block_hash: 'h', block_time: 1 },
        })),
        status: 200,
      } as never;
    }
    if (url.endsWith('/v2/')) {
      return { data: { result: { backend_height: 900_000, counterparty_height: 900_000 } }, status: 200 } as never;
    }
    if (url.endsWith('/withbalances')) {
      return { data: { result: Object.fromEntries(txids.map(id => [`${id}:0`, false])) }, status: 200 } as never;
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await fetchUTXOs('bc1qtestaddress');
  vi.mocked(apiClient.get).mockClear();

  await expect(assertFundingIsAssetFree(bytesToHex(multi.toBytes(true, false)), { composeType: 'send' }))
    .resolves.toBeUndefined();

  const calledUrls = vi.mocked(apiClient.get).mock.calls.map(([url]) => url);
  expect(calledUrls).toHaveLength(3);
  expect(calledUrls.some(url => url.endsWith('/status'))).toBe(false);
});

it('fails over from mempool.space 429 to blockstream.info when checking chain status', async () => {
  vi.mocked(apiClient.get).mockImplementation(async (url) => {
    if (url.startsWith('https://mempool.space/')) {
      throw Object.assign(new Error('HTTP 429'), { code: 'HTTP_ERROR', status: 429 });
    }
    if (url.startsWith('https://blockstream.info/') && url.endsWith('/status')) {
      return { data: { confirmed: true, block_height: 100 }, status: 200 } as never;
    }
    if (url.endsWith('/v2/')) {
      return { data: { result: { backend_height: 100, counterparty_height: 100 } }, status: 200 } as never;
    }
    if (url.endsWith('/withbalances')) {
      return { data: { result: { [`${parent.id}:0`]: false } }, status: 200 } as never;
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await expect(assertFundingIsAssetFree(raw, { composeType: 'send' })).resolves.toBeUndefined();
});

it('reports distinct diagnostics for attached assets, unindexed parents, and API outages', async () => {
  // 1. Confirmed attached asset names the asset.
  balances = [{ asset: 'XCPETS', quantity_normalized: '1', quantity: '100000000' }];
  await expect(assertFundingIsAssetFree(raw, { composeType: 'send' })).rejects.toThrow(/XCPETS/);

  // 2. Unindexed parent explains waiting for indexing.
  balances = [];
  ledgerHeight = 99;
  await expect(assertFundingIsAssetFree(raw, { composeType: 'send' })).rejects.toThrow(/unconfirmed or still being indexed/);

  // 3. Explorer + node status failure blames API/explorer reachability rather than asking for more BTC.
  ledgerHeight = 100;
  chainStatus = null;
  await expect(assertFundingIsAssetFree(raw, { composeType: 'send' })).rejects.toThrow(/Counterparty API or block explorer/);
});
