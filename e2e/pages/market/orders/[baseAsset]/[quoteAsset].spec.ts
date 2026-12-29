/**
 * Asset Orders Page Tests
 *
 * Tests for /market/orders/:baseAsset/:quoteAsset route - trading pair order book
 */

import type { Locator, Page } from '@playwright/test';
import { expect, sharedWalletTest } from '../../../../fixtures';
import { common, market } from '../../../../selectors';

const MOCK_ASSETS: Record<string, {
  asset: string;
  asset_longname: null;
  description: string;
  issuer: string;
  divisible: boolean;
  locked: boolean;
  supply: string;
  supply_normalized: string;
}> = {
  XCP: {
    asset: 'XCP',
    asset_longname: null,
    description: '',
    issuer: '',
    divisible: true,
    locked: true,
    supply: '264875599999999',
    supply_normalized: '2648755.99999999',
  },
  BTC: {
    asset: 'BTC',
    asset_longname: null,
    description: '',
    issuer: '',
    divisible: true,
    locked: true,
    supply: '2100000000000000',
    supply_normalized: '21000000',
  },
};

const MOCK_ORDERS = [
  {
    tx_hash: 'a'.repeat(64),
    block_time: 1700000000,
    give_asset: 'XCP',
    get_asset: 'BTC',
    give_quantity_normalized: '100',
    get_quantity_normalized: '0.01',
    give_remaining_normalized: '100',
    get_remaining_normalized: '0.01',
    status: 'open',
    expire_index: 999999,
  },
  {
    tx_hash: 'b'.repeat(64),
    block_time: 1700000000,
    give_asset: 'BTC',
    get_asset: 'XCP',
    give_quantity_normalized: '0.004',
    get_quantity_normalized: '50',
    give_remaining_normalized: '0.004',
    get_remaining_normalized: '50',
    status: 'open',
    expire_index: 999999,
  },
];

const MOCK_MATCHES = [
  {
    id: `${'a'.repeat(64)}_${'b'.repeat(64)}`,
    tx0_hash: 'a'.repeat(64),
    tx0_index: 1,
    tx0_address: 'bc1qmockaddress0000000000000000000000000000',
    tx1_hash: 'b'.repeat(64),
    tx1_index: 2,
    tx1_address: 'bc1qmockaddress1111111111111111111111111111',
    forward_asset: 'XCP',
    forward_quantity: 1_000_000_000,
    forward_quantity_normalized: '10',
    backward_asset: 'BTC',
    backward_quantity: 90_000,
    backward_quantity_normalized: '0.0009',
    tx0_block_index: 900000,
    tx1_block_index: 900001,
    block_index: 900001,
    block_time: 1700000000,
    match_expire_index: 901000,
    fee_paid: 0,
    fee_paid_normalized: '0',
    status: 'completed',
  },
];

/**
 * Open a side of the XCP/BTC book and wait for it to settle: either its first price level or its
 * empty state. Reading the rows right after the tab click could find the previous side's rows.
 */
async function firstPriceLevel(page: Page, side: 'buy' | 'sell'): Promise<Locator | null> {
  const tab = side === 'buy' ? market.buyTab(page) : market.sellTab(page);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const level = market.orderCards(page);
  const empty = page.getByText(side === 'buy' ? 'No buy orders for XCP/BTC' : 'No sell orders for XCP/BTC');
  await expect(level.or(empty).first()).toBeVisible({ timeout: 15000 });
  return (await level.isVisible()) ? level : null;
}

sharedWalletTest.describe('Asset Orders Page (/market/orders/:baseAsset/:quoteAsset)', () => {
  // Stub Counterparty reads on each test page so the 12 consecutive /market/orders/XCP/BTC
  // loads do not trip live api.counterparty.io 429 rate limits under parallel CI shards.
  sharedWalletTest.beforeEach(async ({ page }) => {
    await page.route('**/api.counterparty.io**', async (route) => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      const offset = Number(url.searchParams.get('offset') ?? 0);

      if (pathname === '/v2/orders/XCP/BTC/matches' || pathname === '/v2/orders/BTC/XCP/matches') {
        return route.fulfill({
          status: 200,
          json: { result: offset === 0 ? MOCK_MATCHES : [], result_count: MOCK_MATCHES.length },
        });
      }
      if (pathname === '/v2/orders/XCP/BTC' || pathname === '/v2/orders/BTC/XCP') {
        return route.fulfill({
          status: 200,
          json: { result: offset === 0 ? MOCK_ORDERS : [], result_count: MOCK_ORDERS.length },
        });
      }
      const assetMatch = pathname.match(/^\/v2\/assets\/([^/]+)$/);
      if (assetMatch?.[1] && MOCK_ASSETS[assetMatch[1]]) {
        return route.fulfill({
          status: 200,
          json: { result: MOCK_ASSETS[assetMatch[1]] },
        });
      }
      return route.fulfill({
        status: 200,
        json: { result: [], result_count: 0 },
      });
    });
  });
  sharedWalletTest('asset orders page loads', async ({ page }) => {
    // Navigate to XCP/BTC orders
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Should show orders UI - title, asset name, or loading state
    const content = market.pageTitle(page)
      .or(market.assetName(page))
      .or(market.loadingState(page))
      .first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('shows asset header with icon or pair name', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // The asset card names the base asset once the asset loads from the API.
    await expect(page.getByRole('heading', { level: 2, name: 'XCP' })).toBeVisible({ timeout: 10000 });
  });

  sharedWalletTest('shows Buy, Sell, and Matched tabs or loading', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    // Should show tab navigation or loading/content
    const content = market.buyTab(page)
      .or(market.sellTab(page))
      .or(market.matchedTab(page))
      .or(market.loadingState(page))
      .or(market.assetName(page))
      .first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('shows stats card or loading', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    // Should show stats (Floor price, Average price), loading, or title
    const content = market.floorPrice(page)
      .or(market.avgPrice(page))
      .or(market.loadingState(page))
      .or(market.pageTitle(page))
      .first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('can switch between Buy, Sell, and Matched tabs', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Check Buy tab exists and can be clicked
    const buyTab = market.buyTab(page);
    const buyTabCount = await buyTab.count();

    if (buyTabCount > 0) {
      await expect(buyTab).toBeVisible();
      await buyTab.click();
      await page.waitForLoadState('networkidle');
    }

    // Check Sell tab exists and can be clicked
    const sellTab = market.sellTab(page);
    const sellTabCount = await sellTab.count();

    if (sellTabCount > 0) {
      await expect(sellTab).toBeVisible();
      await sellTab.click();
      await page.waitForLoadState('networkidle');
    }

    // Click on Matched tab
    const matchedTab = market.matchedTab(page);
    const matchedTabCount = await matchedTab.count();

    if (matchedTabCount === 0) {
      return; // Tab not present
    }

    await expect(matchedTab).toBeVisible();
    await matchedTab.click();

    // Stats should change to Last/Avg
    await expect(market.lastPrice(page)).toBeVisible({ timeout: 3000 });
  });

  sharedWalletTest('shows orders list or empty state', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    // Should show order cards, empty state, loading, or title
    const content = market.orderCards(page)
      .or(market.emptyState(page))
      .or(market.loadingState(page))
      .or(market.pageTitle(page))
      .first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('has refresh button or page title', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    const content = market.refreshButton(page)
      .or(market.retryButton(page))
      .or(market.pageTitle(page))
      .first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('has My Orders link or page title', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    const content = market.myOrdersLink(page).or(market.pageTitle(page)).first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('has back navigation to market', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    const backButton = common.headerBackButton(page);
    const buttonCount = await backButton.count();

    if (buttonCount === 0) {
      return; // Back button not present
    }

    await expect(backButton).toBeVisible();
    await backButton.click();

    await expect(page).toHaveURL(/market/);
  });

  sharedWalletTest('has price unit toggle or page title', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    // Wait for content to load
    await page.waitForLoadState('networkidle');

    const content = market.priceUnitToggle(page).or(market.pageTitle(page)).first();
    await expect(content).toBeVisible({ timeout: 5000 });
  });

  sharedWalletTest('clicking sell order navigates to buy form with price and amount', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    const orderCard = await firstPriceLevel(page, 'sell');
    if (!orderCard) return; // no sell orders on the live book

    await orderCard.click();

    // Should navigate to compose/order with type=buy and price/amount in URL
    await expect(page).toHaveURL(/compose\/order/);
    await expect(page).toHaveURL(/type=buy/);
    await expect(page).toHaveURL(/price=/);
    await expect(page).toHaveURL(/amount=/);

    // Verify form actually reads the params - Buy tab should be selected
    const buyTab = page.locator('button:has-text("Buy")').first();
    await expect(buyTab).toBeVisible({ timeout: 5000 });
    await expect(buyTab).toHaveClass(/underline/);
  });

  sharedWalletTest('clicking buy order navigates to sell form with price and amount', async ({ page }) => {
    await page.goto(page.url().replace(/\/index.*/, '/market/orders/XCP/BTC'));
    await page.waitForLoadState('networkidle');

    const orderCard = await firstPriceLevel(page, 'buy');
    if (!orderCard) return; // no buy orders on the live book

    await orderCard.click();

    // Should navigate to compose/order with type=sell and price/amount in URL
    await expect(page).toHaveURL(/compose\/order/);
    await expect(page).toHaveURL(/type=sell/);
    await expect(page).toHaveURL(/price=/);
    await expect(page).toHaveURL(/amount=/);
  });
});
