/**
 * Playwright Fixtures for XCP Wallet E2E Tests
 *
 * Provides automatic setup/teardown for extension and wallet states.
 */

import { type BrowserContext, test as base, chromium, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import {
  createWallet as createWalletSelectors,
  header,
  importWallet,
  index,
  onboarding,
  selectAddress,
  unlock,
} from './selectors';
import { TEST_MNEMONICS, TEST_PASSWORDS, TEST_PRIVATE_KEYS } from './test-data';

// ============================================================================
// Constants (re-exported from test-data.ts for convenience)
// ============================================================================

export const TEST_PASSWORD = TEST_PASSWORDS.valid;
export const TEST_MNEMONIC = TEST_MNEMONICS.standard;
export const TEST_PRIVATE_KEY = TEST_PRIVATE_KEYS.mainnet;
export const TEST_COUNTERWALLET_MNEMONIC = TEST_MNEMONICS.counterwallet;

// ============================================================================
// Types
// ============================================================================

interface ExtensionFixtures {
  extensionContext: BrowserContext;
  extensionPage: Page;
  extensionId: string;
}

interface WalletFixtures {
  browserLocale: string;
  context: BrowserContext;
  page: Page;
  extensionId: string;
}

// ============================================================================
// Core: Launch Extension
// ============================================================================

interface LaunchOptions {
  /** Use sidepanel.html instead of popup.html - required for hardware wallet tests */
  useSidepanel?: boolean;
  browserLocale?: string;
}

async function launchExtension(testId: string, options?: LaunchOptions): Promise<{
  context: BrowserContext;
  page: Page;
  extensionId: string;
  contextPath: string;
}> {
  const extensionPath = path.resolve('.output/chrome-mv3');
  const isCI = process.env.CI === 'true';
  const timeout = isCI ? 60000 : 30000;
  const profileRoot = path.resolve('test-results/profiles');
  fs.mkdirSync(profileRoot, { recursive: true });
  // Titles can share a prefix across files, retries and workers. Never reuse another test's
  // profile, or delete it while its Chromium process is still running.
  const profileName = testId.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 40);
  const contextPath = fs.mkdtempSync(path.join(profileRoot, `${profileName}-`));

  const context = await chromium.launchPersistentContext(contextPath, {
    headless: false,
    locale: undefined,
    env: { ...process.env, LANGUAGE: (options?.browserLocale ?? 'en').replaceAll('-', '_') },
    args: [
      `--lang=${options?.browserLocale ?? 'en'}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
    timeout,
  });

  // Block Fathom analytics in E2E tests to avoid polluting dashboards
  await context.route('**/cdn.usefathom.com/**', route => route.abort());
  // The ZELD indexer is public and outside the mocks; answer for it so balances and guards never
  // wait on the network. Every address holds no ZELD as far as these tests are concerned.
  await context.route('**/api.zeldhash.com/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));

  // This is an MV3 extension. Use an already-started worker or wait for its event instead of
  // sleeping at least one second on every launch (and then polling once per second).
  let extensionId: string;
  try {
    const worker = context.serviceWorkers().find(sw => sw.url().startsWith('chrome-extension://'))
      ?? await context.waitForEvent('serviceworker', {
        predicate: sw => sw.url().startsWith('chrome-extension://'),
        timeout: isCI ? 45000 : 20000,
      });
    extensionId = new URL(worker.url()).host;
  } catch (error) {
    await cleanup(context, contextPath);
    throw new Error('The extension service worker did not start', { cause: error });
  }

  const page = await context.newPage();
  // Use sidepanel for hardware wallet tests (Trezor button only shows in sidepanel context)
  const entrypoint = options?.useSidepanel ? 'sidepanel.html' : 'popup.html';
  await page.goto(`chrome-extension://${extensionId}/${entrypoint}`);
  await page.waitForLoadState('domcontentloaded');

  return { context, page, extensionId, contextPath };
}

// ============================================================================
// Wallet Actions
// ============================================================================

async function createWallet(page: Page, password = TEST_PASSWORD): Promise<void> {
  // Wait for page to be ready and button to be visible
  await page.waitForLoadState('domcontentloaded');
  const createButton = onboarding.createWalletButton(page);
  await createButton.waitFor({ state: 'visible', timeout: 15000 });
  await createButton.click();
  await page.waitForURL(/keychain\/setup\/create-mnemonic/);

  // Wait for page to fully load before clicking reveal card
  await page.waitForLoadState('networkidle');

  // Click the reveal phrase card - wait for it to be visible and clickable
  const revealCard = createWalletSelectors.revealPhraseCard(page);
  await revealCard.waitFor({ state: 'visible', timeout: 5000 });
  await revealCard.click();

  // Wait for checkbox to be visible (phrase has been revealed)
  const checkbox = createWalletSelectors.savedPhraseCheckbox(page);
  await expect(checkbox).toBeVisible({ timeout: 5000 });

  await checkbox.check();
  await createWalletSelectors.passwordInput(page).fill(password);
  await createWalletSelectors.continueButton(page).click();

  await page.waitForURL(/index/, { timeout: 15000 });
}

async function importMnemonic(page: Page, mnemonic = TEST_MNEMONIC, password = TEST_PASSWORD): Promise<void> {
  // Wait for Import Wallet button to be visible before clicking
  const importButton = onboarding.importWalletButton(page);
  await importButton.waitFor({ state: 'visible', timeout: 10000 });
  await importButton.click();
  await importWallet.wordInput(page, 0).waitFor({ state: 'visible' });

  const words = mnemonic.split(' ');
  for (const [i, word] of words.slice(0, 12).entries()) {
    await importWallet.wordInput(page, i).fill(word);
  }

  // Wait for the checkbox to become enabled (words must be validated)
  const checkbox = importWallet.savedPhraseCheckbox(page);
  await expect(checkbox).toBeEnabled({ timeout: 5000 });
  await checkbox.check();
  await importWallet.passwordInput(page).fill(password);
  await importWallet.continueButton(page).click();

  await page.waitForURL(/index/, { timeout: 15000 });
}

async function importPrivateKey(page: Page, privateKey = TEST_PRIVATE_KEY, password = TEST_PASSWORD): Promise<void> {
  await onboarding.importPrivateKeyButton(page).click();
  await importWallet.privateKeyInput(page).waitFor({ state: 'visible' });

  await importWallet.privateKeyInput(page).fill(privateKey);
  await importWallet.backedUpCheckbox(page).check();
  await importWallet.passwordInput(page).fill(password);
  await importWallet.continueButton(page).click();

  await page.waitForURL(/index/, { timeout: 15000 });
}

async function unlockWallet(page: Page, password = TEST_PASSWORD): Promise<void> {
  await unlock.passwordInput(page).fill(password);
  await unlock.unlockButton(page).click();

  // Wait for navigation to index page
  await page.waitForURL(/index/, { timeout: 15000 });

  // Wait for the page to fully render after unlock
  await page.waitForLoadState('domcontentloaded');
}

async function lockWallet(page: Page): Promise<void> {
  const lockButton = header.lockButton(page);
  await lockButton.waitFor({ state: 'visible', timeout: 5000 });
  await lockButton.click();
  await page.waitForURL(/unlock/);
}

async function setupWallet(page: Page, password = TEST_PASSWORD): Promise<void> {
  // Wait for the app to finish initial load
  await page.waitForLoadState('domcontentloaded');

  // Wait for either unlock page or create wallet button to appear
  const unlockInput = unlock.passwordInput(page);
  const createButton = onboarding.createWalletButton(page);

  // Race to see which state appears first
  const visibleElement = await Promise.race([
    unlockInput.waitFor({ state: 'visible', timeout: 15000 }).then(() => 'unlock' as const),
    createButton.waitFor({ state: 'visible', timeout: 15000 }).then(() => 'create' as const),
  ]);

  if (visibleElement === 'unlock') {
    await unlockWallet(page, password);
  } else {
    await createWallet(page, password);
  }
}

// ============================================================================
// Navigation
// ============================================================================

type NavTarget = 'wallet' | 'market' | 'actions' | 'settings';

async function navigateTo(page: Page, target: NavTarget): Promise<void> {
  const paths = { wallet: '/index', market: '/market', actions: '/actions', settings: '/settings' };
  const path = paths[target];

  // Change only the HashRouter route. A full page.goto() reload can race
  // keychain/session restoration immediately after unlock.
  await page.evaluate((nextPath) => {
    window.location.hash = nextPath;
  }, path);
  await expect(page).toHaveURL(new RegExp(`#${path}(?:\\?.*)?$`), { timeout: 5000 });
}

// ============================================================================
// Utilities
// ============================================================================

async function cleanup(context: BrowserContext, contextPath?: string): Promise<void> {
  try {
    for (const page of context.pages()) {
      await page.close().catch(() => {});
    }
    await context.close();
  } catch {
    await context.close().catch(() => {});
  }

  // Clean up persistent context directory to ensure fresh state on retry
  if (contextPath) {
    try {
      fs.rmSync(contextPath, { recursive: true, force: true });
    } catch {
      // Ignore errors if directory doesn't exist or can't be deleted
    }
  }
}

/**
 * The id of the first wallet, for tests that navigate straight to a `:walletId` route.
 *
 * It has to come from the UI. The keychain in chrome.storage is encrypted, so the id is not readable
 * from storage, and the wallet cards carry only Headless UI's generated ids. Reaching a secret screen
 * once and reading the id back out of the URL is the only honest route to it.
 *
 * Throws rather than returning null: a test that cannot find a wallet has not passed, and the previous
 * `if (!walletId) return` form silently turned 41 assertions into no-ops.
 */
async function getWalletId(page: Page): Promise<string> {
  await header.walletSelector(page).click();
  await page.waitForURL(/keychain\/wallets/, { timeout: 5000 });

  const walletCard = page.locator('[role="radio"]').first();
  await walletCard.locator('button').last().click();
  await page.getByText(/Show.*Passphrase|View.*Seed|Recovery/i).first().click();
  await page.waitForURL(/show-passphrase\/[^/?#]+/, { timeout: 5000 });

  const walletId = page.url().match(/show-passphrase\/([^/?#]+)/)?.[1];
  if (!walletId) throw new Error(`could not read a wallet id from ${page.url()}`);

  // Callers build their target from `page.url().replace(/\/index.*/, ...)`, so hand the page back on
  // the index it started from. Leaving it on the secret screen makes that replace a silent no-op and
  // every caller re-loads this page instead of its own.
  await page.goto(`${page.url().split('#')[0]}#/index`);
  await page.waitForURL(/#\/index/, { timeout: 5000 });
  return walletId;
}

/**
 * The `walletId/addressPath` segment that addresses the active address's private key.
 *
 * A mnemonic wallet's key is only reachable with a derivation path — the page refuses without one —
 * and the path is not knowable from outside the app. Let the address menu build the route and read it
 * back, so the tests exercise the same URL the product produces.
 */
async function getPrivateKeyRoute(page: Page): Promise<string> {
  await selectAddress.chevronButton(page).click();
  await page.waitForURL(/addresses/, { timeout: 5000 });

  const addressCard = page.locator('[role="radio"]').first();
  await addressCard.locator('button').last().click();
  await page.getByText(/Show.*Private.*Key|Export.*Key/i).first().click();
  await page.waitForURL(/show-private-key\/.+/, { timeout: 5000 });

  const route = page.url().match(/show-private-key\/(.+)$/)?.[1];
  if (!route) throw new Error(`could not read a private key route from ${page.url()}`);

  await page.goto(`${page.url().split('#')[0]}#/index`);
  await page.waitForURL(/#\/index/, { timeout: 5000 });
  return route;
}

async function getCurrentAddress(page: Page): Promise<string> {
  // Use index.addressText which filters by address pattern (bc1, tb1, 1, 3, m, n prefixes)
  const text = await index.addressText(page).textContent();
  return text?.trim() || '';
}

async function grantClipboardPermissions(context: BrowserContext): Promise<void> {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
}

// ============================================================================
// Fixtures
// ============================================================================

/**
 * Base test - extension loaded, no wallet
 */
export const test = base.extend<ExtensionFixtures>({
  extensionContext: async ({}, use, testInfo) => {
    const testId = testInfo.title.replace(/[^a-zA-Z0-9]/g, '-').substring(0, 50);
    const { context, contextPath } = await launchExtension(testId);
    await use(context);
    await cleanup(context, contextPath);
  },

  extensionPage: async ({ extensionContext }, use) => {
    // Find the extension page that was created by launchExtension
    const page = extensionContext.pages().find(p => p.url().includes('chrome-extension://'));
    if (!page) throw new Error('Extension page not found');

    // Ensure the page is fully loaded before returning
    await page.waitForLoadState('domcontentloaded');

    // Wait for either the unlock screen or onboarding to be visible
    // This ensures the extension React app has initialized
    const unlockInput = page.locator('input[name="password"]');
    const createButton = page.getByRole('button', { name: /Create.*Wallet/i });

    await Promise.race([
      unlockInput.waitFor({ state: 'visible', timeout: 30000 }),
      createButton.waitFor({ state: 'visible', timeout: 30000 }),
    ]).catch(() => {
      // If neither appears, the page might still be loading
      // Continue anyway and let the test handle it
    });

    await use(page);
  },

  extensionId: async ({ extensionContext }, use) => {
    for (const sw of extensionContext.serviceWorkers()) {
      const match = sw.url().match(/chrome-extension:\/\/([^/]+)/);
      if (match?.[1]) {
        await use(match[1]);
        return;
      }
    }
    for (const p of extensionContext.pages()) {
      const match = p.url().match(/chrome-extension:\/\/([^/]+)/);
      if (match?.[1]) {
        await use(match[1]);
        return;
      }
    }
    throw new Error('Extension ID not found');
  },
});

/**
 * Wallet test - extension loaded with wallet ready
 */
export const walletTest = base.extend<WalletFixtures>({
  browserLocale: ['en', { option: true }],
  context: async ({ browserLocale }, use, testInfo) => {
    const testId = `w-${testInfo.title.replace(/[^a-zA-Z0-9]/g, '-').substring(0, 45)}`;
    const { context, contextPath } = await launchExtension(testId, { browserLocale });
    // Compose/navigation tests exercise the fee selector with stable quotes. A live provider can
    // stall for the entire test and leave Continue disabled before composition is even attempted.
    // Tests of provider failures or alternate quotes can override these context routes afterward.
    await context.route('https://mempool.space/api/v1/fees/precise', route => route.fulfill({
      json: { fastestFee: 3, halfHourFee: 2, hourFee: 1 },
    }));
    await context.route('https://blockstream.info/api/fee-estimates', route => route.fulfill({
      json: { '2': 3, '3': 2, '6': 1 },
    }));
    await use(context);
    await cleanup(context, contextPath);
  },

  page: async ({ context, browserLocale }, use) => {
    const page = context.pages().find(p => p.url().includes('chrome-extension://'));
    if (!page) throw new Error('Extension page not found');
    if (browserLocale === 'en') await setupWallet(page);
    else {
      const catalog = JSON.parse(fs.readFileSync(path.resolve('public/_locales', browserLocale.replace('-', '_'), 'messages.json'), 'utf8'));
      await page.getByRole('button', { name: catalog.keychain_onboarding_import_wallet.message, exact: true }).click();
      for (const [index, word] of TEST_MNEMONIC.split(' ').entries()) {
        await page.locator(`input[name="word-${index}"]`).fill(word);
      }
      await page.getByRole('checkbox').check();
      await page.locator('input[name="password"]').fill(TEST_PASSWORD);
      await page.getByRole('button', { name: catalog.common_continue.message, exact: true }).click();
      await expect(page).toHaveURL(/#\/index$/);
    }
    await use(page);
  },

  extensionId: async ({ context }, use) => {
    for (const sw of context.serviceWorkers()) {
      const match = sw.url().match(/chrome-extension:\/\/([^/]+)/);
      if (match?.[1]) {
        await use(match[1]);
        return;
      }
    }
    throw new Error('Extension ID not found');
  },
});

/**
 * Shared-wallet test - launches Chromium and creates the wallet once per Playwright worker,
 * opening a fresh extension tab per test. Only for stateless / read-only specs that do not
 * mutate keychain state, storage settings, or context-level routes.
 */
export const sharedWalletTest = base.extend<
  { context: BrowserContext; page: Page; extensionId: string },
  { sharedContext: BrowserContext; sharedExtensionId: string }
>({
  sharedContext: [async ({}, use, workerInfo) => {
    const { context, contextPath } = await launchExtension(`shared-w${workerInfo.workerIndex}`);
    await context.route('https://mempool.space/api/v1/fees/precise', route => route.fulfill({
      json: { fastestFee: 3, halfHourFee: 2, hourFee: 1 },
    }));
    await context.route('https://blockstream.info/api/fee-estimates', route => route.fulfill({
      json: { '2': 3, '3': 2, '6': 1 },
    }));
    const setupPage = context.pages().find(p => p.url().includes('chrome-extension://'));
    if (!setupPage) throw new Error('Extension page not found');
    await setupWallet(setupPage);
    await use(context);
    await cleanup(context, contextPath);
  }, { scope: 'worker' }],

  sharedExtensionId: [async ({ sharedContext }, use) => {
    for (const sw of sharedContext.serviceWorkers()) {
      const match = sw.url().match(/chrome-extension:\/\/([^/]+)/);
      if (match?.[1]) {
        await use(match[1]);
        return;
      }
    }
    for (const p of sharedContext.pages()) {
      const match = p.url().match(/chrome-extension:\/\/([^/]+)/);
      if (match?.[1]) {
        await use(match[1]);
        return;
      }
    }
    throw new Error('Extension ID not found');
  }, { scope: 'worker' }],

  context: async ({ sharedContext }, use) => {
    await use(sharedContext);
  },

  extensionId: async ({ sharedExtensionId }, use) => {
    await use(sharedExtensionId);
  },

  page: async ({ sharedContext, sharedExtensionId }, use) => {
    const page = await sharedContext.newPage();
    await page.goto(`chrome-extension://${sharedExtensionId}/popup.html#/index`);
    await page.waitForLoadState('domcontentloaded');
    await use(page);
    await page.close().catch(() => {});
  },
});

// ============================================================================
// Exports
// ============================================================================

export type { NavTarget };
export {
  cleanup,
  createWallet,
  expect,
  getCurrentAddress,
  getPrivateKeyRoute,
  getWalletId,
  grantClipboardPermissions,
  importMnemonic,
  importPrivateKey,
  launchExtension,
  lockWallet,
  navigateTo,
  setupWallet,
  unlockWallet,
};
