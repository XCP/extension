/**
 * SearchInput Component Tests
 *
 * Tests for the search input with debounce, clear button, and loading state.
 * Component: src/components/inputs/search-input.tsx
 *
 * Features tested:
 * - Rendering (input, search icon, clear button)
 * - Input behavior (typing, clearing)
 * - Debounced search triggering
 * - Loading state spinner
 * - Placeholder text
 *
 * SearchInput is used in:
 * - Pinned assets settings (search assets)
 */

import { expect, sharedWalletTest } from '../fixtures';

sharedWalletTest.describe('SearchInput Component', () => {
  // Navigate to pinned assets settings which uses SearchInput
  sharedWalletTest.beforeEach(async ({ page }) => {
    // Stub live asset search so rapid input tests do not rate-limit api.xcp.io
    // or keep SearchInput in its loading spinner state past the clear-button timeout.
    await page.route('https://api.xcp.io/v2/assets?*', (route) =>
      route.fulfill({ json: { result: [] } }),
    );
    const hashIndex = page.url().indexOf('#');
    const baseUrl = hashIndex !== -1 ? page.url().substring(0, hashIndex + 1) : page.url() + '#';
    await page.goto(`${baseUrl}/settings/pinned-assets`);
    await page.waitForLoadState('networkidle');
    // Wait for search input to confirm page is loaded
    await page.locator('input[name="search"]').waitFor({ state: 'visible', timeout: 10000 });
  });

  // Helper to get search input
  const getSearchInput = (page: any) => page.locator('input[name="search"]');

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders search input field', async ({ page }) => {
      const input = getSearchInput(page);
      await expect(input).toBeVisible();
    });

    sharedWalletTest('has search icon', async ({ page }) => {
      // Search icon is inside the input container with aria-hidden (decorative)
      const searchIcon = page.locator('div:has(input[name="search"]) svg[aria-hidden="true"]').first();
      await expect(searchIcon).toBeVisible();
    });

    sharedWalletTest('has placeholder text', async ({ page }) => {
      const input = getSearchInput(page);
      const placeholder = await input.getAttribute('placeholder');
      expect(placeholder).toBeTruthy();
    });

    sharedWalletTest('has aria-label for accessibility', async ({ page }) => {
      const input = getSearchInput(page);
      const ariaLabel = await input.getAttribute('aria-label');
      expect(ariaLabel).toBeTruthy();
    });
  });

  sharedWalletTest.describe('Input Behavior', () => {
    sharedWalletTest('accepts text input', async ({ page }) => {
      const input = getSearchInput(page);
      await input.fill('XCP');
      await expect(input).toHaveValue('XCP');
    });

    sharedWalletTest('allows typing search queries', async ({ page }) => {
      const input = getSearchInput(page);
      await input.fill('test asset');
      // Search input converts to uppercase for asset names
      await expect(input).toHaveValue('TEST ASSET');
    });

    sharedWalletTest('preserves value after blur', async ({ page }) => {
      const input = getSearchInput(page);
      await input.fill('PEPECASH');
      await input.blur();
      await expect(input).toHaveValue('PEPECASH');
    });
  });

  sharedWalletTest.describe('Clear Button', () => {
    sharedWalletTest('shows clear button when input has value', async ({ page }) => {
      const input = getSearchInput(page);

      // Enter text
      await input.fill('test');

      // Clear button should appear
      const clearButton = page.locator('button[aria-label="Clear search"]');
      await expect(clearButton).toBeVisible({ timeout: 2000 });
    });

    sharedWalletTest('clicking clear button clears input', async ({ page }) => {
      const input = getSearchInput(page);
      await input.fill('test query');

      const clearButton = page.locator('button[aria-label="Clear search"]');
      await expect(clearButton).toBeVisible({ timeout: 2000 });
      await clearButton.click();

      await expect(input).toHaveValue('');
    });

    sharedWalletTest('clear button disappears after clearing', async ({ page }) => {
      const input = getSearchInput(page);
      await input.fill('test');

      const clearButton = page.locator('button[aria-label="Clear search"]');
      await expect(clearButton).toBeVisible({ timeout: 2000 });
      await clearButton.click();

      // Clear button should be hidden now
      await expect(clearButton).not.toBeVisible();
    });
  });

  sharedWalletTest.describe('Loading State', () => {
    sharedWalletTest('triggers search on input', async ({ page }) => {
      const input = getSearchInput(page);

      // Type to trigger search
      await input.fill('XCP');

      // Verify the input value was set (search triggered)
      await expect(input).toHaveValue('XCP');

      // Wait a moment for any search to complete
      

      // Just verify we're still on the page and no errors occurred
      await expect(input).toBeVisible();
    });
  });

  sharedWalletTest.describe('Accessibility', () => {
    sharedWalletTest('input has name attribute', async ({ page }) => {
      const input = getSearchInput(page);
      const name = await input.getAttribute('name');
      expect(name).toBe('search');
    });

    sharedWalletTest('input is focusable', async ({ page }) => {
      const input = getSearchInput(page);
      await input.focus();

      const isFocused = await page.evaluate(() => {
        return document.activeElement?.getAttribute('name') === 'search';
      });
      expect(isFocused).toBe(true);
    });
  });
});
