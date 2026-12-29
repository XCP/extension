/**
 * Compose Issuance Page Tests (/compose/issuance)
 *
 * Tests for the main asset issuance form.
 */

import { expect, navigateTo, walletTest } from '@e2e/fixtures';
import { actions, compose } from '@e2e/selectors';
import {
  clickBack,
  enableValidationBypass,
  waitForReview,
} from '../../../compose-test-helpers';

walletTest.describe('Compose Issuance Page (/compose/issuance)', () => {
  walletTest.beforeEach(async ({ page }) => {
    await enableValidationBypass(page);
  });

  walletTest('can navigate to issuance from actions', async ({ page }) => {
    await navigateTo(page, 'actions');
    await expect(page).toHaveURL(/actions/);

    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    expect(page.url()).toContain('issuance');
  });

  walletTest('issuance form has asset name field', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const assetNameInput = compose.issuance.assetNameInput(page);
    await expect(assetNameInput).toBeVisible({ timeout: 5000 });
  });

  walletTest('issuance form has quantity field', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const quantityInput = compose.issuance.quantityInput(page);
    await expect(quantityInput).toBeVisible({ timeout: 5000 });
  });

  walletTest('issuance form has divisible toggle or form content', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    // Form should have divisible toggle - use the selector
    const divisibleToggle = compose.issuance.divisibleToggle(page);
    await expect(divisibleToggle).toBeVisible({ timeout: 5000 });
  });

  walletTest('issuance form validates asset name format', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const nameInput = compose.issuance.assetNameInput(page);
    // "AB" is too short (min 4 chars) to test validation
    await nameInput.fill('AB');
    await nameInput.blur();

    // Either error message visible or submit disabled
    const submitButton = compose.issuance.issueButton(page);

    // Submit button should be disabled with invalid name (min 4 chars)
    await expect(submitButton).toBeDisabled({ timeout: 5000 });
  });

  walletTest('issuance form accepts valid asset name', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const nameInput = compose.issuance.assetNameInput(page);
    await nameInput.fill('TESTASSET');

    const quantityInput = compose.issuance.quantityInput(page);
    await quantityInput.fill('1000000');

    await expect(nameInput).toHaveValue('TESTASSET');
    await expect(quantityInput).toHaveValue('1000000');
  });

  walletTest('can navigate back from issuance form', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const backButton = compose.common.headerBackButton(page);
    await backButton.click();

    // Should go back to actions or index
    await expect(page).toHaveURL(/actions|index/);
  });
});

walletTest.describe('Issuance Flow - Full Compose Flow', () => {
  // Generate unique valid asset name for each test run
  // Named assets must start with B-Z (A is reserved for numeric assets)
  const generateAssetName = () => {
    const firstChars = 'BCDEFGHIJKLMNOPQRSTUVWXYZ';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let result = firstChars.charAt(Math.floor(Math.random() * firstChars.length));
    for (let i = 1; i < 10; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  };

  walletTest.beforeEach(async ({ page }) => {
    await enableValidationBypass(page);
  });

  walletTest('form → review: valid issuance shows review page', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const assetName = generateAssetName();
    await compose.issuance.assetNameInput(page).fill(assetName);
    await compose.issuance.quantityInput(page).fill('1000000');

    const submitBtn = compose.issuance.issueButton(page);
    await expect(submitBtn).toBeEnabled({ timeout: 5000 });
    await submitBtn.click();

    await waitForReview(page);

    const reviewContent = await page.content();
    expect(reviewContent).toMatch(/review|confirm|sign/i);
  });

  walletTest('form → review → back: issuance data preserved', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const assetName = generateAssetName();
    const quantity = '5000000';
    const divisible = page.getByRole('checkbox', { name: 'Divisible', exact: true });
    const locked = page.getByRole('checkbox', { name: 'Locked', exact: true });

    await compose.issuance.assetNameInput(page).fill(assetName);
    await compose.issuance.quantityInput(page).fill(quantity);
    await expect(divisible).not.toBeChecked();
    await expect(locked).not.toBeChecked();

    await compose.issuance.issueButton(page).click();
    await waitForReview(page);

    await clickBack(page);

    await expect(compose.issuance.assetNameInput(page)).toHaveValue(assetName);
    await expect(compose.issuance.quantityInput(page)).toHaveValue(quantity);
    await expect(divisible).not.toBeChecked();
    await expect(locked).not.toBeChecked();

    const recomposed = page.waitForRequest(request => request.url().includes('/compose/issuance'));
    await compose.issuance.issueButton(page).click();
    const params = new URL((await recomposed).url()).searchParams;
    expect(params.get('quantity')).toBe(quantity);
    expect(params.get('divisible')).toBe('false');
    expect(params.get('lock')).toBe('false');
    await waitForReview(page);
  });

  walletTest('review page shows asset name', async ({ page }) => {
    await navigateTo(page, 'actions');
    await actions.issueAssetOption(page).click();
    await page.waitForURL('**/compose/issuance', { timeout: 10000 });

    const assetName = generateAssetName();
    await compose.issuance.assetNameInput(page).fill(assetName);
    await compose.issuance.quantityInput(page).fill('1000000');

    await compose.issuance.issueButton(page).click();
    await waitForReview(page);

    const pageContent = await page.content();
    expect(pageContent).toContain(assetName);
  });
});
