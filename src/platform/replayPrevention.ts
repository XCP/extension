/**
 * Double-submit guard for broadcasts.
 *
 * Refuses a request identical to one this context recorded in the last five minutes, unless that
 * attempt failed. It is a UX guard, not a security control: rebroadcasting the same signed bytes is
 * idempotent at the node, and the same inputs cannot be spent twice.
 *
 * Requests are compared by a SHA-256 digest of their serialized params, so a large transaction is
 * compared in full rather than by a truncated prefix.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeString } from '@/core/encryption/buffer';

interface TransactionRecord {
  txid: string;
  timestamp: number;
  origin: string;
  method: string;
  /** SHA-256 of the JSON-serialized params. */
  paramsDigest: string;
  status: 'pending' | 'broadcasted' | 'failed';
}

const MAX_ORIGIN_LENGTH = 2048;
const MAX_METHOD_LENGTH = 128;
const MAX_TXID_LENGTH = 128;

/** How long an identical request is refused after a pending or successful attempt. */
const REPLAY_WINDOW_MS = 5 * 60 * 1000;
/** How long records are kept at all. */
const RETENTION_MS = 24 * 60 * 60 * 1000;

function truncateString(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str;
  return str.slice(0, maxLength - 12) + '[truncated]';
}

/** Digest of the params; params that cannot be serialized never match anything. */
function digestParams(params: unknown[]): string | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(params);
  } catch {
    return null;
  }
  return bytesToHex(sha256(encodeString(serialized)));
}

class ReplayPreventionStore {
  private transactions = new Map<string, TransactionRecord>();

  private prune(now: number): void {
    for (const [txid, record] of this.transactions.entries()) {
      if (now - record.timestamp > RETENTION_MS) this.transactions.delete(txid);
    }
  }

  addTransaction(record: TransactionRecord): void {
    this.prune(record.timestamp);
    this.transactions.set(record.txid, record);
  }

  getTransaction(txid: string): TransactionRecord | undefined {
    return this.transactions.get(txid);
  }

  hasTransaction(txid: string): boolean {
    return this.transactions.has(txid);
  }

  values(): TransactionRecord[] {
    return Array.from(this.transactions.values());
  }

  /**
   * @returns true when a record existed under this key. A false return means the caller used a key
   *   nothing was stored under, which previously passed unnoticed and left records 'pending'
   *   forever — so the outcome is reported rather than swallowed.
   */
  updateTransactionStatus(txid: string, status: TransactionRecord['status']): boolean {
    const record = this.transactions.get(txid);
    if (!record) return false;
    record.status = status;
    return true;
  }

  clear(): void {
    this.transactions.clear();
  }
}

const store = new ReplayPreventionStore();

/**
 * Whether an identical request (same origin, method and params) is pending or succeeded within
 * the last five minutes.
 */
export async function checkReplayAttempt(
  origin: string,
  method: string,
  params: unknown[],
): Promise<{ isReplay: boolean; reason?: string }> {
  try {
    const paramsDigest = digestParams(params);
    if (paramsDigest === null) return { isReplay: false };
    const now = Date.now();
    for (const record of store.values()) {
      if (
        record.origin === origin
        && record.method === method
        && record.paramsDigest === paramsDigest
        && now - record.timestamp < REPLAY_WINDOW_MS
        && record.status !== 'failed'
      ) {
        return { isReplay: true, reason: 'Identical request made within the last 5 minutes' };
      }
    }
    return { isReplay: false };
  } catch (error) {
    // Fail closed: if we can't verify it's not a replay, reject for safety
    console.error('Error checking replay attempt:', error);
    return { isReplay: true, reason: 'Internal error - request blocked for safety' };
  }
}

/** Record a request so an identical one is refused while it is pending or after it succeeded. */
export function recordTransaction(
  txid: string,
  origin: string,
  method: string,
  params: unknown[],
  options: { status?: TransactionRecord['status'] } = {},
): void {
  const paramsDigest = digestParams(params);
  if (paramsDigest === null) return;
  store.addTransaction({
    txid: truncateString(txid, MAX_TXID_LENGTH),
    timestamp: Date.now(),
    origin: truncateString(origin, MAX_ORIGIN_LENGTH),
    method: truncateString(method, MAX_METHOD_LENGTH),
    paramsDigest,
    status: options.status ?? 'pending',
  });
}

/** Check if a transaction hash has already been broadcasted */
export function isTransactionBroadcasted(txid: string): boolean {
  return store.getTransaction(txid)?.status === 'broadcasted';
}

/** Mark a transaction as broadcasted */
export function markTransactionBroadcasted(txid: string): boolean {
  return store.updateTransactionStatus(txid, 'broadcasted');
}

/** Mark a transaction as failed, so an identical retry is allowed. */
export function markTransactionFailed(txid: string): boolean {
  return store.updateTransactionStatus(txid, 'failed');
}

/** Transaction statistics for monitoring */
export function getTransactionStats(): { total: number; pending: number; broadcasted: number; failed: number } {
  const transactions = store.values();
  return {
    total: transactions.length,
    pending: transactions.filter(t => t.status === 'pending').length,
    broadcasted: transactions.filter(t => t.status === 'broadcasted').length,
    failed: transactions.filter(t => t.status === 'failed').length,
  };
}

/** Clear all replay prevention data (for testing or reset) */
export function clearReplayPreventionData(): void {
  store.clear();
}

// Export the store for testing purposes
export const _testStore = store;
