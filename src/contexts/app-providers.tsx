import { type ReactElement, type ReactNode, useCallback, useEffect, useRef } from 'react';
import { ErrorBoundary } from '@/components/layout/error-boundary';
import { ApiStatusProvider } from '@/contexts/api-status-context';
import { HeaderProvider, useHeader } from '@/contexts/header-context';
import { SettingsProvider, useSettings } from '@/contexts/settings-context';
import { useWallet, WalletProvider } from '@/contexts/wallet-context';
import { getAutoLockTimeoutMs } from '@/core/settings';
import { useIdleTimer } from '@/hooks/useIdleTimer';
import { t } from '@/i18n';
import { type ActivityReporter, createActivityReporter } from '@/platform/activityReporter';

interface AppProvidersProps {
  children: ReactNode;
}

/**
 * Drops the header caches when the keychain locks.
 *
 * They hold balances, owned assets and the addresses holding them. Locking is meant to drop that —
 * wallet-context nulls activeWallet and activeAddress on the same event — but HeaderProvider sits
 * above the routes and does not unmount when the UI returns to the unlock screen, so the holdings
 * would otherwise stay in memory across an explicit lock.
 *
 * This lives here rather than inside HeaderProvider so that header-context stays independent of
 * wallet-context.
 */
function ClearHeaderCachesOnLock(): null {
  const { keychainLocked } = useWallet();
  const { clearAllCaches } = useHeader();

  useEffect(() => {
    if (keychainLocked) clearAllCaches();
  }, [keychainLocked, clearAllCaches]);

  return null;
}

/**
 * Wraps children with idle timer functionality and manages wallet/settings loading states.
 * @param {Object} props - Component props
 * @param {ReactNode} props.children - Child components
 * @returns {ReactElement | null} Idle timer wrapped content or null if not loaded
 */
function IdleTimerWrapper({ children }: { children: ReactNode }): ReactElement | null {
  const {
    setLastActiveTime,
    expireSessionIfNeeded,
    isLoading: walletLoading,
    authState,
    hardwareOperationInProgress,
  } = useWallet();
  const { settings, isLoading: settingsLoading, refreshSettings } = useSettings();
  const prevAuthStateRef = useRef(authState);

  // Re-fetch settings when wallet becomes unlocked.
  // On page reload, both popup and background need to restore from session storage.
  // Settings may be fetched before the background's keychain is restored, returning defaults.
  // This refresh ensures we get the correct settings after the keychain is confirmed loaded.
  useEffect(() => {
    if (prevAuthStateRef.current !== 'UNLOCKED' && authState === 'UNLOCKED' && !walletLoading) {
      refreshSettings().catch((error: unknown) => {
        console.error('Failed to refresh settings after unlock:', error);
      });
    }
    prevAuthStateRef.current = authState;
  }, [authState, walletLoading, refreshSettings]);

  // Delegate idle expiry to the background, which holds the authoritative last-active timestamp
  // across all open surfaces (popup, side panel, approval windows) and any active hardware lease.
  const handleIdle = useCallback(() => {
    if (authState === 'UNLOCKED') {
      expireSessionIfNeeded().catch(error => {
        console.error('[IdleTimer] Failed to check session expiry on idle:', error);
      });
    }
  }, [authState, expireSessionIfNeeded]);

  // Activity reaches the background in batches (see createActivityReporter): the local idle timer
  // below still resets on every event, and the background's deadline still follows the last one.
  const reporterRef = useRef<ActivityReporter | null>(null);
  useEffect(() => {
    if (authState !== 'UNLOCKED') return;
    const reporter = createActivityReporter((activityTime) => {
      setLastActiveTime(activityTime).catch((error: unknown) => {
        console.error('[IdleTimer] Failed to report activity:', error);
      });
    });
    reporterRef.current = reporter;
    // A popup closes without unmounting React; this is the last moment it reliably runs code.
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') reporter.flush();
    };
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('pagehide', reporter.flush);
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('pagehide', reporter.flush);
      reporter.flush();
      reporter.dispose();
      if (reporterRef.current === reporter) reporterRef.current = null;
    };
  }, [authState, setLastActiveTime]);

  const handleAction = useCallback(() => {
    // Only update last active time if we're unlocked
    if (authState === 'UNLOCKED') {
      reporterRef.current?.activity();
    }
  }, [authState]);

  const handleActive = useCallback(() => {
    // This only triggers when transitioning from idle back to active
    if (authState === 'UNLOCKED') {
      reporterRef.current?.activity();
    }
  }, [authState]);

  // Compute timeout from timer setting
  const autoLockTimeout = settings?.autoLockTimer ? getAutoLockTimeoutMs(settings.autoLockTimer) : 0;

  // Disable idle timer if timeout is 0 or undefined
  const isIdleTimerEnabled = autoLockTimeout > 0;

  // Use native idle timer hook - MUST be called before any early returns
  // Disabled during hardware wallet operations to prevent locking mid-confirmation.
  // Keep listening after idle (`stopOnIdle: false`) because another surface may keep the session
  // alive; when the user returns to this surface, activity must resume reporting to background.
  useIdleTimer({
    timeout: autoLockTimeout,
    onIdle: handleIdle,
    onActive: handleActive,
    onAction: handleAction,
    disabled: !isIdleTimerEnabled || authState !== 'UNLOCKED' || walletLoading || settingsLoading || hardwareOperationInProgress,
    stopOnIdle: false,
  });

  if (walletLoading || settingsLoading) {
    // Wait for both wallet and settings to load before rendering
    return null;
  }

  return <>{children}</>;
}

export function AppProviders({ children }: AppProvidersProps): ReactElement {
  return (
    <ErrorBoundary
      fallback={
        <div className="min-h-dvh flex items-center justify-center p-4">
          <div className="text-center">
            <h2 className="text-lg font-semibold mb-2">{t('app_providers_application_error')}</h2>
            <p className="text-sm text-gray-600">{t('app_providers_please_refresh_the_page_to')}</p>
          </div>
        </div>
      }
    >
      <ErrorBoundary
        fallback={
          <div className="min-h-dvh flex items-center justify-center p-4">
            <div className="text-center">
              <h2 className="text-lg font-semibold mb-2">{t('app_providers_settings_error')}</h2>
              <p className="text-sm text-gray-600">{t('app_providers_unable_to_load_settings_please')}</p>
            </div>
          </div>
        }
      >
        <SettingsProvider>
            <ErrorBoundary
              fallback={
                <div className="min-h-dvh flex items-center justify-center p-4">
                  <div className="text-center">
                    <h2 className="text-lg font-semibold mb-2">{t('app_providers_wallet_error')}</h2>
                    <p className="text-sm text-gray-600">{t('app_providers_unable_to_load_wallet_please')}</p>
                  </div>
                </div>
              }
            >
              <WalletProvider>
                <IdleTimerWrapper>
                  <ApiStatusProvider>
                    <HeaderProvider>
                      <ClearHeaderCachesOnLock />
                      {children}
                    </HeaderProvider>
                  </ApiStatusProvider>
                </IdleTimerWrapper>
              </WalletProvider>
            </ErrorBoundary>
          </SettingsProvider>
      </ErrorBoundary>
    </ErrorBoundary>
  );
}
