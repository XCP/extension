/**
 * Non-secret background-to-UI vault lifecycle signal.
 *
 * Extension pages (popup and side panel) never import `keyStorage.ts` or register
 * `chrome.storage.session.onChanged` listeners. Instead, the background writes a small
 * monotonic lifecycle event to `chrome.storage.local` whenever the vault locks, unlocks,
 * or resets, and UI surfaces react to it without touching session secrets.
 */

import { storage } from '#imports';

export type VaultSessionEvent = 'locked' | 'unlocked' | 'reset';

export interface VaultSessionSignal {
  event: VaultSessionEvent;
  epoch: number;
}

export const VAULT_SESSION_SIGNAL_KEY = 'local:vaultSessionSignal' as const;

const vaultSessionSignalItem = storage.defineItem<VaultSessionSignal | null>(
  VAULT_SESSION_SIGNAL_KEY,
  {
    fallback: null,
  },
);

let lastEmittedEpoch = 0;

function isValidVaultSessionSignal(value: unknown): value is VaultSessionSignal {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.event === 'locked' ||
      candidate.event === 'unlocked' ||
      candidate.event === 'reset') &&
    typeof candidate.epoch === 'number' &&
    Number.isFinite(candidate.epoch) &&
    candidate.epoch > 0
  );
}

/**
 * Broadcast a vault lifecycle transition from the background to open extension pages.
 * Best-effort: storage notification failures must never abort security-critical lock cleanup.
 */
export async function emitVaultSessionSignal(event: VaultSessionEvent): Promise<void> {
  try {
    const current = await vaultSessionSignalItem.getValue().catch(() => null);
    const currentEpoch = isValidVaultSessionSignal(current) ? current.epoch : 0;
    const epoch = Math.max(Date.now(), currentEpoch + 1, lastEmittedEpoch + 1);
    lastEmittedEpoch = epoch;
    await vaultSessionSignalItem.setValue({ event, epoch });
  } catch (error) {
    // Best-effort UI notification; background state is already authoritative.
    console.warn('[sessionSignal] Failed to emit vault session signal:', error);
  }
}

/**
 * Subscribe to background-emitted vault lifecycle signals (`locked`, `unlocked`, `reset`).
 * Uses `chrome.storage.local` exclusively and never attaches a `storage.session` listener.
 */
export function watchVaultSessionSignal(
  onSignal: (event: VaultSessionEvent) => void,
): () => void {
  return vaultSessionSignalItem.watch((next, prev) => {
    if (!isValidVaultSessionSignal(next)) return;
    if (
      isValidVaultSessionSignal(prev) &&
      prev.epoch === next.epoch &&
      prev.event === next.event
    ) {
      return;
    }
    onSignal(next.event);
  });
}
