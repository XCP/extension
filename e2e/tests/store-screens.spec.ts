/**
 * Captures the Chrome Web Store screenshots from the real extension.
 *
 * Every screen runs on authored demo data, so no real person's address or third-party asset art
 * appears in a store image. Live Counterparty data still answers what it can (asset metadata, the
 * payload unpack on the approval screen), so the screens decode exactly as they would for a user.
 *
 * Run: XCP_STORE_OUT=<dir> npx playwright test e2e/tests/store-screens.spec.ts
 * Optional: XCP_STORE_LOCALE=ja (also zh-CN, zh-TW) for the localized listings.
 * Output: <dir>/<locale>/{approve,home,dispensers,connect,addresses}.png at 2x pixel density.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import type { BrowserContext, Page } from '@playwright/test';
import { Address, OutScript, p2wpkh, Transaction } from '@scure/btc-signer';
import { packComposeMessage } from '../../src/core/counterparty/pack/messages';
import { arc4 } from '../../src/core/counterparty/unpack/binary';
import { expect, walletTest } from '../fixtures';
import { authorizeGalleryOrigin, callGalleryService } from '../utils/provider-gallery';

const OUT = process.env.XCP_STORE_OUT;
const LOCALE = process.env.XCP_STORE_LOCALE ?? 'en';
const DAPP_ORIGIN = 'https://www.xcp.io';
/** A site that has not connected yet, for the connect screen. */
const CONNECT_ORIGIN = 'https://xcp.io';
const POPUP = { width: 360, height: 600 };

/** Deterministic, valid demo addresses: nobody's real wallet. */
const demoAddress = (seed: number): string =>
  p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(seed), true)).address!;

const BALANCES = [
  { asset: 'XCP', quantity: 1_250_50000000, divisible: true, description: 'The Counterparty protocol native currency' },
  { asset: 'PEPECASH', quantity: 52_000_00000000, divisible: true, description: '' },
  { asset: 'BITCRYSTALS', quantity: 3_400_00000000, divisible: true, description: '' },
  { asset: 'FLDC', quantity: 18_000_00000000, divisible: true, description: '' },
  { asset: 'SJCX', quantity: 2_500_00000000, divisible: true, description: '' },
];

const normalized = (quantity: number, divisible: boolean) =>
  divisible ? (quantity / 1e8).toFixed(8) : String(quantity);

async function routeDemoData(context: BrowserContext, address: string): Promise<void> {
  await context.route(/\/v2\/addresses\/[^/]+\/balances/, route => route.fulfill({
    json: {
      result: BALANCES.map(b => ({
        address, utxo: null, utxo_address: null, asset: b.asset, asset_longname: null, quantity: b.quantity,
        asset_info: { asset_longname: null, description: b.description, issuer: null, divisible: b.divisible, locked: true, owner: null },
        quantity_normalized: normalized(b.quantity, b.divisible),
      })),
      next_cursor: null, result_count: BALANCES.length,
    },
  }));
  await context.route(/\/v2\/addresses\/mempool/, route => route.fulfill({ json: { result: [], next_cursor: null, result_count: 0 } }));
  await context.route(/\/api\/address\/[^/]+$/, route => route.fulfill({
    json: {
      address,
      chain_stats: { funded_txo_count: 3, funded_txo_sum: 2_450_000, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 3 },
      mempool_stats: { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 },
    },
  }));
  await context.route(/api\.zeldhash\.com/, route => route.fulfill({ json: [] }));

  const dispensers = [5_500, 5_600, 5_750, 5_800, 6_100, 6_400].map((sats, i) => {
    const remaining = [25, 40, 12, 60, 18, 90][i]! * 1e8;
    const source = demoAddress(0x30 + i);
    return {
      tx_index: 3_217_700 + i, tx_hash: (i + 1).toString(16).padStart(64, 'a'), block_index: 980_000 + i,
      source, origin: source, asset: 'XCP', give_quantity: 1e8, escrow_quantity: remaining, satoshirate: sats,
      status: 0, give_remaining: remaining, oracle_address: null, last_status_tx_hash: null, dispense_count: i,
      last_status_tx_source: null, close_block_index: null, price: sats, fiat_price: null, oracle_price: null,
      fiat_unit: null, oracle_price_last_updated: null, satoshi_price: sats, block_time: 1_797_194_990 - i * 600,
      asset_info: { asset_longname: null, description: 'The Counterparty protocol native currency', issuer: null, divisible: true, locked: true, owner: null },
      give_quantity_normalized: '1.00000000', give_remaining_normalized: (remaining / 1e8).toFixed(8),
      escrow_quantity_normalized: (remaining / 1e8).toFixed(8), satoshirate_normalized: (sats / 1e8).toFixed(8),
      satoshi_price_normalized: (sats / 1e8).toFixed(8), price_normalized: (sats / 1e8).toFixed(16),
    };
  });
  await context.route(/\/v2\/assets\/XCP\/dispensers/, route => route.fulfill({
    json: { result: dispensers, next_cursor: null, result_count: dispensers.length },
  }));
  await context.route(/\/v2\/assets\/XCP\/dispenses/, route => route.fulfill({ json: { result: [], next_cursor: null, result_count: 0 } }));
}

/** Screenshot at 2x so the store image stays sharp when the screen is scaled into the frame. */
async function capture(page: Page, file: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...POPUP, deviceScaleFactor: 2, mobile: false });
  await page.waitForTimeout(800);
  await page.screenshot({ path: file });
  await cdp.send('Emulation.clearDeviceMetricsOverride');
}

/** An order a dApp asks the wallet to sign, built for the signer: a parent it owns and change back. */
function demoOrder(signer: string): { rawTxHex: string; parent: { txid: string; hex: string } } {
  const parent = new Transaction({ allowUnknownOutputs: true });
  parent.addInput({ txid: new Uint8Array(32).fill(0x5d), index: 0 });
  parent.addOutputAddress(signer, 60_000n);
  const parentTx = { txid: parent.id, hex: parent.hex };

  const packed = packComposeMessage('order', {
    give_asset: 'XCP', give_quantity: 250_00000000, get_asset: 'PEPECASH', get_quantity: 10_000_00000000,
    expiration: 1000, fee_required: 0,
  });
  if (!packed) throw new Error('order did not pack');
  const tx = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  tx.addInput({ txid: hexToBytes(parentTx.txid), index: 0 });
  const data = arc4(hexToBytes(parentTx.txid), packed.bytes);
  tx.addOutput({ script: new Uint8Array([0x6a, data.length, ...data]), amount: 0n });
  tx.addOutput({ script: OutScript.encode(Address().decode(signer)), amount: 58_900n });
  return { rawTxHex: tx.hex, parent: parentTx };
}

walletTest.use({ browserLocale: LOCALE });

walletTest('captures the Chrome Web Store screens', { tag: '@gallery' }, async ({ context, page, extensionId }) => {
  walletTest.skip(!OUT, 'Set XCP_STORE_OUT to capture store screenshots');
  walletTest.setTimeout(300_000);
  const dir = path.join(OUT!, LOCALE);
  fs.mkdirSync(dir, { recursive: true });

  const identity = await authorizeGalleryOrigin(page, DAPP_ORIGIN);
  await callGalleryService(page, 'updateSettings', [{ autoLockTimer: '30m' }]);
  await routeDemoData(context, identity.address);
  const base = `chrome-extension://${extensionId}/popup.html#`;

  // Home: balances.
  await page.goto(`${base}/index`);
  await expect(page.getByText('PEPECASH').first()).toBeVisible({ timeout: 20_000 });
  await capture(page, path.join(dir, 'home.png'));

  // Dispensers for XCP.
  await page.goto(`${base}/market/dispensers/XCP`);
  await expect(page.getByText('0.00005500 BTC').first()).toBeVisible({ timeout: 20_000 });
  await capture(page, path.join(dir, 'dispensers.png'));

  // Address list.
  await callGalleryService(page, 'addAddress', [identity.walletId]);
  await callGalleryService(page, 'addAddress', [identity.walletId]);
  await page.goto(`${base}/addresses`);
  await page.waitForTimeout(1500);
  await capture(page, path.join(dir, 'addresses.png'));

  // A dApp order, approved in the wallet.
  const order = demoOrder(identity.address);
  await context.route(new RegExp(`/api/tx/${order.parent.txid}/hex$`), route => route.fulfill({ contentType: 'text/plain', body: order.parent.hex }));
  await context.route(/\/v2\/utxos\/withbalances/, route => {
    const utxos = new URL(route.request().url()).searchParams.get('utxos')?.split(',') ?? [];
    return route.fulfill({ json: { result: Object.fromEntries(utxos.map(utxo => [utxo, false])) } });
  });
  // The live pool would price this order far from the authored one; quote it at the order's price.
  await context.route(/\/v2\/pools\/XCP\/PEPECASH\/quote/, route => route.fulfill({
    json: { result: { estimated_output: 10_050_00000000, pool_output: 10_050_00000000, book_output: 0, book_orders_matched: 0,
      give_remaining: 0, effective_price: 40.2, price_impact: 0.4, pool_exists: true, fee_bps: 50, fee_amount: 125000000 } },
  }));
  // An unconfirmed parent leaves its assets unknown, so the authored one reads as confirmed.
  await context.route(new RegExp(`/api/tx/${order.parent.txid}/status$`), route => route.fulfill({
    json: { confirmed: true, block_height: 980_000, block_hash: '00'.repeat(32), block_time: 1_797_194_990 },
  }));
  await context.route(/\/v2\/utxos\/[^/]+\/balances/, route => route.fulfill({ json: { result: [], next_cursor: null, result_count: 0 } }));
  const id = 'store-order';
  await page.evaluate(async (req) => { await chrome.storage.session.set({ pending_sign_flow: [req] }); }, {
    id, origin: DAPP_ORIGIN, timestamp: Date.now(), ...identity, requestKey: `xcp_signTransaction:${id}`,
    kind: 'sign-transaction', status: 'pending', rawTxHex: order.rawTxHex,
  });
  const approval = await context.newPage();
  await approval.setViewportSize(POPUP);
  await approval.goto(`${base}/requests/transaction/approve?requestId=${id}`);
  await expect(approval.getByRole('button', { name: /Sign transaction|Review/ })).toBeEnabled({ timeout: 60_000 });
  await capture(approval, path.join(dir, 'approve.png'));
  await approval.close();

  // A site asking to connect.
  await context.route(`${CONNECT_ORIGIN}/**`, route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>XCP</title><button id="c">Connect</button><script>document.getElementById("c").onclick=()=>window.xcpwallet.request({method:"xcp_requestAccounts"}).catch(()=>{})</script>',
  }));
  const dapp = await context.newPage();
  await dapp.goto(`${CONNECT_ORIGIN}/`);
  const popupPromise = context.waitForEvent('page', p => p.url().includes('/requests/connect/approve'));
  await dapp.click('#c');
  const connect = await popupPromise;
  await connect.waitForLoadState('domcontentloaded');
  await connect.setViewportSize(POPUP);
  await connect.waitForTimeout(1500);
  await capture(connect, path.join(dir, 'connect.png'));
});
