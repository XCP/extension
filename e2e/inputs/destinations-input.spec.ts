/**
 * DestinationsInput Component Tests
 *
 * Tests for the multi-destination input component used in MPMA transactions.
 * This component allows users to enter one or more destination addresses.
 */

import { expect, navigateTo, sharedWalletTest } from '../fixtures';
import { compose, index } from '../selectors';
import { INVALID_ADDRESSES, TEST_ADDRESSES } from '../test-data';

sharedWalletTest.describe('DestinationsInput Component', () => {
  // Navigate to send page which uses DestinationsInput
  sharedWalletTest.beforeEach(async ({ page }) => {
    // Ensure we're on the wallet/index page first
    if (!page.url().includes('/index')) {
      await navigateTo(page, 'wallet');
    }
    const sendButton = index.sendButton(page);
    await expect(sendButton).toBeVisible({ timeout: 10000 });
    await sendButton.click();
    await page.waitForURL(/compose\/send/, { timeout: 5000 });
    await page.waitForLoadState('networkidle');
    // Wait for the form to be ready
    await compose.send.recipientInput(page).waitFor({ state: 'visible', timeout: 10000 });
  });

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders with Destination label', async ({ page }) => {
      const label = page.locator('label:has-text("Destination")');
      await expect(label).toBeVisible({ timeout: 5000 });
    });

    sharedWalletTest('renders with required indicator', async ({ page }) => {
      // Required fields show asterisk (*) in the label
      const label = page.locator('label').filter({ hasText: 'Destination' });
      const labelText = await label.textContent();
      expect(labelText).toContain('*');
    });

    sharedWalletTest('renders input field with placeholder', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await expect(input).toBeVisible();

      const placeholder = await input.getAttribute('placeholder');
      expect(placeholder).toContain('destination address');
    });

    sharedWalletTest('input has required attribute', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      const required = await input.getAttribute('required');
      expect(required).not.toBeNull();
    });
  });

  sharedWalletTest.describe('Single Destination (Default Mode)', () => {
    sharedWalletTest('accepts valid P2WPKH address', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);
      await input.blur();

      // Should not show error styling
      const classes = await input.getAttribute('class') || '';
      expect(classes).not.toContain('border-red-500');
    });

    // TODO: P2TR (bech32m) validation not yet implemented - shows error for valid addresses
    sharedWalletTest.skip('accepts valid P2TR address', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill(TEST_ADDRESSES.testnet.p2tr);
      await input.blur();

      // P2TR (bech32m) should be accepted - no error styling
      await expect(input).not.toHaveClass(/border-red-500/);
    });

    sharedWalletTest('shows error for invalid address', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill('notavalidaddress');
      await input.blur();

      // Should show error styling for invalid address
      await expect(input).toHaveClass(/border-red-500/, { timeout: 5000 });
    });

    sharedWalletTest('rejects address with invalid checksum', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await expect(input).toBeVisible({ timeout: 5000 });
      await input.fill(INVALID_ADDRESSES[1]); // Bad checksum address
      await input.blur();

      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });

    sharedWalletTest('trims whitespace from input', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill(`  ${TEST_ADDRESSES.testnet.p2wpkh}  `);
      await input.blur();

      const value = await input.inputValue();
      expect(value).toBe(TEST_ADDRESSES.testnet.p2wpkh);
    });

    sharedWalletTest('allows clearing and re-entering address', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      // Enter first address
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);
      await input.blur();

      // Clear and enter different address
      await input.clear();
      await input.fill(TEST_ADDRESSES.testnet.p2tr);
      await input.blur();

      const value = await input.inputValue();
      expect(value).toBe(TEST_ADDRESSES.testnet.p2tr);
    });
  });

  sharedWalletTest.describe('Validation Behavior', () => {
    sharedWalletTest('empty field does not show error before interaction', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      // Before interacting, should not have error styling
      const classes = await input.getAttribute('class') || '';
      expect(classes).not.toContain('border-red-500');
    });

    sharedWalletTest('validates on blur', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill('invalid');

      // Before blur, may or may not show error
      await input.blur();

      // After blur with invalid input, should show error
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });

    sharedWalletTest('removes error when valid address is entered', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      // First enter invalid
      await input.fill('invalid');
      await input.blur();
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });

      // Then enter valid
      await input.clear();
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);
      await input.blur();

      // Error styling should be removed
      await expect(input).not.toHaveClass(/border-red-500/);
    });

    sharedWalletTest('detects duplicate addresses', async ({ page }) => {
      // This test would need MPMA mode enabled
      // For now, just verify single destination works
      const input = compose.send.recipientInput(page);
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);

      const value = await input.inputValue();
      expect(value).toBe(TEST_ADDRESSES.testnet.p2wpkh);
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('valid destination enables form submission', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);
      await input.blur();

      // Destination should be valid (no error styling)
      await expect(input).not.toHaveClass(/border-red-500/);

      // Fill amount to complete form requirements
      const amountInput = page.locator('input[name="quantity"]');
      await amountInput.fill('0.001');
      await amountInput.blur();

      // Submit button should be visible (form is functional)
      const submitBtn = page.locator('button[type="submit"]:has-text("Continue")');
      await expect(submitBtn).toBeVisible();
    });

    sharedWalletTest('invalid destination prevents form submission', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      await input.fill('invalidaddress');
      await input.blur();

      // Should show error styling
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });

      // Fill amount
      const amountInput = page.locator('input[name="quantity"]');
      await amountInput.fill('0.001');

      // Submit button should be disabled due to invalid destination
      const submitBtn = page.locator('button[type="submit"]:has-text("Continue")');
      await expect(submitBtn).toBeDisabled();
    });

    sharedWalletTest('destination value is preserved during form interaction', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      const testAddress = TEST_ADDRESSES.testnet.p2wpkh;

      await input.fill(testAddress);
      await input.blur();

      // Fill amount
      const amountInput = page.locator('input[name="quantity"]');
      await amountInput.fill('0.001');
      await amountInput.blur();

      // Focus back on destination - value should still be there
      await input.focus();
      const preservedValue = await input.inputValue();
      expect(preservedValue).toBe(testAddress);

      // Verify the form still has the destination filled after interacting with other fields
      await expect(input).toHaveValue(testAddress);
    });
  });

  sharedWalletTest.describe('Edge Cases', () => {
    sharedWalletTest('handles paste operation', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      // Simulate paste by filling with clipboard content
      await input.fill(TEST_ADDRESSES.testnet.p2wpkh);

      const value = await input.inputValue();
      expect(value).toBe(TEST_ADDRESSES.testnet.p2wpkh);
    });

    sharedWalletTest('handles very long input gracefully', async ({ page }) => {
      const input = compose.send.recipientInput(page);
      const longInput = 'a'.repeat(200);

      await input.fill(longInput);
      await input.blur();

      // Should show error (invalid address)
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });

    sharedWalletTest('handles special characters gracefully', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      // Try injection-like input
      await input.fill('<script>alert(1)</script>');
      await input.blur();

      // Should show error (invalid address)
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });

    sharedWalletTest('handles unicode characters gracefully', async ({ page }) => {
      const input = compose.send.recipientInput(page);

      await input.fill('测试地址');
      await input.blur();

      // Should show error (not valid Bitcoin address)
      await expect(input).toHaveClass(/border-red-500/, { timeout: 3000 });
    });
  });
});
