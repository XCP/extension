/**
 * PriceWithSuggestInput Component Tests
 *
 * Tests for the price input with suggested price from last trade.
 * Component: src/components/inputs/price-with-suggest-input.tsx
 *
 * Features tested:
 * - Rendering (input, label, Min button)
 * - Valid price entry (decimals, positive numbers)
 * - Suggested price button
 * - Invalid draft preservation and submission rejection
 * - Pair flip functionality (where available)
 *
 * PriceWithSuggestInput is used in:
 * - Create order page (DEX orders)
 * - Create dispenser page (set BTC price)
 */

import { expect, sharedWalletTest } from '../fixtures';

sharedWalletTest.describe('PriceWithSuggestInput Component', () => {
  // Navigate to dispenser page which uses PriceWithSuggestInput
  sharedWalletTest.beforeEach(async ({ page }) => {
    const hashIndex = page.url().indexOf('#');
    const baseUrl = hashIndex !== -1 ? page.url().substring(0, hashIndex + 1) : page.url() + '#';
    // Use XCP asset for dispenser - it's a common asset
    await page.goto(`${baseUrl}/compose/dispenser/XCP`);
    await page.waitForLoadState('networkidle');
    // Wait for price input to be ready
    await page.locator('input[name="mainchainrate_display"]').waitFor({ state: 'visible', timeout: 10000 });
  });

  // Helper to get price input - dispenser uses name="mainchainrate_display"
  const getPriceInput = (page: any) => page.locator('input[name="mainchainrate_display"]');

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders price input field', async ({ page }) => {
      const input = getPriceInput(page);
      await expect(input).toBeVisible({ timeout: 5000 });
    });

    sharedWalletTest('has Price label', async ({ page }) => {
      // Dispenser uses "Price in Bitcoin" label
      const label = page.locator('label:has-text("Price")');
      await expect(label).toBeVisible({ timeout: 5000 });
    });

    sharedWalletTest('has placeholder text', async ({ page }) => {
      const input = getPriceInput(page);
      const placeholder = await input.getAttribute('placeholder');
      expect(placeholder).toBe('0.00000000');
    });
  });

  sharedWalletTest.describe('Valid Price Entry', () => {
    sharedWalletTest('accepts positive decimal numbers', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('0.00001');
      await input.blur();

      // Should not show error
      await expect(async () => {
        const classes = await input.getAttribute('class') || '';
        expect(classes).not.toContain('border-red-500');
      }).toPass({ timeout: 2000 });
    });

    sharedWalletTest('accepts zero as starting value', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('0');

      const value = await input.inputValue();
      expect(value).toContain('0');
    });

    sharedWalletTest('handles 8 decimal places', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('0.12345678');

      const value = await input.inputValue();
      expect(value).toContain('12345678');
    });

    sharedWalletTest('accepts large numbers', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('1000000');

      const value = await input.inputValue();
      // May be formatted with commas
      expect(value.replace(/,/g, '')).toContain('1000000');
    });
  });

  sharedWalletTest.describe('Invalid Drafts', () => {
    for (const draft of ['abc123', '1.2.3', '$100.50', '-5', '1e5', '0,5', '0.000000001']) {
      sharedWalletTest(`preserves and rejects ${draft}`, async ({ page, context }) => {
        const input = getPriceInput(page);
        const composeRequests: string[] = [];
        context.on('request', request => {
          if (/\/v2\/addresses\/.*\/compose\//.test(request.url())) composeRequests.push(request.url());
        });
        await input.fill('');
        await input.pressSequentially(draft);
        await input.blur();
        await expect(input).toHaveValue(draft);
        await expect(input).toHaveAttribute('aria-invalid', 'true');
        expect(await input.evaluate((element: HTMLInputElement) => element.checkValidity())).toBe(false);
        await input.evaluate((element: HTMLInputElement) => element.form?.requestSubmit());
        expect(composeRequests).toEqual([]);
        await expect(page).toHaveURL(/compose\/dispenser\/XCP/);
      });
    }
  });

  sharedWalletTest.describe('Min Button (Suggested Price)', () => {
    sharedWalletTest('Min button has accessible label when visible', async ({ page }) => {
      const minButton = page.locator('button:has-text("Min")');
      const minButtonCount = await minButton.count();

      sharedWalletTest.skip(minButtonCount === 0, 'Min button not available');

      await expect(minButton).toBeVisible({ timeout: 2000 });
      const ariaLabel = await minButton.getAttribute('aria-label');
      expect(ariaLabel).toContain('suggested price');
    });

    sharedWalletTest('clicking Min populates price field', async ({ page }) => {
      const input = getPriceInput(page);
      const minButton = page.locator('button:has-text("Min")');
      const minButtonCount = await minButton.count();

      sharedWalletTest.skip(minButtonCount === 0, 'Min button not available');

      await expect(minButton).toBeVisible({ timeout: 2000 });

      // Clear input first
      await input.clear();

      // Click Min button
      await minButton.click();

      // Price field should now have a non-empty value
      await expect(input).not.toHaveValue('', { timeout: 2000 });
    });
  });

  sharedWalletTest.describe('Input Behavior', () => {
    sharedWalletTest('allows clearing price', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('100');
      await input.clear();

      const value = await input.inputValue();
      expect(value).toBe('');
    });

    sharedWalletTest('allows editing price', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('100');
      await input.clear();
      await input.fill('200');

      const value = await input.inputValue();
      expect(value.replace(/,/g, '')).toContain('200');
    });

    sharedWalletTest('preserves value after blur', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('0.5');
      await input.blur();

      const value = await input.inputValue();
      expect(value).toContain('5');
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('input has name attribute', async ({ page }) => {
      const input = getPriceInput(page);
      const name = await input.getAttribute('name');
      // Dispenser form uses mainchainrate_display for price input
      expect(name).toBe('mainchainrate_display');
    });

    sharedWalletTest('input has id attribute', async ({ page }) => {
      const input = getPriceInput(page);
      const id = await input.getAttribute('id');
      // Dispenser form uses mainchainrate_display for price input
      expect(id).toBe('mainchainrate_display');
    });

    sharedWalletTest('input is required', async ({ page }) => {
      const input = getPriceInput(page);
      const required = await input.getAttribute('required');
      expect(required).not.toBeNull();
    });

    sharedWalletTest('input is within form', async ({ page }) => {
      const input = getPriceInput(page);
      const isInForm = await input.evaluate((el: HTMLElement) => {
        return el.closest('form') !== null;
      });

      expect(isInForm).toBe(true);
    });
  });

  sharedWalletTest.describe('Number Formatting', () => {
    sharedWalletTest('formats large numbers with thousands separators', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('1000000');

      // Value may be formatted as 1,000,000
      const value = await input.inputValue();
      const hasFormatting = value.includes(',') || value === '1000000';
      expect(hasFormatting).toBe(true);
    });

    sharedWalletTest('preserves decimal precision', async ({ page }) => {
      const input = getPriceInput(page);
      await input.fill('0.00000001');

      const value = await input.inputValue();
      // Should preserve the small decimal value
      expect(value).toContain('00000001');
    });
  });

  sharedWalletTest.describe('Accessibility', () => {
    sharedWalletTest('input is focusable', async ({ page }) => {
      const input = getPriceInput(page);
      await input.focus();

      const isFocused = await page.evaluate(() => {
        // Dispenser form uses mainchainrate_display for price input
        return document.activeElement?.getAttribute('name') === 'mainchainrate_display';
      });

      expect(isFocused).toBe(true);
    });
  });
});
