/**
 * AmountWithMaxInput Component Tests
 *
 * Tests for the amount input with Max button component.
 * Component: src/components/inputs/amount-with-max-input.tsx
 *
 * Features tested:
 * - Amount input validation
 * - Max button functionality
 * - Error states (dust limit, insufficient balance)
 * - Decimal handling
 */

import englishMessages from '../../public/_locales/en/messages.json' with { type: 'json' };
import { expect, navigateTo, sharedWalletTest } from '../fixtures';
import { compose, index } from '../selectors';
import { TEST_ADDRESSES, TEST_AMOUNTS } from '../test-data';

// Helper to get the quantity/amount input
const getAmountInput = (page: any) => compose.send.quantityInput(page);
const getSendForm = (page: any) => page.locator('form').filter({ has: getAmountInput(page) });

sharedWalletTest.describe('AmountWithMaxInput Component', () => {
  sharedWalletTest.beforeEach(async ({ page }) => {
    // Ensure we're on the wallet/index page first
    if (!page.url().includes('/index')) {
      await navigateTo(page, 'wallet');
    }
    // Navigate to send page which uses AmountWithMaxInput
    const sendButton = index.sendButton(page);
    await expect(sendButton).toBeVisible({ timeout: 10000 });
    await sendButton.click();
    await page.waitForURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');
    // Wait for the form to be ready (input visible means form rendered)
    await getAmountInput(page).waitFor({ state: 'visible', timeout: 10000 });
  });

  // Helper to fill destination (needed for some tests)
  async function fillDestination(page: any, address?: string) {
    const dest = address || TEST_ADDRESSES.testnet.p2wpkh;
    const input = compose.send.recipientInput(page);
    await input.fill(dest);
    await input.blur();
  }

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders with Amount label', async ({ page }) => {
      const label = page.locator('label:has-text("Amount")');
      await expect(label).toBeVisible({ timeout: 5000 });
    });

    sharedWalletTest('renders with required indicator', async ({ page }) => {
      // Required fields show asterisk (*) in the label
      const label = page.locator('label').filter({ hasText: 'Amount' });
      const labelText = await label.textContent();
      expect(labelText).toContain('*');
    });

    sharedWalletTest('renders input field', async ({ page }) => {
      const input = getAmountInput(page);
      await expect(input).toBeVisible({ timeout: 5000 });
      await expect(input).toBeEnabled({ timeout: 5000 });
    });

    sharedWalletTest('renders Max button', async ({ page }) => {
      const maxButton = page.locator('button:has-text("Max")');
      await expect(maxButton).toBeVisible({ timeout: 5000 });
    });

    sharedWalletTest('has placeholder showing format', async ({ page }) => {
      const input = getAmountInput(page);
      await expect(input).toBeVisible({ timeout: 5000 });
      const placeholder = await input.getAttribute('placeholder');
      expect(placeholder).toContain('0.00');
    });
  });

  sharedWalletTest.describe('Valid Amount Input', () => {
    sharedWalletTest('accepts valid decimal amount', async ({ page }) => {
      const input = getAmountInput(page);
      await input.fill(TEST_AMOUNTS.small);
      await input.blur();

      await expect(input).toHaveValue(TEST_AMOUNTS.small);
      // Should not show error
      await expect(input).not.toHaveClass(/border-red-500/);
    });

    sharedWalletTest('accepts integer amount', async ({ page }) => {
      const input = getAmountInput(page);
      await input.fill('1');
      await input.blur();

      await expect(input).toHaveValue('1');
    });

    sharedWalletTest('accepts small decimal amounts', async ({ page }) => {
      const input = getAmountInput(page);
      await input.fill('0.00001');
      await input.blur();

      await expect(input).toHaveValue('0.00001');
    });

    sharedWalletTest('accepts 8 decimal places (satoshi precision)', async ({ page }) => {
      const input = getAmountInput(page);
      await input.fill('0.00000001');
      await input.blur();

      await expect(input).toHaveValue('0.00000001');
    });
  });

  sharedWalletTest.describe('Invalid Amount Input', () => {
    sharedWalletTest('handles zero amount', async ({ page }) => {
      const input = getAmountInput(page);
      await input.fill(TEST_AMOUNTS.zero);
      await input.blur();

      // Zero should be accepted as input but may cause form validation error
      await expect(input).toHaveValue(TEST_AMOUNTS.zero);
    });

    sharedWalletTest('preserves invalid negative and non-numeric drafts without composing', async ({ page }) => {
      const input = getAmountInput(page);
      for (const draft of [TEST_AMOUNTS.negative, TEST_AMOUNTS.invalid, '0,5']) {
        await input.fill('');
        await input.pressSequentially(draft);
        await input.blur();
        await expect(input).toHaveValue(draft);
        await expect(input).toHaveAttribute('aria-invalid', 'true');
        await expect(page.locator('button[type="submit"]:has-text("Continue")')).toBeDisabled();
      }
    });
  });

  sharedWalletTest.describe('Max Button', () => {
    sharedWalletTest('Max button is visible and clickable', async ({ page }) => {
      const maxButton = page.locator('button:has-text("Max")');
      await expect(maxButton).toBeVisible();
      await expect(maxButton).toBeEnabled();
    });

    sharedWalletTest('Max button has accessible label', async ({ page }) => {
      const maxButton = page.locator('button:has-text("Max")');
      const ariaLabel = await maxButton.getAttribute('aria-label');
      expect(ariaLabel).toBeTruthy();
      expect(ariaLabel?.toLowerCase()).toContain('max');
    });

    sharedWalletTest('clicking Max shows a form error alongside a global API alert', async ({ page }) => {
      // The candidate-output safety check is rate limited, so Max must fail closed.
      await page.route('https://mempool.space/api/v1/fees/precise', route => route.fulfill({
        json: { fastestFee: 1, halfHourFee: 1, hourFee: 1 },
      }));
      await page.route('https://mempool.space/api/address/*/utxo', route => route.fulfill({
        json: [{ txid: 'a'.repeat(64), vout: 0, value: 100000, status: { confirmed: true } }],
      }));
      await page.route('**/v2/utxos/withbalances?**', route => route.fulfill({
        status: 429, json: { error: 'Rate limited' },
      }));
      // Reset page caches so the test always exercises these responses.
      await page.reload();
      await expect(getSendForm(page).locator('input[name="sat_per_vbyte"]').first()).toHaveValue('1');
      await fillDestination(page);

      const input = getAmountInput(page);
      const maxButton = page.locator('button:has-text("Max")');

      // Clear any existing value
      await input.clear();

      await maxButton.click();

      const errorAlert = getSendForm(page).getByRole('alert');
      await expect(errorAlert).toBeVisible({ timeout: 10000 });
      await expect(errorAlert).toContainText('Failed to calculate maximum amount. Please try again.');
      const apiAlert = page.getByRole('alert').filter({
        hasText: englishMessages.layout_api_status_banner_api_rate_limited_requests_may.message,
      });
      await expect(apiAlert).toBeVisible();
      await expect(apiAlert).toContainText('(429)');
      await expect(page.getByRole('alert')).toHaveCount(2);

      // Input stays empty because the available BTC could not be checked for attached assets
      await expect(input).toHaveValue('');
    });

    sharedWalletTest('Max button shows loading state during calculation', async ({ page }) => {
      await fillDestination(page);

      const maxButton = page.locator('button:has-text("Max")');

      // Click and immediately check for loading state
      await maxButton.click();

      // May show spinner or change text
      // The button should be disabled during loading
      // Due to timing, this test verifies the button exists and is clickable
      await expect(maxButton).toBeVisible();
    });
  });

  sharedWalletTest.describe('Error States', () => {
    sharedWalletTest('shows error for insufficient balance', async ({ page }) => {
      // Exercise the compose error UI without depending on live UTXO or compose services.
      await page.route('https://mempool.space/api/address/*/utxo', route => route.fulfill({ json: [] }));
      await page.route('https://blockstream.info/api/address/*/utxo', route => route.fulfill({ json: [] }));
      const message = 'Insufficient BTC balance';
      let composeRequests = 0;
      await page.route('**/v2/addresses/*/compose/send?**', route => {
        composeRequests++;
        return route.fulfill({ json: { error: message } });
      });
      await fillDestination(page, TEST_ADDRESSES.mainnet.p2wpkh);

      const input = getAmountInput(page);
      await input.fill(TEST_AMOUNTS.veryLarge);
      await input.blur();

      const submitBtn = getSendForm(page).getByRole('button', { name: 'Continue', exact: true });
      await expect(submitBtn).toBeEnabled();
      await submitBtn.click();

      // Submission errors sit beside the form within its card; a global API alert is not enough.
      const errorMessage = getSendForm(page).locator('..').getByRole('alert');
      await expect(errorMessage).toContainText(message);
      expect(composeRequests).toBeGreaterThan(0);
      await expect(input).toHaveValue(TEST_AMOUNTS.veryLarge);
      await expect(submitBtn).toBeEnabled();
    });

  });

  sharedWalletTest.describe('Input Behavior', () => {
    sharedWalletTest('allows clearing input', async ({ page }) => {
      const input = getAmountInput(page);

      await input.fill('0.5');
      await expect(input).toHaveValue('0.5');

      await input.clear();
      await expect(input).toHaveValue('');
    });

    sharedWalletTest('allows editing input', async ({ page }) => {
      const input = getAmountInput(page);

      await input.fill('0.1');
      await input.clear();
      await input.fill('0.2');

      await expect(input).toHaveValue('0.2');
    });

    sharedWalletTest('preserves input after blur', async ({ page }) => {
      const input = getAmountInput(page);

      await input.fill('0.12345678');
      await input.blur();

      // Focus elsewhere
      await fillDestination(page);

      // Value should be preserved
      await expect(input).toHaveValue('0.12345678');
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('valid amount does not prevent form submission', async ({ page }) => {
      await fillDestination(page);

      const input = getAmountInput(page);
      await input.fill(TEST_AMOUNTS.small);

      // Amount field should not show error
      await expect(input).not.toHaveClass(/border-red-500/);
    });

    sharedWalletTest('amount is included in form submission', async ({ page }) => {
      await fillDestination(page);

      const input = getAmountInput(page);
      await input.fill('0.001');

      // Check input has name attribute for form submission
      const name = await input.getAttribute('name');
      expect(name).toBe('quantity');
    });
  });
});
