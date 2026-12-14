import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

  it('offers a reset for corrupt data only after a confirmation', async () => {
    const onReset = vi.fn().mockResolvedValue(undefined);
    render(<KeychainStorageErrorPage kind="corrupt" onRetry={vi.fn()} onReset={onReset} />);

    fireEvent.click(screen.getByRole('button', { name: t('common_reset_wallet') }));
    expect(onReset).not.toHaveBeenCalled();
    expect(screen.getByText(t('keychain_storage_error_reset_confirm'))).toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('storage-error-reset-confirm')).getByRole('button', { name: t('common_reset_wallet') }));
    await waitFor(() => expect(onReset).toHaveBeenCalledTimes(1));
  });

  it('cancels the reset without erasing anything', () => {
    const onReset = vi.fn();
    render(<KeychainStorageErrorPage kind="corrupt" onRetry={vi.fn()} onReset={onReset} />);

    fireEvent.click(screen.getByRole('button', { name: t('common_reset_wallet') }));
    fireEvent.click(screen.getByRole('button', { name: t('common_cancel') }));

    expect(onReset).not.toHaveBeenCalled();
    expect(screen.queryByText(t('keychain_storage_error_reset_confirm'))).not.toBeInTheDocument();
  });

  it('says so when the reset fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onReset = vi.fn().mockRejectedValue(new Error('not corrupt'));
    render(<KeychainStorageErrorPage kind="corrupt" onRetry={vi.fn()} onReset={onReset} />);

    fireEvent.click(screen.getByRole('button', { name: t('common_reset_wallet') }));
    fireEvent.click(within(screen.getByTestId('storage-error-reset-confirm')).getByRole('button', { name: t('common_reset_wallet') }));

    expect(await screen.findByText(t('keychain_storage_error_reset_failed'))).toBeInTheDocument();
  });

  it('offers no reset when storage was unreadable, since the vault may be sound', () => {
    render(<KeychainStorageErrorPage kind="unreadable" onRetry={vi.fn()} onReset={vi.fn()} />);

    expect(screen.queryByRole('button', { name: t('common_reset_wallet') })).not.toBeInTheDocument();
  });
});
