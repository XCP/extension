/**
 * Cross-context post-broadcast cache invalidation signal.
 *
 * Broadcasts settle in whichever context called `broadcastTransaction` (the background service
 * worker for dApp requests and `walletService.broadcastTransaction`, or a UI document for direct
 * consolidation broadcasts). Clearing caches in that context alone leaves other open extension
 * documents holding stale in-memory balance, UTXO, Counterparty, and ZELD caches.
 *
 * Uses a non-secret `local:` key (`chrome.storage.local`) rather than `chrome.storage.session`
 * so UI documents never register a `chrome.storage.session.onChanged` listener.
 */

import { storage } from '#imports';
import { clearBalanceCache } from '@/core/bitcoin/balance';
import { clearBitcoinCaches } from '@/core/bitcoin/utxo';
import { clearMemoryApiCache } from '@/core/counterparty/apiCache';
import { clearZeldCaches } from '@/core/zeld/api';

export const BROADCAST_EPOCH_KEY = 'local:broadcastEpoch' as const;

export interface BroadcastSignal {
  epoch: number;
  writer: string;
}

type StoredBroadcastSignal = BroadcastSignal | number | null;

const broadcastEpochItem = storage.defineItem<StoredBroadcastSignal>(BROADCAST_EPOCH_KEY, {
  fallback: null,
});

const WRITER_ID = crypto.randomUUID();
let lastSignaledEpoch = 0;

function extractEpoch(value: StoredBroadcastSignal): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (value && typeof value === 'object' && typeof value.epoch === 'number' && Number.isFinite(value.epoch) && value.epoch > 0) {
    return value.epoch;
  }
  return 0;
}

function extractWriter(value: StoredBroadcastSignal): string | null {
  return value && typeof value === 'object' && typeof value.writer === 'string' ? value.writer : null;
}

/**
 * Notify other extension contexts that a transaction broadcast settled.
 */
export async function signalBroadcastSettled(): Promise<void> {
  try {
    const current = await broadcastEpochItem.getValue().catch(() => null);
    const next = Math.max(Date.now(), extractEpoch(current) + 1, lastSignaledEpoch + 1);
    lastSignaledEpoch = next;
    await broadcastEpochItem.setValue({ epoch: next, writer: WRITER_ID });
  } catch {
    // Storage failures are best-effort; the broadcasting context already settled locally.
  }
}

/**
 * Flush this document's in-memory balance, UTXO, Counterparty, and ZELD caches without rewriting
 * the shared session backing (already cleared by the broadcasting context).
 */
export function clearLocalRuntimeCaches(): void {
  clearMemoryApiCache();
  clearBitcoinCaches();
  clearBalanceCache();
  clearZeldCaches();
}

/**
 * Watch for broadcast settlement signals written by other extension contexts.
 */
export function watchBroadcastInvalidation(
  onInvalidated: () => void = clearLocalRuntimeCaches,
): () => void {
  return broadcastEpochItem.watch((next, prev) => {
    const nextEpoch = extractEpoch(next);
    if (!nextEpoch) return;
    const nextWriter = extractWriter(next);
    if (nextWriter === WRITER_ID) return;
    if (nextEpoch === extractEpoch(prev) && nextWriter === extractWriter(prev)) return;
    onInvalidated();
  });
}
