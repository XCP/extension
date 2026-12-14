import { setBroadcastSettledListener } from '@/core/bitcoin/transactionBroadcaster';
import { setApiCacheBacking } from '@/core/counterparty/apiCache';
import { setSourcePubkeyProvider } from '@/core/counterparty/sourcePubkeyProvider';
import { recordZeldReads } from '@/core/zeld/recordReads';
import { setKnownZeldOutpointSource } from '@/core/zeld/signRequestZeld';
import {
  checkSessionRecovery,
  expireSessionIfNeeded,
  rearmSessionExpiry,
  SESSION_EXPIRY_ALARM,
  SessionRecoveryState,
} from '@/platform/auth/sessionManager';
import { markSessionRecovery } from '@/platform/auth/sessionReady';
import { deliverProviderEvent } from '@/platform/browser';
import { setCoinLockStore } from '@/platform/coinLockStore';
import { markServicesReady, whenServicesReady } from '@/platform/serviceReadiness';
import { signalBroadcastSettled } from '@/platform/storage/broadcastInvalidation';
import { getCachedKeychainMasterKey } from '@/platform/storage/keyStorage';
import { createSessionApiCache } from '@/platform/storage/sessionApiCache';
import { walletManager } from '@/platform/walletManager';
import { getApprovalService, registerApprovalService } from '@/services/approvalService';
import { getConnectionService } from '@/services/connectionService';
import { eventEmitterService } from '@/services/eventEmitterService';
import { getPopupMonitorService } from '@/services/popupMonitorService';
import { announceReadinessToConnectedTabs } from '@/services/provider/announceReadiness';
import { registerProviderService } from '@/services/providerService';
import { registerProviderSigningService } from '@/services/providerSigningService';
import { getUpdateService } from '@/services/updateService';
import { getWalletService, registerWalletService } from '@/services/walletService';

/**
 * Alarms earlier versions created. Alarms outlive the version that created them, and a periodic one
 * wakes the worker whether or not anything still listens for it, so an update clears them once.
 * Clearing one that does not exist is a no-op.
 */
const LEGACY_ALARMS = [
  'keep-alive',
  'notification-poll',
  'update-service-periodic-check',
  // Per-service keep-alive and persistence alarms from the old service base class.
  ...['ApprovalService', 'BlockchainService', 'ConnectionService', 'EventEmitterService', 'TransactionService']
    .flatMap(service => [`${service}-keepalive`, `${service}-persist`]),
];

export default defineBackground(() => {
  // Share short-lived Counterparty read caches between background approvals and popup opens.
  setApiCacheBacking(createSessionApiCache());
  // Signal open popup/sidepanel documents to drop stale in-memory caches after background broadcasts.
  setBroadcastSettledListener(() => {
    void signalBroadcastSettled();
  });
  // No tab listeners here on purpose: every one of them wakes this worker on every page load in
  // the browser. Which tabs a provider event concerns is learned from provider ports instead
  // (see platform/browser.ts). Nor a runtime.onMessage one: nothing sends the worker one-off
  // messages; extension pages and content scripts reach it over proxy ports (platform/proxy).

  // Everything that can wake the worker is registered here, in the first turn: Chrome delivers the
  // waking event only to listeners that exist by the end of it. Each handler waits for
  // initialisation (whenServicesReady) before acting on wallet state.
  //  - The popup-lifecycle port, which cancels a signing request whose approval window closed.
  //  - onUpdateAvailable, which Chrome may fire once, on the very wake it causes.
  //  - onInstalled, which fires once after an update and clears the alarms older versions left.
  //  - onAlarm, for the session-expiry alarm (below).
  getPopupMonitorService().initialize();
  getUpdateService().listen();
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason !== 'update') return;
    for (const name of LEGACY_ALARMS) {
      chrome.alarms.clear(name).catch(error => console.warn('[Background] Could not clear legacy alarm:', name, error));
    }
  });

  console.log('[Background] Core listeners registered');

  // ============================================================
  // SERVICE INITIALIZATION
  // ============================================================

  // Sequential initialization to ensure proper ordering
  async function initializeServices(): Promise<void> {
    try {
      // 1. Register proxy services first (synchronous, sets up message listeners)
      registerWalletService();
      registerProviderService();
      registerApprovalService();
      registerProviderSigningService();
      // Approvals fall back on the wallet's own record of its ZELD outputs when the indexer is down.
      recordZeldReads((address, update) => getWalletService().recordZeldOutpoints(address, update));
      setKnownZeldOutpointSource(address => getWalletService().getKnownZeldOutpoints(address));
      // Site transactions are reviewed here, so this is where a data output's recovery key is
      // checked against the signer's own (core/counterparty/transactionSafety.ts). The popup
      // registers its own provider for compose; without this one the review never knew the key.
      setSourcePubkeyProvider(address => walletManager.findAddressPubkey(address));
      // Site signing requests are checked against the wallet's locked coins, and an offer
      // signature locks the coins it commits.
      setCoinLockStore({
        read: address => getWalletService().getCoinLocks(address),
        update: (address, update) => getWalletService().updateCoinLocks(address, update),
        commit: (address, commitments) => getWalletService().addOfferCoinLocks(address, commitments),
        cancelOffers: (address, origin, intent) => getWalletService().cancelOfferCoinLocks(address, origin, intent),
      });
      console.log('[Background] Proxy services registered');

      // 2. Initialize the approval and connection services. Registering a proxy only answers
      //    calls; initializing is what resumes an approval left pending by the previous worker
      //    and installs the handler that completes a connect approval nobody is waiting on any
      //    more. Approval first: the connection service registers its handler on it.
      await getApprovalService().initialize();
      getConnectionService().initialize();
      console.log('[Background] ApprovalService and ConnectionService initialized');

      // 3. Initialize update service (its listener was registered in the first turn). An update
      //    never reloads the extension out from under an approval waiting on the user.
      const updateService = getUpdateService();
      updateService.addBusyCheck(() => getApprovalService().hasPendingApproval());
      await updateService.initialize();
      console.log('[Background] UpdateService initialized');

      // 4. Check session recovery state (may lock wallets if session expired). Anything that
      //    re-derives from the session master key waits on the outcome of this — see sessionReady.
      const recoveryState = await checkSessionRecovery();
      markSessionRecovery(recoveryState);
      if (recoveryState === SessionRecoveryState.LOCKED) {
        // A fresh worker holds no decrypted state, and recovery has already cleared an expired
        // session. The one thing a wake can still find is a master key left without its session
        // (a crash between the two removals); only then is there anything to lock. Locking an
        // already-locked wallet on every wake cost a storage round trip each time and, while the
        // popup notification was awaited, held every waiting dApp request for ~5s.
        if (await getCachedKeychainMasterKey()) {
          await getWalletService().lockKeychain();
          console.log('[Background] Wallets locked due to session recovery state');
        }
      } else if (recoveryState === SessionRecoveryState.NEEDS_REAUTH) {
        console.log('[Background] Session valid; wallet secrets will be re-derived from the session master key');
      }
      if (recoveryState !== SessionRecoveryState.LOCKED) {
        // Re-arm the auto-lock alarm in case it was lost (extension update,
        // or a crash between alarm scheduling calls). No-op when expired.
        await rearmSessionExpiry();
      }

      // 5. Load the keychain before anything is served. The master key outlives the worker but the
      //    decrypted keychain does not, and every answer about accounts, permissions or lock state
      //    reads from it — so it is loaded once, here, rather than checked for on each call.
      await getWalletService().ensureKeychainLoaded();

      // 6. Open the barrier proxied calls have been waiting at — see serviceReadiness.
      markServicesReady();

      // 7. Tell tabs that were already open that the worker is back.
      await announceReadinessToConnectedTabs();

      console.log('[Background] All services initialized successfully');
    } catch (error) {
      console.error('[Background] Service initialization failed:', error);
      // An initialisation that failed cannot vouch for the session, so callers waiting on it are
      // told locked rather than left hanging. The barrier then opens on that verdict: a call that
      // fails is recoverable, a call that hangs is not.
      markSessionRecovery(SessionRecoveryState.LOCKED);
      markServicesReady();
    }
  }

  // Start initialization (non-blocking to avoid Chrome timeout)
  void initializeServices();

  // Session expiry is authoritative in persisted metadata; idle workers may suspend. The one alarm
  // this version uses, so the one listener.
  if (chrome?.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== SESSION_EXPIRY_ALARM) return;
      // A delayed alarm for an earlier deadline must not lock a renewed session.
      whenServicesReady().then(() => expireSessionIfNeeded()).catch(error => {
        console.error('[Background] Session expiry check failed:', error);
      });
    });
  }


  /**
   * Deliver a provider event to the pages of one origin: only to the tabs that origin's pages were
   * seen using the provider from, never to every tab. The worker cannot read `tab.url` (it holds
   * neither the `tabs` permission nor host permissions), so the tabs are the ones recorded from
   * provider ports; the content script still drops any event not addressed to its own page.
   */
  // Internal events have a typed contract; the emitter observes asynchronous delivery failures.
  eventEmitterService.on('emit-provider-event', async ({ origin, event, data }) => {
    await deliverProviderEvent(origin, event, data);
  });


  // No onSuspend teardown, on purpose. Nothing needs saving there: every service persists its
  // state as it changes, and the worker's memory goes with it. Tearing down was harmful instead:
  // on an event-page browser a suspend can be canceled, and the torn-down worker kept running with
  // the provider-event forwarder above, the update listener and the popup monitor all gone.

  console.debug('Background script initialized');
});
