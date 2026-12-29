/**
 * Compose Send Page Tests (/compose/send)
 *
 * Tests for the main send transaction form including validation,
 * address type compatibility, and user interactions.
 */

import { expect, navigateTo, walletTest } from '@e2e/fixtures';
import { compose, index } from '@e2e/selectors';
import { TEST_ADDRESSES, TEST_AMOUNTS } from '@e2e/test-data';
import {
  clickBack,
  enableValidationBypass,
  waitForReview,
} from '../../../compose-test-helpers';

walletTest.describe('Compose Send Page (/compose/send)', () => {
  walletTest.beforeEach(async ({ page }) => {
    await enableValidationBypass(page);
  });

  // Ensure we start from the index (wallet) page for each test
  walletTest.beforeEach(async ({ page }) => {
    // Navigate to wallet/index if not already there
    if (!page.url().includes('/index')) {
      await navigateTo(page, 'wallet');
    }
    // Wait for send button to be visible
    await page.locator('button[aria-label="Send tokens"]').waitFor({ state: 'visible', timeout: 10000 });
  });

  walletTest('can navigate to send from dashboard', async ({ page }) => {
    const sendButton = index.sendButton(page);
    await expect(sendButton).toBeVisible({ timeout: 5000 });
    await sendButton.click();

    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
  });

  walletTest('send form has destination input', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const destinationInput = compose.send.recipientInput(page);
    await expect(destinationInput).toBeVisible({ timeout: 5000 });
  });

  walletTest('send form has quantity input', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const quantityInput = compose.send.quantityInput(page);
    await expect(quantityInput).toBeVisible({ timeout: 5000 });
  });

  walletTest('send form validates destination address', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const destinationInput = compose.send.recipientInput(page);
    await destinationInput.fill('invalid-address');
    await destinationInput.blur();

    // Invalid address should disable submit button
    const submitButton = compose.common.submitButton(page);
    await expect(submitButton).toBeDisabled({ timeout: 5000 });
  });

  walletTest('send form accepts valid address and enables submit', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const destinationInput = compose.send.recipientInput(page);
    const testAddress = TEST_ADDRESSES.mainnet.p2wpkh;
    await destinationInput.fill(testAddress);

    const quantityInput = compose.send.quantityInput(page);
    await quantityInput.fill('0.001');

    // Verify values were accepted
    await expect(destinationInput).toHaveValue(testAddress);
    await expect(quantityInput).toHaveValue('0.001');

    // Submit button should be enabled with valid inputs
    const submitButton = compose.common.submitButton(page);
    await expect(submitButton).toBeEnabled({ timeout: 5000 });
  });

  walletTest('send form shows fee rate selector', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const destinationInput = compose.send.recipientInput(page);
    await destinationInput.fill(TEST_ADDRESSES.mainnet.p2wpkh);

    const quantityInput = compose.send.quantityInput(page);
    await quantityInput.fill('0.001');

    await page.waitForLoadState('networkidle');

    // Fee Rate label should be visible (form has showFeeRate={true})
    const feeRateLabel = page.locator('label:has-text("Fee Rate")');
    await expect(feeRateLabel).toBeVisible({ timeout: 5000 });
  });

  walletTest('can navigate back from send form', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });

    const backButton = compose.common.headerBackButton(page);
    await backButton.click();

    await expect(page).toHaveURL(/index/, { timeout: 5000 });
  });

  walletTest('validates amount - rejects zero', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    await compose.send.recipientInput(page).fill(TEST_ADDRESSES.mainnet.p2wpkh);
    await compose.send.quantityInput(page).fill(TEST_AMOUNTS.zero);
    await compose.send.quantityInput(page).blur();

    // Zero amount should disable submit button
    const submitButton = compose.common.submitButton(page);
    await expect(submitButton).toBeDisabled({ timeout: 5000 });
  });

  // Note: Balance validation happens server-side via compose API, not client-side.
  // The submit button is enabled until the compose API returns an error.
  // This test verifies that large amounts can be entered (client allows any amount).
  walletTest('allows entering large amounts', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    await compose.send.recipientInput(page).fill(TEST_ADDRESSES.mainnet.p2wpkh);
    await compose.send.quantityInput(page).fill(TEST_AMOUNTS.veryLarge);
    await compose.send.quantityInput(page).blur();

    // Button remains enabled - validation happens when compose API is called
    const submitButton = compose.common.submitButton(page);
    await expect(submitButton).toBeEnabled({ timeout: 5000 });
  });

  walletTest('shows Max button for BTC', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    // Max button should be visible (part of AmountWithMaxInput component)
    const maxButton = page.locator('button:has-text("Max")');
    await expect(maxButton).toBeVisible({ timeout: 5000 });
  });

  walletTest('shows balance header', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    const balanceInfo = page.locator('text=/BTC|Available|Balance/i').first();
    await expect(balanceInfo).toBeVisible({ timeout: 5000 });
  });

  walletTest('handles paste into address field', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    const testAddress = TEST_ADDRESSES.mainnet.p2tr;
    await page.evaluate((addr) => navigator.clipboard.writeText(addr), testAddress);

    await compose.send.recipientInput(page).focus();
    await page.keyboard.press('Control+V');

    // Verify the address was pasted correctly
    await expect(compose.send.recipientInput(page)).toHaveValue(testAddress, { timeout: 5000 });
  });
});

walletTest.describe('Send Flow - Address Type Compatibility', () => {
  walletTest.beforeEach(async ({ page }) => {
    await enableValidationBypass(page);
  });

  walletTest.beforeEach(async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');
  });

  walletTest('accepts P2PKH (Legacy) addresses', async ({ page }) => {
    const testAddress = TEST_ADDRESSES.mainnet.p2pkh;
    const recipientInput = compose.send.recipientInput(page);

    await recipientInput.fill(testAddress);
    await recipientInput.blur();

    // Positive verification: address is in the field
    await expect(recipientInput).toHaveValue(testAddress);

    // Fill amount to enable submit button
    await compose.send.quantityInput(page).fill('0.001');

    // Submit button should be enabled (address accepted)
    await expect(compose.common.submitButton(page)).toBeEnabled({ timeout: 5000 });
  });

  walletTest('accepts P2SH (Nested SegWit) addresses', async ({ page }) => {
    const testAddress = TEST_ADDRESSES.mainnet['p2sh-p2wpkh'];
    const recipientInput = compose.send.recipientInput(page);

    await recipientInput.fill(testAddress);
    await recipientInput.blur();

    // Positive verification: address is in the field
    await expect(recipientInput).toHaveValue(testAddress);

    // Fill amount to enable submit button
    await compose.send.quantityInput(page).fill('0.001');

    // Submit button should be enabled (address accepted)
    await expect(compose.common.submitButton(page)).toBeEnabled({ timeout: 5000 });
  });

  walletTest('accepts P2WPKH (Native SegWit) addresses', async ({ page }) => {
    const testAddress = TEST_ADDRESSES.mainnet.p2wpkh;
    const recipientInput = compose.send.recipientInput(page);

    await recipientInput.fill(testAddress);
    await recipientInput.blur();

    // Positive verification: address is in the field
    await expect(recipientInput).toHaveValue(testAddress);

    // Fill amount to enable submit button
    await compose.send.quantityInput(page).fill('0.001');

    // Submit button should be enabled (address accepted)
    await expect(compose.common.submitButton(page)).toBeEnabled({ timeout: 5000 });
  });

  walletTest('accepts P2TR (Taproot) addresses', async ({ page }) => {
    const testAddress = TEST_ADDRESSES.mainnet.p2tr;
    const recipientInput = compose.send.recipientInput(page);

    await recipientInput.fill(testAddress);
    await recipientInput.blur();

    // Positive verification: address is in the field
    await expect(recipientInput).toHaveValue(testAddress);

    // Fill amount to enable submit button
    await compose.send.quantityInput(page).fill('0.001');

    // Submit button should be enabled (address accepted)
    await expect(compose.common.submitButton(page)).toBeEnabled({ timeout: 5000 });
  });
});

walletTest.describe('Send Flow - Full Compose Flow', () => {
  walletTest.beforeEach(async ({ page }) => {
    // Enable validation bypass (skip balance checks) and dry run (skip broadcast)
    await enableValidationBypass(page);
  });

  walletTest('form → review: valid form shows review page', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    // Fill form
    const testAddress = TEST_ADDRESSES.mainnet.p2wpkh;
    await compose.send.recipientInput(page).fill(testAddress);
    await compose.send.quantityInput(page).fill('0.001');

    // Verify form is filled correctly
    await expect(compose.send.recipientInput(page)).toHaveValue(testAddress);
    await expect(compose.send.quantityInput(page)).toHaveValue('0.001');

    // Submit form
    const submitBtn = compose.common.submitButton(page);
    await expect(submitBtn).toBeEnabled({ timeout: 5000 });
    await submitBtn.click();

    // Wait for review page
    await waitForReview(page);

    // Verify review page shows transaction details
    const reviewContent = await page.content();
    expect(reviewContent).toMatch(/review|confirm|sign/i);
  });

  walletTest('form → review → back: form data preserved', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    const testAddress = TEST_ADDRESSES.mainnet.p2wpkh;
    const testAmount = '0.00123';

    // Fill form
    await compose.send.recipientInput(page).fill(testAddress);
    await compose.send.quantityInput(page).fill(testAmount);

    // Submit and wait for review
    await compose.common.submitButton(page).click();
    await waitForReview(page);

    // Go back
    await clickBack(page);

    // Verify form data preserved
    await expect(compose.send.recipientInput(page)).toHaveValue(testAddress);
    await expect(compose.send.quantityInput(page)).toHaveValue(testAmount);
  });

  walletTest('form → review → back → edit → submit: recompose works', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    // Initial submission
    await compose.send.recipientInput(page).fill(TEST_ADDRESSES.mainnet.p2wpkh);
    await compose.send.quantityInput(page).fill('0.001');
    await compose.common.submitButton(page).click();
    await waitForReview(page);

    // Go back and edit
    await clickBack(page);
    await compose.send.quantityInput(page).fill('0.002');

    // Verify new value is in field
    await expect(compose.send.quantityInput(page)).toHaveValue('0.002');

    // Resubmit
    await compose.common.submitButton(page).click();
    await waitForReview(page);

    // Should be on review page again
    const reviewContent = await page.content();
    expect(reviewContent).toMatch(/review|confirm|sign/i);
  });

  walletTest('review page shows correct transaction details', async ({ page }) => {
    await index.sendButton(page).click();
    await expect(page).toHaveURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');

    const testAddress = TEST_ADDRESSES.mainnet.p2wpkh;
    const testAmount = '0.00567';

    // Fill and submit
    await compose.send.recipientInput(page).fill(testAddress);
    await compose.send.quantityInput(page).fill(testAmount);
    await compose.common.submitButton(page).click();
    await waitForReview(page);

    // Review should show the destination address (at least partially)
    const pageContent = await page.content();
    const addressPrefix = testAddress.substring(0, 10);
    expect(pageContent).toContain(addressPrefix);
  });
});
