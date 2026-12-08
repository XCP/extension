import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSpentUtxoCache,
  recordPendingChange,
  recordSpentUtxos,
} from '@/core/bitcoin/spentUtxoCache';
import * as bitcoinUtxo from '@/core/bitcoin/utxo';
import { setCoinLockStore } from '@/platform/coinLockStore';
import type { CoinLock, CoinLockUpdate } from '@/types/coinLocks';
import * as counterpartyApi from '../api';
import { resolveEmptyLedgerOutpoint } from '../pendingAttachments';
import { selectUtxosForTransaction } from '../utxoSelection';

// Mock dependencies
vi.mock('@/core/bitcoin/utxo');
vi.mock('../api');
vi.mock('../pendingAttachments', () => ({
  createPendingEvidenceContext: vi.fn(() => ({})),
  liveAttachmentEvidenceSource: {},
  resolveEmptyLedgerOutpoint: vi.fn(async () => ({ kind: 'clean' })),
}));
beforeEach(() => { vi.mocked(resolveEmptyLedgerOutpoint).mockResolvedValue({ kind: 'clean' }); });
vi.mock('@/core/bitcoin/outspend', () => ({ checkOutspends: vi.fn(async () => ({ spent: [], unknown: [] })) }));

const mockedFetchUTXOs = vi.mocked(bitcoinUtxo.fetchUTXOs);
const mockedFetchUtxosWithBalances = vi.mocked(counterpartyApi.fetchUtxosWithBalances);
const mockedFormatInputsSet = vi.mocked(bitcoinUtxo.formatInputsSet);

// Test data
const mockAddress = 'bc1qtest123address';

const createMockUtxo = (txid: string, vout: number, value: number, confirmed = true) => ({
  txid,
  vout,
  value,
  status: {
    confirmed,
    block_height: confirmed ? 800000 : 0,
    block_hash: confirmed ? 'blockhash123' : '',
    block_time: confirmed ? 1700000000 : 0,
  },
});

describe('selectUtxosForTransaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSpentUtxoCache();
    // Default mock for formatInputsSet
    mockedFormatInputsSet.mockImplementation((utxos) =>
      utxos.map(u => `${u.txid}:${u.vout}`).join(',')
    );
  });

  it('should select UTXOs without attached assets', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000),
      createMockUtxo('tx2', 0, 30000),
      createMockUtxo('tx3', 1, 20000),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([])); // No UTXO balances

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos).toHaveLength(3);
    expect(result.totalValue).toBe(100000);
    expect(result.excludedWithAssets).toBe(0);
    expect(mockedFetchUTXOs).toHaveBeenCalledWith(mockAddress);
    expect(mockedFetchUtxosWithBalances).toHaveBeenCalledWith(['tx1:0', 'tx2:0', 'tx3:1']);
  });

  it('should filter out UTXOs with attached Counterparty assets', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000),
      createMockUtxo('tx2', 0, 30000), // Has attached asset
      createMockUtxo('tx3', 1, 20000),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set(['tx2:0']));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos).toHaveLength(2);
    expect(result.utxos.map(u => u.txid)).toEqual(['tx1', 'tx3']);
    expect(result.totalValue).toBe(70000);
    expect(result.excludedWithAssets).toBe(1);
    expect(result.excludedValue).toBe(30000); // tx2:0 was excluded
  });

  it('should sort UTXOs by value (highest first)', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 10000),
      createMockUtxo('tx2', 0, 50000),
      createMockUtxo('tx3', 1, 30000),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos[0]!.value).toBe(50000);
    expect(result.utxos[1]!.value).toBe(30000);
    expect(result.utxos[2]!.value).toBe(10000);
  });

  it('should limit to maxUtxos (default 20)', async () => {
    const mockUtxos = Array.from({ length: 25 }, (_, i) =>
      createMockUtxo(`tx${i}`, 0, 1000 * (25 - i))
    );

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos).toHaveLength(20);
  });

  it('should respect custom maxUtxos option', async () => {
    const mockUtxos = Array.from({ length: 10 }, (_, i) =>
      createMockUtxo(`tx${i}`, 0, 1000)
    );

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress, { maxUtxos: 5 });

    expect(result.utxos).toHaveLength(5);
  });

  it('should filter out unconfirmed UTXOs by default', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000, true),
      createMockUtxo('tx2', 0, 30000, false), // Unconfirmed
      createMockUtxo('tx3', 1, 20000, true),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos).toHaveLength(2);
    expect(result.utxos.every(u => u.status.confirmed)).toBe(true);
  });

  it('should include unconfirmed UTXOs when allowUnconfirmed is true', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000, true),
      createMockUtxo('tx2', 0, 30000, false), // Unconfirmed
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress, {
      allowUnconfirmed: true,
    });

    expect(result.utxos).toHaveLength(2);
  });

  it('should throw error when no UTXOs available', async () => {
    mockedFetchUTXOs.mockResolvedValue([]);

    await expect(selectUtxosForTransaction(mockAddress)).rejects.toThrow(
      'No UTXOs available for this address'
    );
  });

  it('should throw error when insufficient UTXOs after filtering', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000), // Has attached asset
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set(['tx1:0']));

    await expect(selectUtxosForTransaction(mockAddress)).rejects.toThrow(
      'Insufficient UTXOs: found 0, need at least 1'
    );
  });

  it('should respect minUtxos option', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    await expect(
      selectUtxosForTransaction(mockAddress, { minUtxos: 2 })
    ).rejects.toThrow('Insufficient UTXOs: found 1, need at least 2');
  });

  it('should return correct inputsSet format', async () => {
    const mockUtxos = [
      createMockUtxo('abc123', 0, 50000),
      createMockUtxo('def456', 2, 30000),
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.inputsSet).toBe('abc123:0,def456:2');
  });

  // Our own just-broadcast change, registered before mempool.space lists it. The scenario that
  // motivated this: an address whose only UTXO was just spent has nothing fetchable to compose
  // with, but the wallet is holding the change in its hand.
  describe('pending change', () => {
    it('selects registered change when the fetch returns nothing', async () => {
      mockedFetchUTXOs.mockResolvedValue([]);
      mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));
      recordPendingChange([{ txid: 'change1', vout: 1, address: mockAddress, value: 4000 }]);

      const result = await selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true });

      expect(result.utxos).toEqual([
        { txid: 'change1', vout: 1, value: 4000, status: expect.objectContaining({ confirmed: false }) },
      ]);
    });

    it('prefers the fetched copy once the indexer lists the same outpoint', async () => {
      mockedFetchUTXOs.mockResolvedValue([createMockUtxo('change1', 1, 4000, false)]);
      mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));
      recordPendingChange([{ txid: 'change1', vout: 1, address: mockAddress, value: 4000 }]);

      const result = await selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true });

      expect(result.utxos).toHaveLength(1);
      expect(result.utxos[0]!.status.block_height).toBe(0);
    });

    it('holds registered change to the allowUnconfirmed gate like any other UTXO', async () => {
      mockedFetchUTXOs.mockResolvedValue([]);
      mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));
      recordPendingChange([{ txid: 'change1', vout: 1, address: mockAddress, value: 4000 }]);

      await expect(selectUtxosForTransaction(mockAddress)).rejects.toThrow(
        'Insufficient UTXOs: found 0, need at least 1'
      );
    });

    it('excludes registered change that a later broadcast already spent', async () => {
      mockedFetchUTXOs.mockResolvedValue([]);
      mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));
      recordPendingChange([{ txid: 'change1', vout: 1, address: mockAddress, value: 4000 }]);
      recordSpentUtxos([{ txid: 'change1', vout: 1 }]);

      await expect(
        selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true })
      ).rejects.toThrow('Insufficient UTXOs: found 0, need at least 1');
    });

    it('does not offer change registered for a different address', async () => {
      mockedFetchUTXOs.mockResolvedValue([]);
      mockedFetchUtxosWithBalances.mockResolvedValue(new Set([]));
      recordPendingChange([{ txid: 'change1', vout: 1, address: 'bc1qelsewhere', value: 4000 }]);

      await expect(
        selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true })
      ).rejects.toThrow('No UTXOs available for this address');
    });
  });

  it('does not reintroduce unchecked candidates when the spent cache expires during lookup', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      recordSpentUtxos([{ txid: 'spent', vout: 0 }]);
      mockedFetchUTXOs.mockResolvedValue([
        createMockUtxo('clean', 0, 1000), createMockUtxo('spent', 0, 50000),
      ]);
      mockedFetchUtxosWithBalances.mockImplementationOnce(async outpoints => {
        expect(outpoints).toEqual(['clean:0']);
        now.mockReturnValue(62000);
        return new Set();
      });
      const result = await selectUtxosForTransaction(mockAddress);
      expect(result.inputsSet).toBe('clean:0');
    } finally { now.mockRestore(); }
  });

  it('should handle multiple assets attached to same UTXO', async () => {
    const mockUtxos = [
      createMockUtxo('tx1', 0, 50000),
      createMockUtxo('tx2', 0, 30000), // Has multiple attached assets
    ];

    mockedFetchUTXOs.mockResolvedValue(mockUtxos);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set(['tx2:0', 'tx2:0']));

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos).toHaveLength(1);
    expect(result.excludedWithAssets).toBe(1); // Counted once, not twice
  });
});

describe('selectUtxosForTransaction with locked coins', () => {
  const lockOn = (txid: string, vout: number, extra: Partial<CoinLock> = {}): CoinLock => ({
    outpoint: `${txid}:${vout}`, address: mockAddress, kind: 'offer_slot', manual: false, refs: ['offer-1'],
    valueSats: 0, origin: 'https://market.example', expiresAt: null, createdAt: Math.floor(Date.now() / 1000),
    seenAt: null, unlocked: false, ...extra,
  });
  let locks: CoinLock[];
  let updates: CoinLockUpdate[];

  beforeEach(() => {
    vi.clearAllMocks();
    clearSpentUtxoCache();
    mockedFormatInputsSet.mockImplementation((utxos) => utxos.map(u => `${u.txid}:${u.vout}`).join(','));
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set());
    updates = [];
    setCoinLockStore({ read: async () => locks, update: async (_address, update) => { updates.push(update); } });
  });
  afterEach(() => setCoinLockStore(null));

  it('leaves locked coins out and counts them, like attached ones', async () => {
    mockedFetchUTXOs.mockResolvedValue([createMockUtxo('tx1', 0, 50000), createMockUtxo('tx2', 0, 30000), createMockUtxo('tx3', 1, 20000)]);
    locks = [lockOn('tx2', 0), lockOn('tx3', 1, { kind: 'manual', manual: true, refs: [], origin: null })];

    const result = await selectUtxosForTransaction(mockAddress);

    expect(result.utxos.map(u => u.txid)).toEqual(['tx1']);
    expect(result.excludedLocked).toBe(2);
    expect(result.excludedLockedValue).toBe(50000);
    expect(result.excludedWithAssets).toBe(0);
  });

  it('spends a coin the user unlocked', async () => {
    mockedFetchUTXOs.mockResolvedValue([createMockUtxo('tx1', 0, 50000)]);
    locks = [lockOn('tx1', 0, { unlocked: true })];
    expect((await selectUtxosForTransaction(mockAddress)).utxos).toHaveLength(1);
  });

  it('says how many are locked when nothing is left', async () => {
    mockedFetchUTXOs.mockResolvedValue([createMockUtxo('tx1', 0, 50000)]);
    locks = [lockOn('tx1', 0)];
    await expect(selectUtxosForTransaction(mockAddress)).rejects.toThrow('0 UTXOs have attached assets, 1 are locked.');
  });

  it('tells the store which locked coins its read saw and missed, and a missed one stays locked', async () => {
    mockedFetchUTXOs.mockResolvedValue([createMockUtxo('tx1', 0, 50000), createMockUtxo('tx2', 0, 10000)]);
    locks = [lockOn('tx1', 0), lockOn('gone', 0, { seenAt: 1 })];

    const result = await selectUtxosForTransaction(mockAddress);

    expect(updates).toEqual([{ observed: { present: ['tx1:0'], absent: ['gone:0'] } }]);
    expect(result.excludedLocked).toBe(1);
  });

  it('fails rather than select without locks when the store cannot answer', async () => {
    mockedFetchUTXOs.mockResolvedValue([createMockUtxo('tx1', 0, 50000)]);
    setCoinLockStore({ read: async () => { throw new Error('store down'); }, update: async () => {} });
    await expect(selectUtxosForTransaction(mockAddress)).rejects.toThrow('store down');
  });
});

describe('pending attachment funding', () => {
  it.each(['pending', 'unknown'] as const)('excludes a %s 546-sat asset output and keeps 536 sats of verified change', async kind => {
    clearSpentUtxoCache();
    setCoinLockStore({ read: async () => [], update: async () => {} });
    mockedFetchUTXOs.mockResolvedValue([
      createMockUtxo('parent', 0, 546, false), createMockUtxo('parent', 2, 536, false),
    ]);
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set());
    vi.mocked(resolveEmptyLedgerOutpoint).mockImplementation(async (_ctx, _txid, vout) =>
      vout === 2 ? { kind: 'clean' } : kind === 'pending' ? { kind, parentTxid: 'parent' } : { kind });
    const selected = await selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true });
    expect(selected.utxos.map(u => u.vout)).toEqual([2]);
    expect(selected.totalValue).toBe(536);
  });

  it('skips a larger confirmed UTXO ahead of counterpartyHeight and selects older clean confirmed BTC', async () => {
    clearSpentUtxoCache();
    setCoinLockStore({ read: async () => [], update: async () => {} });
    const nowSecs = Math.floor(Date.now() / 1000);
    const unindexed = {
      txid: 'justmined', vout: 0, value: 500_000,
      status: { confirmed: true, block_height: 900_001, block_hash: 'h1', block_time: nowSecs - 120 },
    };
    const indexedClean = {
      txid: 'olderclean', vout: 0, value: 50_000,
      status: { confirmed: true, block_height: 899_900, block_hash: 'h0', block_time: nowSecs - 7200 },
    };
    mockedFetchUTXOs.mockResolvedValue([unindexed, indexedClean]);
    vi.mocked(counterpartyApi.fetchLedgerHeights).mockResolvedValue({
      backendHeight: 900_001,
      counterpartyHeight: 900_000,
    });
    mockedFetchUtxosWithBalances.mockResolvedValue(new Set());
    vi.mocked(resolveEmptyLedgerOutpoint).mockImplementation(async (_ctx, txid) =>
      txid === 'justmined' ? { kind: 'pending', parentTxid: 'justmined' } : { kind: 'clean' });

    const selected = await selectUtxosForTransaction(mockAddress, { allowUnconfirmed: true });
    expect(selected.utxos.map(u => u.txid)).toEqual(['olderclean']);
    expect(selected.excludedWithAssets).toBe(1);
    expect(resolveEmptyLedgerOutpoint).toHaveBeenCalledTimes(1);
    expect(resolveEmptyLedgerOutpoint).toHaveBeenCalledWith(expect.anything(), 'justmined', 0);
  });
});
