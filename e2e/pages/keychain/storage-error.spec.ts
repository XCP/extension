/**
 * Storage Error Page Tests
 *
 * When the stored keychain record fails validation, the wallet shows the storage-error page
 * instead of onboarding. From there the user can erase the corrupt data and start over.
 */

import { expect, walletTest } from '@e2e/fixtures';
import { onboarding } from '@e2e/selectors';

walletTest.describe('Storage error page', () => {
  walletTest('erases corrupt wallet data after a confirmation and returns to onboarding', async ({ page }) => {
    await page.evaluate(() => chrome.storage.local.set({ keychainRecord: { broken: true } }));
    await page.reload();

    await expect(page.getByRole('heading', { name: 'Wallet data could not be opened' })).toBeVisible({ timeout: 10000 });
    await expect(onboarding.createWalletButton(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Reset Wallet' }).click();
    await expect(page.getByText(/This erases the wallet data stored in this browser/)).toBeVisible();
    await page.getByTestId('storage-error-reset-confirm').getByRole('button', { name: 'Reset Wallet' }).click();

    await expect(onboarding.createWalletButton(page)).toBeVisible({ timeout: 10000 });
    const stored = await page.evaluate(() => chrome.storage.local.get('keychainRecord'));
    expect(stored.keychainRecord ?? null).toBeNull();
  });

  walletTest('keeps a readable wallet when the page is not shown', async ({ page }) => {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Wallet data could not be opened' })).toHaveCount(0);
    const stored = await page.evaluate(() => chrome.storage.local.get('keychainRecord'));
    expect(stored.keychainRecord).toBeTruthy();
  });
});
