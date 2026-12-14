import { useState } from 'react';
import { BiError, FiRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { t } from '@/i18n';

interface KeychainStorageErrorPageProps {
  kind: 'corrupt' | 'unreadable';
  onRetry: () => Promise<void>;
  /** Erases corrupt wallet data. Offered only for `corrupt`: unreadable storage may hold a sound vault. */
  onReset?: () => Promise<void>;
}

/**
 * Shown when stored keychain data is corrupted or unreadable so the wallet never
 * routes a user with an existing vault into first-run onboarding.
 */
export default function KeychainStorageErrorPage({ kind, onRetry, onReset }: KeychainStorageErrorPageProps) {
  const [isRetrying, setIsRetrying] = useState(false);
  const [isConfirmingReset, setIsConfirmingReset] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [resetFailed, setResetFailed] = useState(false);
  const canReset = kind === 'corrupt' && onReset !== undefined;
  const busy = isRetrying || isResetting;

  const handleRetry = async () => {
    setIsRetrying(true);
    try {
      await onRetry();
    } finally {
      setIsRetrying(false);
    }
  };

  const handleReset = async () => {
    if (!onReset) return;
    setIsResetting(true);
    setResetFailed(false);
    try {
      await onReset();
    } catch (error) {
      console.error('Failed to reset corrupt wallet data:', error);
      setResetFailed(true);
    } finally {
      setIsResetting(false);
    }
  };

  const title = kind === 'corrupt'
    ? t('keychain_storage_error_corrupt_title')
    : t('keychain_storage_error_unreadable_title');
  const body = kind === 'corrupt'
    ? t('keychain_storage_error_corrupt_body')
    : t('keychain_storage_error_unreadable_body');

  return (
    <section
      className="min-h-dvh flex items-center justify-center p-4 bg-gray-50"
      aria-labelledby="keychain-storage-error-title"
    >
      <div className="max-w-md w-full bg-white rounded-lg shadow-lg p-6">
        <div className="flex items-center mb-4">
          <BiError className="size-6 text-red-500 mr-3 shrink-0" aria-hidden="true" />
          <h1 id="keychain-storage-error-title" className="text-lg font-semibold text-gray-900">
            {title}
          </h1>
        </div>
        <p className="text-sm text-gray-600 mb-6" role="alert">
          {body}
        </p>
        <Button
          color="blue"
          fullWidth
          disabled={busy}
          onClick={() => void handleRetry()}
        >
          <FiRefreshCw className={`size-4 mr-2 ${isRetrying ? 'animate-spin' : ''}`} aria-hidden="true" />
          {t('common_try_again')}
        </Button>

        {canReset && !isConfirmingReset && (
          <Button
            color="gray"
            fullWidth
            className="mt-3"
            disabled={busy}
            onClick={() => setIsConfirmingReset(true)}
          >
            {t('common_reset_wallet')}
          </Button>
        )}

        {canReset && isConfirmingReset && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-4" data-testid="storage-error-reset-confirm">
            <p className="text-sm font-semibold text-red-800">{t('common_this_can_t_be_undone')}</p>
            <p className="mt-1 text-sm text-red-700">{t('keychain_storage_error_reset_confirm')}</p>
            {resetFailed && (
              <p className="mt-2 text-sm text-red-800" role="alert">{t('keychain_storage_error_reset_failed')}</p>
            )}
            <div className="mt-4 flex gap-2">
              <Button
                color="gray"
                fullWidth
                disabled={isResetting}
                onClick={() => {
                  setIsConfirmingReset(false);
                  setResetFailed(false);
                }}
              >
                {t('common_cancel')}
              </Button>
              <Button
                color="red"
                fullWidth
                disabled={busy}
                onClick={() => void handleReset()}
              >
                {isResetting ? t('wallets_reset_resetting') : t('common_reset_wallet')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
