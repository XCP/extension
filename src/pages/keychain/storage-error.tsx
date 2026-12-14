import { useState } from 'react';
import { BiError, FiRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { t } from '@/i18n';

interface KeychainStorageErrorPageProps {
  kind: 'corrupt' | 'unreadable';
  onRetry: () => Promise<void>;
}

/**
 * Shown when stored keychain data is corrupted or unreadable so the wallet never
 * routes a user with an existing vault into first-run onboarding.
 */
export default function KeychainStorageErrorPage({ kind, onRetry }: KeychainStorageErrorPageProps) {
  const [isRetrying, setIsRetrying] = useState(false);

  const handleRetry = async () => {
    setIsRetrying(true);
    try {
      await onRetry();
    } finally {
      setIsRetrying(false);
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
          disabled={isRetrying}
          onClick={() => void handleRetry()}
        >
          <FiRefreshCw className={`size-4 mr-2 ${isRetrying ? 'animate-spin' : ''}`} aria-hidden="true" />
          {t('common_try_again')}
        </Button>
      </div>
    </section>
  );
}
