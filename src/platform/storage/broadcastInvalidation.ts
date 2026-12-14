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

const broadcastEpochItem = storage.defineItem<number>(BROADCAST_EPOCH_KEY, {
  fallback: 0,
});

let lastSignaledEpoch = 0;
let activeWatchers = 0;
const selfEpochs = new Set<number>();

/**
 * Notify other extension contexts that a transaction broadcast settled.
 */
export async function signalBroadcastSettled(): Promise<void> {
  try {
    const current = await broadcastEpochItem.getValue().catch(() => 0);
    const next = Math.max(Date.now(), current + 1, lastSignaledEpoch + 1);
    lastSignaledEpoch = next;
    if (activeWatchers > 0) {
      selfEpochs.add(next);
      if (selfEpochs.size > 32) {
        const oldest = selfEpochs.values().next().value;
        if (oldest !== undefined) selfEpochs.delete(oldest);
      }
    }
    await broadcastEpochItem.setValue(next);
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
  activeWatchers += 1;
  let active = true;
  const unwatch = broadcastEpochItem.watch((next, prev) => {
    if (next === prev || !next) return;
    if (selfEpochs.has(next)) return;
    onInvalidated();
  });
  return () => {
    if (!active) return;
    active = false;
    activeWatchers = Math.max(0, activeWatchers - 1);
    if (activeWatchers === 0) selfEpochs.clear();
    unwatch();
  };
}
