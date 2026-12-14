import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asBaseUnits } from '@/core/numeric';
import {
  _testStore, 
  checkReplayAttempt,
  clearReplayPreventionData,
  getTransactionStats,
  isTransactionBroadcasted,
  markTransactionBroadcasted,
  markTransactionFailed,
  recordTransaction,
} from '@/platform/replayPrevention';

describe('replayPrevention', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearReplayPreventionData(); // Clear state between tests
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearReplayPreventionData();
  });

  describe('replay attack detection', () => {
    it('should detect identical recent requests', async () => {
      const origin = 'https://test.com';
      const method = 'xcp_composeSend';
      const params = [{ asset: 'XCP', quantity: asBaseUnits(100) }];

      // Record first request
      recordTransaction('tx1', origin, method, params, { status: 'pending' });

      // Check for replay immediately after
      const result = await checkReplayAttempt(origin, method, params);

      expect(result.isReplay).toBe(true);
      expect(result.reason).toContain('Identical request made within the last 5 minutes');
    });

    it('should not flag old requests as replays', async () => {
      const origin = 'https://test.com';
      const method = 'xcp_composeSend';
      const params = [{ asset: 'XCP', quantity: asBaseUnits(100) }];

      // Mock an old transaction (more than 5 minutes ago)
      const oldTimestamp = Date.now() - (6 * 60 * 1000);
      vi.spyOn(Date, 'now').mockReturnValueOnce(oldTimestamp);
      recordTransaction('tx1', origin, method, params, { status: 'broadcasted' });
      vi.restoreAllMocks();

      // Check for replay now
      const result = await checkReplayAttempt(origin, method, params);

      expect(result.isReplay).toBe(false);
    });

    it('detects an identical request larger than the old 10 KB params limit', async () => {
      const origin = 'chrome-extension://wallet';
      const method = 'broadcast_transaction';
      const params = ['ab'.repeat(20_000)];

      recordTransaction('pending-large', origin, method, params, { status: 'pending' });

      const result = await checkReplayAttempt(origin, method, params);
      expect(result.isReplay).toBe(true);
    });

    it('does not confuse two large requests that share a long prefix', async () => {
      const origin = 'chrome-extension://wallet';
      const method = 'broadcast_transaction';
      const prefix = 'ab'.repeat(20_000);

      recordTransaction('pending-large', origin, method, [`${prefix}00`], { status: 'pending' });

      const result = await checkReplayAttempt(origin, method, [`${prefix}01`]);
      expect(result.isReplay).toBe(false);
    });

    it('allows a retry once the earlier attempt is marked failed', async () => {
      const origin = 'chrome-extension://wallet';
      const method = 'broadcast_transaction';
      const params = ['0200'];

      recordTransaction('pending-1', origin, method, params, { status: 'pending' });
      expect((await checkReplayAttempt(origin, method, params)).isReplay).toBe(true);

      markTransactionFailed('pending-1');
      expect((await checkReplayAttempt(origin, method, params)).isReplay).toBe(false);
    });
  });

  describe('transaction recording', () => {
    it('should record transactions', () => {
      const txid = 'tx123';
      const origin = 'https://test.com';
      const method = 'xcp_broadcastTransaction';
      const params = [{ signedTx: 'hex...' }];

      recordTransaction(txid, origin, method, params, { status: 'pending' });

      expect(_testStore.hasTransaction(txid)).toBe(true);
      expect(isTransactionBroadcasted(txid)).toBe(false);
    });

    it('should update transaction status', () => {
      const txid = 'tx123';
      const origin = 'https://test.com';
      const method = 'xcp_broadcastTransaction';
      const params = [{ signedTx: 'hex...' }];

      recordTransaction(txid, origin, method, params, { status: 'pending' });
      expect(markTransactionBroadcasted(txid)).toBe(true);

      expect(isTransactionBroadcasted(txid)).toBe(true);
    });

    it('reports a key nothing was recorded under, rather than silently doing nothing', () => {
      // The broadcast path records under a pre-broadcast id, because the txid is unknown until the
      // node answers. Marking the real txid instead addressed a record that never existed, and the
      // update quietly found nothing — so every record stayed 'pending'. A miss is now visible.
      recordTransaction('pending-key', 'https://test.com', 'xcp_broadcastTransaction',
        [{ signedTx: 'hex...' }], { status: 'pending' });

      expect(markTransactionBroadcasted('a-txid-never-recorded')).toBe(false);
      expect(markTransactionFailed('a-txid-never-recorded')).toBe(false);
      expect(markTransactionBroadcasted('pending-key')).toBe(true);
    });

    it('should handle failed transactions', () => {
      const txid = 'tx123';
      const origin = 'https://test.com';
      const method = 'xcp_broadcastTransaction';
      const params = [{ signedTx: 'hex...' }];

      recordTransaction(txid, origin, method, params, { status: 'pending' });
      markTransactionFailed(txid);

      const transaction = _testStore.getTransaction(txid);
      expect(transaction?.status).toBe('failed');
    });
  });

  describe('transaction statistics', () => {
    it('should return correct stats', () => {
      // Record various transactions
      recordTransaction('tx1', 'https://test.com', 'method1', [], { status: 'pending' });
      recordTransaction('tx2', 'https://test.com', 'method2', [], { status: 'broadcasted' });
      recordTransaction('tx3', 'https://test.com', 'method3', [], { status: 'failed' });

      markTransactionBroadcasted('tx2');
      markTransactionFailed('tx3');

      const stats = getTransactionStats();

      expect(stats.total).toBe(3);
      expect(stats.pending).toBe(1);
      expect(stats.broadcasted).toBe(1);
      expect(stats.failed).toBe(1);
    });

    it('should handle empty stats', () => {
      const stats = getTransactionStats();

      expect(stats.total).toBe(0);
      expect(stats.pending).toBe(0);
      expect(stats.broadcasted).toBe(0);
      expect(stats.failed).toBe(0);
    });
  });

  describe('cleanup and maintenance', () => {
    it('should clear all data', () => {
      // Add some data
      recordTransaction('tx1', 'https://test.com', 'method', [], { status: 'pending' });

      // Clear data
      clearReplayPreventionData();

      // Verify it's cleared
      const stats = getTransactionStats();
      expect(stats.total).toBe(0);
    });
  });
});