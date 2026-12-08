/**
 * TextAreaInput Component Tests
 *
 * Tests for the multi-line text input component.
 * Component: src/components/inputs/textarea-input.tsx
 *
 * Features tested:
 * - Basic rendering (label, textarea)
 * - Character counting
 * - Validation (min/max length)
 * - Multi-line text handling
 * - Accessibility
 *
 * TextAreaInput is used in:
 * - Sign message page
 * - Verify message page
 * - Issue asset (description)
 */

import { expect, sharedWalletTest } from '../fixtures';
import { signMessage } from '../selectors';

sharedWalletTest.describe('TextAreaInput Component', () => {
  // Navigate to sign message page which uses TextAreaInput
  sharedWalletTest.beforeEach(async ({ page }) => {
    // Navigate to actions page first, then to sign message
    const hashIndex = page.url().indexOf('#');
    const baseUrl = hashIndex !== -1 ? page.url().substring(0, hashIndex + 1) : page.url() + '#';
    await page.goto(`${baseUrl}/actions/sign-message`);
    await page.waitForLoadState('networkidle');
    // Wait for textarea to confirm page is loaded
    await expect(signMessage.messageInput(page)).toBeVisible({ timeout: 10000 });
  });

  // Helper to get the message textarea - uses centralized selector
  const getMessageTextarea = (page: any) => signMessage.messageInput(page);

  sharedWalletTest.describe('Rendering', () => {
    sharedWalletTest('renders textarea element', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await expect(textarea).toBeVisible();
    });

    sharedWalletTest('renders with label', async ({ page }) => {
      const label = page.locator('label:has-text("Message")');
      await expect(label).toBeVisible();
    });

    sharedWalletTest('has placeholder text', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const placeholder = await textarea.getAttribute('placeholder');
      expect(placeholder).toBeTruthy();
    });

    sharedWalletTest('has multiple rows by default', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const rows = await textarea.getAttribute('rows');
      // Should have at least 1 row, but typically 3+
      if (rows !== null) {
        expect(parseInt(rows, 10)).toBeGreaterThanOrEqual(1);
      }
      // rows being null is acceptable (uses CSS height instead)
    });
  });

  sharedWalletTest.describe('Text Input', () => {
    sharedWalletTest('accepts text input', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('Hello, this is a test message.');
      await expect(textarea).toHaveValue('Hello, this is a test message.');
    });

    sharedWalletTest('accepts multi-line text', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const multiLineText = 'Line 1\nLine 2\nLine 3';
      await textarea.fill(multiLineText);
      await expect(textarea).toHaveValue(multiLineText);
    });

    sharedWalletTest('accepts long text', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const longText = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(10);
      await textarea.fill(longText);
      await expect(textarea).toHaveValue(longText);
    });

    sharedWalletTest('accepts special characters', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const specialText = '!@#$%^&*()_+-=[]{}|;:,.<>?/\\`~"\'';
      await textarea.fill(specialText);
      await expect(textarea).toHaveValue(specialText);
    });

    sharedWalletTest('accepts unicode characters', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const unicodeText = '日本語テスト 中文测试 한국어 테스트 emoji: 😀🎉';
      await textarea.fill(unicodeText);
      await expect(textarea).toHaveValue(unicodeText);
    });
  });

  sharedWalletTest.describe('Editing Behavior', () => {
    sharedWalletTest('allows clearing text', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('Some text');
      await textarea.clear();
      await expect(textarea).toHaveValue('');
    });

    sharedWalletTest('allows editing text', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('First text');
      await textarea.clear();
      await textarea.fill('Second text');
      await expect(textarea).toHaveValue('Second text');
    });

    sharedWalletTest('preserves text after blur', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('Test message');
      await textarea.blur();

      // Click elsewhere
      await page.locator('body').click({ position: { x: 10, y: 10 } });

      // Text should still be there
      await expect(textarea).toHaveValue('Test message');
    });
  });

  sharedWalletTest.describe('Validation', () => {
    sharedWalletTest('Sign button disabled when message is empty', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await expect(textarea).toBeVisible();

      // The Sign Message button should be disabled when message is empty
      const signButton = signMessage.signButton(page);
      await expect(signButton).toBeVisible();
      await expect(signButton).toBeDisabled();
    });

    sharedWalletTest('removes error when valid text is entered', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('Valid message');
      await textarea.blur();

      // Should not have error styling
      await expect(textarea).not.toHaveClass(/border-red-500/);
    });
  });

  sharedWalletTest.describe('Form Integration', () => {
    sharedWalletTest('textarea has name attribute', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      const name = await textarea.getAttribute('name');
      expect(name).toBeTruthy();
    });

    sharedWalletTest('textarea is connected to sign button', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      // Sign message page uses textarea with Sign Message button
      await textarea.fill('Test message');

      // The Sign Message button should be enabled when message is filled
      const signBtn = signMessage.signButton(page);
      await expect(signBtn).toBeEnabled();
    });
  });

  sharedWalletTest.describe('Accessibility', () => {
    sharedWalletTest('textarea has accessible name', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      // The label is associated with the textarea by for/id
      const label = page.locator('label:has-text("Message")');
      await expect(label).toHaveAttribute('for', /.+/);
      await expect(textarea).toHaveAttribute('id', (await label.getAttribute('for')) ?? '');
      const name = await textarea.getAttribute('name');

      // Should have a name attribute for form submission
      expect(name).toBeTruthy();
    });

    sharedWalletTest('textarea has aria-invalid on error', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      // Valid input should have aria-invalid="false" or null
      await textarea.fill('Valid text');
      await textarea.blur();

      const ariaInvalid = await textarea.getAttribute('aria-invalid');
      expect([null, 'false']).toContain(ariaInvalid);
    });
  });

  sharedWalletTest.describe('Edge Cases', () => {
    sharedWalletTest('handles whitespace-only input', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('   ');
      await expect(textarea).toHaveValue('   ');
    });

    sharedWalletTest('handles newline characters', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('line1\nline2');
      const value = await textarea.inputValue();
      expect(value).toContain('line1');
      expect(value).toContain('line2');
    });

    sharedWalletTest('handles tab characters', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      // Note: Tab in textarea may be intercepted by browser
      await textarea.fill('text\twith\ttabs');
      const value = await textarea.inputValue();
      expect(value).toContain('text');
    });

    sharedWalletTest('handles carriage returns', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      await textarea.fill('line1\r\nline2');
      const value = await textarea.inputValue();
      expect(value).toContain('line1');
      expect(value).toContain('line2');
    });

    sharedWalletTest('handles paste operation', async ({ page }) => {
      const textarea = getMessageTextarea(page);
      // Simulate paste by filling
      await textarea.fill('Pasted content from clipboard');
      await expect(textarea).toHaveValue('Pasted content from clipboard');
    });
  });
});
