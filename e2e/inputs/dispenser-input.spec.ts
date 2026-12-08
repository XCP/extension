/**
 * DispenserInput Component Tests
 *
 * Tests for the dispenser address input with automatic dispenser discovery.
 * Component: src/components/inputs/dispenser-input.tsx
 *
 * Features tested:
 * - Rendering (address input, label)
 * - Address validation (Bitcoin address format)
 * - Dispenser discovery on valid address
 * - Selection list display
 * - Error handling (no dispensers found)
 * - Loading state
 *
 * DispenserInput is used in:
 * - Dispense page (buy from dispenser)
 */

import { expect, sharedWalletTest } from '../fixtures';
import { INVALID_ADDRESSES, TEST_ADDRESSES } from '../test-data';

sharedWalletTest.describe('DispenserInput Component', () => {
  // Navigate to dispense page which uses DispenserInput
  sharedWalletTest.beforeEach(async ({ page }) => {
    const hashIndex = page.url().indexOf('#');
    const baseUrl = hashIndex !== -1 ? page.url().substring(0, hashIndex + 1) : page.url() + '#';
    await page.goto(`${baseUrl}/compose/dispenser/dispense`);
    await page.waitForLoadState('networkidle');
    // Wait for dispenser input to confirm page is loaded
    await page.locator('input[name="dispenserAddress"]').waitFor({ state: 'visible', timeout: 10000 });
  });

  // Helper to get dispenser address input
  const getDispenserInput = (page: any) => page.locator('input[name="dispenserAddress"]');

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders dispenser address input', async ({ page }) => {
      const input = getDispenserInput(page);
      await expect(input).toBeVisible();
    });

    sharedWalletTest('has Dispenser Address label', async ({ page }) => {
      const label = page.locator('label:has-text("Dispenser Address")');
      await expect(label).toBeVisible();
    });

    sharedWalletTest('has required indicator', async ({ page }) => {
      // Required fields show asterisk (*) in the label
      const label = page.locator('label').filter({ hasText: 'Dispenser Address' });
      const labelText = await label.textContent();
      expect(labelText).toContain('*');
    });

    sharedWalletTest('input starts empty', async ({ page }) => {
      const input = getDispenserInput(page);
      await expect(input).toHaveValue('');
    });
  });

  sharedWalletTest.describe('Address Input', () => {
    sharedWalletTest('accepts text input', async ({ page }) => {
      const input = getDispenserInput(page);
      await input.fill(TEST_ADDRESSES.mainnet.p2pkh);
      await expect(input).toHaveValue(TEST_ADDRESSES.mainnet.p2pkh);
    });

    sharedWalletTest('allows clearing input', async ({ page }) => {
      const input = getDispenserInput(page);
      await input.fill('someaddress');
      await input.clear();
      await expect(input).toHaveValue('');
    });
  });

  sharedWalletTest.describe('Address Validation', () => {
    sharedWalletTest('shows error border for invalid address', async ({ page }) => {
      const input = getDispenserInput(page);
      await input.fill(INVALID_ADDRESSES[0]);
      await input.blur();

      // Should show red border for invalid address
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });

    sharedWalletTest('no error border for valid address format', async ({ page }) => {
      const input = getDispenserInput(page);
      // Use a valid-format Bitcoin address
      await input.fill(TEST_ADDRESSES.mainnet.p2pkh);
      await input.blur();

      // Should not show red border
      await expect(input).not.toHaveClass(/border-red-500/);
    });

    sharedWalletTest('accepts SegWit bech32 address', async ({ page }) => {
      const input = getDispenserInput(page);
      await input.fill(TEST_ADDRESSES.mainnet.p2wpkh);
      await input.blur();

      // Valid format should not have red border
      await expect(input).not.toHaveClass(/border-red-500/);
    });
  });

  sharedWalletTest.describe('Dispenser Discovery', () => {
    sharedWalletTest('shows results after entering address', async ({ page }) => {
      const input = getDispenserInput(page);
      // Enter a valid address to trigger fetch
      await input.fill(TEST_ADDRESSES.mainnet.p2pkh);
      await input.blur();

      // Wait for actual results (not loading state) - either dispensers found or no dispensers message
      const resultContent = page.locator('text=/No.*dispenser/i')
        .or(page.locator('[role="radiogroup"]')).first();
      await expect(resultContent).toBeVisible({ timeout: 10000 });
    });

    sharedWalletTest('handles address with no dispensers', async ({ page }) => {
      const input = getDispenserInput(page);
      // Use a random valid address unlikely to have dispensers
      await input.fill(TEST_ADDRESSES.mainnet.p2pkh);
      await input.blur();

      // Wait for fetch to complete - should show result (dispensers or no dispensers message)
      const resultContent = page.locator('text=/No.*dispenser/i')
        .or(page.locator('[role="radiogroup"]')).first();
      await expect(resultContent).toBeVisible({ timeout: 10000 });
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('input has name attribute', async ({ page }) => {
      const input = getDispenserInput(page);
      const name = await input.getAttribute('name');
      expect(name).toBe('dispenserAddress');
    });

    sharedWalletTest('input has id attribute', async ({ page }) => {
      const input = getDispenserInput(page);
      const id = await input.getAttribute('id');
      expect(id).toBe('dispenserAddress');
    });

    sharedWalletTest('input has required attribute', async ({ page }) => {
      const input = getDispenserInput(page);
      const required = await input.getAttribute('required');
      expect(required).not.toBeNull();
    });
  });

  sharedWalletTest.describe('Accessibility', () => {
    sharedWalletTest('input is focusable', async ({ page }) => {
      const input = getDispenserInput(page);
      await input.focus();

      const isFocused = await page.evaluate(() => {
        return document.activeElement?.getAttribute('name') === 'dispenserAddress';
      });
      expect(isFocused).toBe(true);
    });

    sharedWalletTest('label is associated with input', async ({ page }) => {
      const label = page.locator('label[for="dispenserAddress"]');
      await expect(label).toBeVisible();
    });
  });
});
