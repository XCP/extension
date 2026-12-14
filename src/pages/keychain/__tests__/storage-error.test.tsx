import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { t } from '@/i18n';
import KeychainStorageErrorPage from '../storage-error';

describe('KeychainStorageErrorPage', () => {
  it('renders corrupt-vault guidance and retries when clicked', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(<KeychainStorageErrorPage kind="corrupt" onRetry={onRetry} />);

    expect(screen.getByRole('heading')).toHaveTextContent(t('keychain_storage_error_corrupt_title'));
    expect(screen.getByRole('alert')).toHaveTextContent(t('keychain_storage_error_corrupt_body'));

    fireEvent.click(screen.getByRole('button', { name: t('common_try_again') }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  });

  it('renders unreadable-storage guidance and retries when clicked', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(<KeychainStorageErrorPage kind="unreadable" onRetry={onRetry} />);

    expect(screen.getByRole('heading')).toHaveTextContent(t('keychain_storage_error_unreadable_title'));
    expect(screen.getByRole('alert')).toHaveTextContent(t('keychain_storage_error_unreadable_body'));

    fireEvent.click(screen.getByRole('button', { name: t('common_try_again') }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  });
});
