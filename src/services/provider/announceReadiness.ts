import { getAnnouncedNonEmptyOrigins, wereAccountsAnnounced } from '@/platform/browser';
import { getConnectionService } from '@/services/connectionService';
import { eventEmitterService } from '@/services/eventEmitterService';
import { getWalletService } from '@/services/walletService';

/**
 * Re-announce each connected origin's accounts once the background worker has finished waking.
 *
 * A page that was open when the worker died holds a dead port and has no way to notice it came
 * back. Sending the current accounts brings open tabs back in sync over the existing provider
 * event path:
 * - When unlocked, each connected origin whose last announcement differs receives `[activeAddress]`.
 * - When locked (for instance after a session expired while the worker was suspended), the vault
 *   cannot be decrypted to read `connectedWebsites`, so every origin whose last announcement in
 *   this browser session was non-empty receives `accountsChanged: []`. Subsequent locked wakes
 *   then see `[]` and send nothing.
 */
export async function announceReadinessToConnectedTabs(): Promise<void> {
  try {
    const walletService = getWalletService();
    if (!(await walletService.isKeychainUnlocked())) {
      const staleOrigins = await getAnnouncedNonEmptyOrigins();
      for (const origin of staleOrigins) {
        eventEmitterService.emit('emit-provider-event', {
          origin,
          event: 'accountsChanged',
          data: [],
        });
      }
      if (staleOrigins.length > 0) {
        console.log('[Background] Announced lock to', staleOrigins.length, 'origin(s)');
      }
      return;
    }

    // Asked of the service that owns the answer, not read off the settings it keeps it in.
    const origins = await getConnectionService().getConnectedOrigins();
    if (origins.length === 0) return;

    const activeAddress = await walletService.getActiveAddress();
    const accounts = activeAddress ? [activeAddress.address] : [];

    let announced = 0;
    for (const origin of origins) {
      if (await wereAccountsAnnounced(origin, accounts)) continue;
      eventEmitterService.emit('emit-provider-event', {
        origin,
        event: 'accountsChanged',
        data: accounts,
      });
      announced++;
    }
    if (announced > 0) console.log('[Background] Re-announced accounts to', announced, 'origin(s)');
  } catch (error) {
    // A page that misses this falls back to asking, which now answers correctly anyway.
    console.warn('[Background] Could not announce readiness:', error);
  }
}
