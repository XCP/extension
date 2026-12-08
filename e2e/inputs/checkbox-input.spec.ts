/**
 * CheckboxInput Component Tests
 *
 * Tests for the checkbox input component.
 * Component: src/components/inputs/checkbox-input.tsx
 *
 * Features tested:
 * - Rendering (checkbox, label)
 * - Check/uncheck behavior
 * - Form integration
 * - Accessibility
 *
 * CheckboxInput is used in:
 * - Create wallet (confirm backup)
 * - Import wallet (understand warning)
 * - Issue asset (divisible, locked options)
 */

import { expect, sharedWalletTest } from '../fixtures';

sharedWalletTest.describe('CheckboxInput Component', () => {
  // Navigate to issuance page which uses CheckboxInput for divisible/locked options
  sharedWalletTest.beforeEach(async ({ page }) => {
    const hashIndex = page.url().indexOf('#');
    const baseUrl = hashIndex !== -1 ? page.url().substring(0, hashIndex + 1) : page.url() + '#';
    await page.goto(`${baseUrl}/compose/issuance/issue`);
    await page.waitForLoadState('networkidle');
    // Wait for checkbox to confirm page is loaded
    await page.locator('[role="checkbox"], input[type="checkbox"]').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders checkbox element', async ({ page }) => {
      // Look for checkboxes (HeadlessUI Checkbox role or standard checkbox)
      const checkboxes = page.locator('[role="checkbox"], input[type="checkbox"], button[data-headlessui-state]');
      const count = await checkboxes.count();

      // Should have at least one checkbox (divisible, locked, etc.)
      expect(count).toBeGreaterThan(0);
    });

    sharedWalletTest('checkbox has associated label', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"], input[type="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      // Check if there's a label in the same container
      const parentField = checkbox.locator('..').locator('..');
      const label = parentField.locator('label');
      await expect(label).toBeVisible();
    });

    sharedWalletTest('checkbox has aria-checked attribute', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      const isChecked = await checkbox.getAttribute('aria-checked');
      // Should have true or false value
      expect(['true', 'false']).toContain(isChecked);
    });
  });

  sharedWalletTest.describe('Check/Uncheck Behavior', () => {
    sharedWalletTest('clicking checkbox toggles checked state', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      // Get initial state
      const initialState = await checkbox.getAttribute('aria-checked');

      // Use keyboard interaction - more reliable than click which can fail due to layout shifts
      await checkbox.scrollIntoViewIfNeeded();
      await checkbox.focus();
      await page.keyboard.press('Space');

      // Wait for state to change
      await expect(async () => {
        const newState = await checkbox.getAttribute('aria-checked');
        expect(newState).not.toBe(initialState);
      }).toPass({ timeout: 2000 });
    });

    sharedWalletTest('clicking checkbox twice returns to original state', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      // Get initial state
      const initialState = await checkbox.getAttribute('aria-checked');
      const expectedMidState = initialState === 'true' ? 'false' : 'true';

      // Use JavaScript click for reliable toggling
      await checkbox.evaluate((el: HTMLElement) => el.click());
      await expect(checkbox).toHaveAttribute('aria-checked', expectedMidState, { timeout: 2000 });

      // Click again
      await checkbox.evaluate((el: HTMLElement) => el.click());

      // Should be back to initial state
      await expect(checkbox).toHaveAttribute('aria-checked', initialState!, { timeout: 2000 });
    });

    sharedWalletTest('clicking label toggles checkbox', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      const initialState = await checkbox.getAttribute('aria-checked');

      // Find the label
      const checkboxId = await checkbox.getAttribute('id');
      expect(checkboxId).toBeTruthy();

      const label = page.locator(`label[for="${checkboxId}"]`);
      await expect(label).toBeVisible();

      // Use JavaScript click - more reliable for labels that may have event handling issues
      await label.evaluate((el: HTMLElement) => el.click());

      await expect(async () => {
        const newState = await checkbox.getAttribute('aria-checked');
        expect(newState).not.toBe(initialState);
      }).toPass({ timeout: 2000 });
    });
  });

  sharedWalletTest.describe('Visual Feedback', () => {
    sharedWalletTest('checkbox shows checkmark when checked', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      // Ensure checkbox is checked - use keyboard for reliability
      const isChecked = await checkbox.getAttribute('aria-checked');
      if (isChecked !== 'true') {
        await checkbox.scrollIntoViewIfNeeded();
        await checkbox.focus();
        await page.keyboard.press('Space');
      }

      // Wait for checked state
      await expect(checkbox).toHaveAttribute('aria-checked', 'true', { timeout: 2000 });

      // Look for checkmark svg
      const svg = checkbox.locator('svg');
      const hasSvg = await svg.isVisible();

      // Should have visible checkmark when checked
      expect(hasSvg).toBe(true);
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('checkbox is in form context', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      // Check if checkbox is in a form
      const isInForm = await checkbox.evaluate((el: HTMLElement) => {
        if (el.closest('form')) return true;
        const parent = el.parentElement;
        if (parent) {
          const hiddenInput = parent.querySelector('input[name]');
          if (hiddenInput && hiddenInput.closest('form')) return true;
        }
        return false;
      });

      // Form integration should exist - this is a requirement for the component
      expect(isInForm).toBe(true);
    });
  });

  sharedWalletTest.describe('Accessibility', () => {
    sharedWalletTest('checkbox has role="checkbox"', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      const role = await checkbox.getAttribute('role');
      expect(role).toBe('checkbox');
    });

    sharedWalletTest('checkbox is keyboard accessible', async ({ page }) => {
      const checkbox = page.locator('[role="checkbox"]').first();
      await expect(checkbox).toBeVisible();

      const initialState = await checkbox.getAttribute('aria-checked');

      // Focus and press Space to toggle
      await checkbox.focus();
      await page.keyboard.press('Space');

      await expect(async () => {
        const newState = await checkbox.getAttribute('aria-checked');
        expect(newState).not.toBe(initialState);
      }).toPass({ timeout: 2000 });
    });
  });

  sharedWalletTest.describe('Disabled State', () => {
    // Note: This test looks for disabled checkboxes which may not exist on the issuance page
    // It's marked as conditional since the page may not have disabled checkboxes
    sharedWalletTest('disabled checkbox cannot be clicked', async ({ page }) => {
      // Look for any disabled checkbox
      const disabledCheckbox = page.locator('[role="checkbox"][disabled], [role="checkbox"][aria-disabled="true"]');

      // Skip test if no disabled checkbox exists on this page
      const count = await disabledCheckbox.count();
      sharedWalletTest.skip(count === 0, 'No disabled checkboxes on this page');

      const initialState = await disabledCheckbox.first().getAttribute('aria-checked');

      // Try to click (force to bypass disabled)
      await disabledCheckbox.first().click({ force: true });

      // State should not change
      const finalState = await disabledCheckbox.first().getAttribute('aria-checked');
      expect(finalState).toBe(initialState);
    });
  });
});
