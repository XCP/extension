import { hex } from '@scure/base';
import { p2tr, Transaction } from '@scure/btc-signer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

const session = vi.hoisted(() => ({ generation: 0 }));
vi.mock('@/platform/auth/sessionManager', () => ({
  getSessionGeneration: () => session.generation,
  assertSessionGeneration: (generation: number) => {
    if (generation !== session.generation) throw new Error('Wallet session changed');
  },
}));

// Mock hardware wallet module to avoid @trezor/connect-webextension import side effects
vi.mock('@/platform/hardware/trezorAdapter', () => ({
  getTrezorAdapter: vi.fn(),
  resetTrezorAdapter: vi.fn(),
  TrezorAdapter: vi.fn()
}));

import { AddressFormat } from '@/core/bitcoin/addressFormat';
import { signPSBT } from '@/core/bitcoin/psbt';
import { POLICY_OFFER_VECTORS } from '@/core/counterparty/__tests__/policyOfferVectors';
import { classifyProviderError } from '@/core/rpcErrors';
import { DEFAULT_SETTINGS } from '@/core/settings';
import { analytics } from '@/platform/fathom';
import * as rateLimiter from '@/platform/provider/rateLimiter';
import { rememberSuccessfulBroadcast } from '@/platform/provider/recentBroadcasts';
import * as signFlow from '@/platform/provider/signFlow';
import * as replayPrevention from '@/platform/replayPrevention';
import { keychainExists } from '@/platform/storage/walletStorage';
import { walletManager } from '@/platform/walletManager';
import { SIGN_FLOW_RECOVERY_POLL_MS } from '@/services/provider/signApproval';
import * as updateService from '@/services/updateService';
import * as approvalService from '../approvalService';
import * as connectionService from '../connectionService';
import { eventEmitterService } from '../eventEmitterService';
import { createProviderService } from '../providerService';
import * as walletService from '../walletService';

const VALID_PSBT_HEX = '70736274ff01009a0200000002dcdd8cd287d40de3d260ccfc5fa3008f14ff8f13fc840164715cbb2b925874190000000000ffffffff98f9e476f918cc143cf8a6bd09042d1f2ee7c46bfd29c906166613b2d9c516c90000000000ffffffff022202000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e75c12000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e70000000000010055020000000101010101010101010101010101010101010101010101010101010101010101010000000000ffffffff0122020000000000001976a914a3c6b1ee4a49d9f2af3b3802974744fba924164a88ac000000000001011f8813000000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e7000000';
const V3_PSBT_HEX = VALID_PSBT_HEX.replace('ff01009a02000000', 'ff01009a03000000');
const listingPsbtHex = (): string => {
  const source = Transaction.fromPSBT(hex.decode(VALID_PSBT_HEX), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const listing = new Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  listing.addInput({ txid: new Uint8Array(32), index: 0 });
  listing.addInput(source.getInput(0));
  listing.addOutput(source.getOutput(0));
  listing.addOutput(source.getOutput(1));
  return hex.encode(listing.toPSBT());
};
const BITCOIN_PAYMENT_INTENT = {
  standard: 'xcp-wallet/bitcoin-payment',
  version: 1,
  action: 'pay',
  outputs: [{
    address: 'bc1qglv8hh3l23y0qu5uw4zu7e8q4td0gcjsa8f3tq',
    amountSats: 21_600,
  }],
  description: 'Fund Emblem Vault',
  reference: 'vault-63',
} as const;
const MARKETPLACE_LISTING_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'create_listing',
  operationId: 'preflight-1',
  protocolVersion: 'counterparty_attach_listing_v1',
  assets: [{
    asset: 'RAREPEPE',
    quantityRaw: '1',
    sourceOutpoint: { txid: 'ab'.repeat(32), vout: 4 },
  }],
  seller: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  priceSats: 250_000,
  utxoValueSats: 546,
  guaranteedSellerPaymentSats: 250_546,
  delivery: { mode: 'buyer_selected_detach' },
  signingRequestExpiresAt: 2_000_000_000,
  marketplaceExpiresAt: null,
  bitcoinExpiresAt: null,
} as const;
const MARKETPLACE_ATTACH_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'attach_for_listing',
  operationId: 'attach-1',
  protocolVersion: 'counterparty_attach_listing_v1',
  assets: [{ asset: 'RAREPEPE', quantityRaw: '1' }],
  seller: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
  assetSource: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  expectedAttachedOutpoint: { txid: 'ac'.repeat(32), vout: 0 },
  utxoAddress: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
  utxoValueSats: 546,
  networkFeeSats: 1_000,
  protocolFee: {
    asset: 'XCP',
    quotedAmountRaw: '25000000',
    actualAmountRaw: null,
    observedBlock: 900_000,
    variableUntilConfirmed: true,
  },
  operationExpiresAt: 2_000_000_000,
} as const;
const MARKETPLACE_PREPARE_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'prepare_asset',
  operationId: 'prepare-1',
  protocolVersion: 'counterparty_prepare_assets_v1',
  assets: [{ asset: 'RAREPEPE', quantityRaw: '1' }],
  utxoOwner: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
  assetSource: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  expectedAttachedOutpoint: { txid: 'ac'.repeat(32), vout: 0 },
  utxoValueSats: 546,
  networkFeeSats: 1_000,
  protocolFee: {
    asset: 'XCP',
    quotedAmountRaw: '25000000',
    actualAmountRaw: null,
    observedBlock: 900_000,
    variableUntilConfirmed: true,
  },
  operationExpiresAt: 2_000_000_000,
} as const;
const MARKETPLACE_BUY_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'buy_listings',
  operationId: 'checkout-1',
  protocolVersion: 'direct_v1',
  assets: [{
    asset: 'RAREPEPE',
    quantityRaw: '1',
    sourceOutpoint: { txid: 'ab'.repeat(32), vout: 4 },
  }],
  buyer: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  items: [{
    asset: 'RAREPEPE',
    quantityRaw: '1',
    sourceOutpoint: { txid: 'ab'.repeat(32), vout: 4 },
    listingId: 'listing-1',
    seller: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
    utxoValueSats: 546,
    priceSats: 250_000,
    sellerPaymentSats: 250_546,
  }],
  subtotalSats: 250_000,
  networkFeeSats: 2_000,
  platformFeeSats: 0,
  totalSats: 252_000,
  expectedTxid: 'cd'.repeat(32),
  delivery: { mode: 'detached', address: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7' },
  marketplaceExpiresAt: 2_000_003_600,
} as const;
const MARKETPLACE_EXACT_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'authorize_exact_offer',
  operationId: 'authorization-1',
  protocolVersion: 'exact_offer_v1',
  assets: [{
    asset: 'RAREPEPE',
    quantityRaw: '1',
    sourceOutpoint: { txid: 'ab'.repeat(32), vout: 4 },
  }],
  authorizationId: 'authorization-1',
  bidder: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  seller: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
  priceSats: 250_000,
  utxoValueSats: 546,
  sellerProceedsSats: 250_046,
  networkFeeSats: 500,
  platformFeeSats: 6_250,
  expectedTxid: 'cd'.repeat(32),
  delivery: { mode: 'detached', address: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7' },
  marketplaceExpiresAt: 2_000_003_600,
  bitcoinExpiresAt: null,
  bitcoinInvalidation: {
    type: 'spend_funding_outpoint',
    outpoint: { txid: 'ef'.repeat(32), vout: 1 },
  },
} as const;
const MARKETPLACE_CPFP_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'bump_acceptance_fee',
  operationId: 'authorization-1',
  protocolVersion: 'exact_offer_v1',
  assets: MARKETPLACE_EXACT_INTENT.assets,
  authorizationId: 'authorization-1',
  seller: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  parentExpectedTxid: MARKETPLACE_EXACT_INTENT.expectedTxid,
  childExpectedTxid: 'ee'.repeat(32),
  parentSellerProceedsVout: 1,
  parentSellerProceedsSats: 250_046,
  parentNetworkFeeSats: 500,
  childNetworkFeeSats: 1_000,
  packageFeeSats: 1_500,
  packageFeeRate: 5,
  finalSellerProceedsSats: 249_046,
} as const;
const MARKETPLACE_FANOUT_INTENT = {
  standard: 'counterparty-marketplace',
  version: 1,
  action: 'prepare_bulk_fanout',
  operationId: 'bulk-1',
  protocolVersion: 'counterparty_bulk_attach_v1',
  assets: [],
  batchIndex: 0,
  seller: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7',
  fundingOutpoint: { txid: '11'.repeat(32), vout: 0 },
  fundingValueSats: 5_000,
  slotCount: 1,
  slotValueSats: 546,
  networkFeeSats: 100,
  changeSats: 4_354,
  expectedTxid: '22'.repeat(32),
  operationExpiresAt: 2_000_000_000,
} as const;

// Mock the imports
vi.mock('../walletService');
vi.mock('../connectionService');
vi.mock('../approvalService');
vi.mock('@/platform/walletManager', () => ({
  walletManager: {
    getActiveWallet: vi.fn(),
    getSettings: vi.fn().mockReturnValue({
      connectedWebsites: [],
      analyticsAllowed: true,
      counterpartyApiBase: 'https://api.counterparty.io',
    }),
    updateSettings: vi.fn(),
  },
}));
// Partial: the connection proof reports the real signature scheme for the address format.
vi.mock('@/core/bitcoin/messageSigner', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/bitcoin/messageSigner')>(),
  signMessage: vi.fn().mockResolvedValue({ signature: 'mock-proof-sig', address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty' }),
}));
// Partial: the rest of the flow module (request keys, rejoin lookups) must stay real.
vi.mock('@/platform/provider/signFlow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/platform/provider/signFlow')>()),
  beginSignFlow: vi.fn().mockResolvedValue(undefined),
  findSafeChangeSigningAddress: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/services/updateService');
vi.mock('@/platform/provider/rateLimiter');
vi.mock('@/platform/fathom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/platform/fathom')>()),
  sanitizePath: vi.fn((path: string) => path),
  fathom: vi.fn(() => ({
    name: 'fathom',
    setup: vi.fn(),
  })),
  analytics: {
    track: vi.fn().mockResolvedValue(undefined),
    page: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@/platform/replayPrevention');
vi.mock('@/platform/provider/recentBroadcasts', () => ({
  rememberSuccessfulBroadcast: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/platform/storage/walletStorage', () => ({
  keychainExists: vi.fn().mockResolvedValue(true),
}));
// The Counterparty API's version decides whether commit-and-reveal is advertised; never the live one.
const coreFeatures = vi.hoisted(() => ({ taprootReveals: false }));
vi.mock('@/core/counterparty/capabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/counterparty/capabilities')>(),
  getCounterpartyFeatureStatus: vi.fn(async () => ({ supported: coreFeatures.taprootReveals })),
}));
// Setup fake browser with required APIs
beforeAll(() => {
  // Setup browser.windows.create mock
  fakeBrowser.windows.create = vi.fn().mockResolvedValue({});
  
  // Setup browser.runtime mocks - fakeBrowser methods are not vi mocks
  fakeBrowser.runtime.getURL = vi.fn((path: string) => `chrome-extension://test/${path}`);
  fakeBrowser.runtime.getManifest = vi.fn(() => ({ version: '1.0.0' } as any));
  fakeBrowser.runtime.connect = vi.fn(() => ({
    onMessage: {
      addListener: vi.fn(),
      removeListener: vi.fn(),
      hasListener: vi.fn()
    },
    onDisconnect: {
      addListener: vi.fn(),
      removeListener: vi.fn(),
      hasListener: vi.fn()
    },
    postMessage: vi.fn(),
    disconnect: vi.fn()
  })) as any;
  
  // Setup browser.action mocks (for badge updates)
  fakeBrowser.action.setBadgeText = vi.fn().mockResolvedValue(undefined);
  fakeBrowser.action.setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
});

describe('ProviderService', () => {
  let providerService: ReturnType<typeof createProviderService>;

  beforeEach(() => {
    session.generation = 0;
    const sessionData: Record<string, unknown> = {};
    // Mock chrome runtime for storage operations
    global.chrome = {
      runtime: {
        sendMessage: vi.fn().mockResolvedValue(undefined),
        onMessage: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
          hasListener: vi.fn()
        },
        getURL: vi.fn((path: string) => `chrome-extension://test/${path}`)
      },
      storage: {
        session: {
          set: vi.fn().mockImplementation((data, callback) => {
            Object.assign(sessionData, structuredClone(data));
            if (callback) callback();
            return Promise.resolve();
          }),
          get: vi.fn().mockImplementation((keys, callback) => {
            const values = typeof keys === 'string' ? { [keys]: sessionData[keys] } : sessionData;
            const result = structuredClone(values);
            if (callback) callback(result);
            return Promise.resolve(result);
          }),
          remove: vi.fn().mockImplementation((keys, callback) => {
            if (callback) callback();
            return Promise.resolve();
          })
        }
      },
      windows: {
        create: vi.fn().mockResolvedValue({ id: 123 }),
        update: vi.fn().mockResolvedValue({}),
        remove: vi.fn().mockResolvedValue(undefined),
        getCurrent: vi.fn().mockResolvedValue({ id: 1 }),
        onRemoved: {
          addListener: vi.fn(),
          removeListener: vi.fn()
        }
      },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 5 }]),
        update: vi.fn().mockResolvedValue({}),
      }
    } as any;
    // Reset all mocks
    vi.clearAllMocks();
    fakeBrowser.reset();
    
    // Re-setup browser mocks after reset
    fakeBrowser.windows.create = vi.fn().mockResolvedValue({});
    fakeBrowser.runtime.getURL = vi.fn((path: string) => `chrome-extension://test/${path}`);
    fakeBrowser.runtime.getManifest = vi.fn(() => ({ version: '1.0.0' } as any));
    fakeBrowser.action.setBadgeText = vi.fn().mockResolvedValue(undefined);
    fakeBrowser.action.setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
    
    // Setup default mocks using the default settings constant
    vi.mocked(walletManager.getSettings).mockReturnValue({
      ...DEFAULT_SETTINGS,
      connectedWebsites: [] // Override specific properties as needed
    });
    
    // Create a comprehensive mock for wallet service
    const mockWalletService = {
      signMessage: vi.fn().mockResolvedValue({signature: 'mock-proof-sig', address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty'}),
      refreshWallets: vi.fn().mockResolvedValue(undefined),
      getWallets: vi.fn().mockResolvedValue([{
        id: 'wallet1',
        name: 'Test Wallet',
        type: 'mnemonic',
        addressFormat: 'p2wpkh',
        addresses: [{ address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', path: "m/84'/0'/0'/0/0", pubKey: '02aa', name: 'Address 1' }]
      }]),
      getActiveWallet: vi.fn().mockResolvedValue({
        id: 'wallet1',
        name: 'Test Wallet',
        type: 'mnemonic',
        addressFormat: 'p2wpkh',
        addresses: [{ address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', path: "m/84'/0'/0'/0/0", pubKey: '02aa', name: 'Address 1' }]
      }),
      unlockKeychain: vi.fn().mockResolvedValue(undefined),
      lockKeychain: vi.fn().mockResolvedValue(undefined),
      createMnemonicWallet: vi.fn(),
      createPrivateKeyWallet: vi.fn(),
      addAddress: vi.fn(),
      verifyPassword: vi.fn().mockResolvedValue(true),
      resetAllWallets: vi.fn(),
      updatePassword: vi.fn(),
      updateWalletAddressFormat: vi.fn(),
      updateWalletPinnedAssets: vi.fn(),
      getUnencryptedMnemonic: vi.fn(),
      getPrivateKey: vi.fn().mockResolvedValue({ hex: 'deadbeef'.repeat(8), wif: 'test-wif', compressed: true }),
      removeWallet: vi.fn(),
      getPreviewAddressForFormat: vi.fn(),
      getPairedAddresses: vi.fn().mockResolvedValue({
        legacy: { address: '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7', pubKey: '02bb', path: "m/44'/0'/0'/0/0", name: 'Legacy', format: 'p2pkh', type: 'p2pkh' },
        segwit: { address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', pubKey: '02aa', path: "m/84'/0'/0'/0/0", name: 'SegWit', format: 'p2wpkh', type: 'p2wpkh' },
      }),
      signTransaction: vi.fn(),
      broadcastTransaction: vi.fn(),
      getLastActiveAddress: vi.fn().mockResolvedValue('bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty'),
      setLastActiveAddress: vi.fn().mockResolvedValue(undefined),
      setLastActiveTime: vi.fn(),
      isKeychainUnlocked: vi.fn().mockResolvedValue(true),
      getActiveAddress: vi.fn().mockResolvedValue({
        id: 'addr1',
        address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
        label: 'Test Address',
        walletId: 'wallet1',
        walletName: 'Test Wallet',
        index: 0,
        pubKey: '02aa'
      })
    };
    
    vi.mocked(walletService.getWalletService).mockReturnValue(mockWalletService as any);

    // Mock connection service
    const mockConnectionService = {
      hasPermission: vi.fn().mockResolvedValue(false),
      hasPairedAddressPermission: vi.fn().mockResolvedValue(false),
      requestPairedAddressPermission: vi.fn().mockResolvedValue(undefined),
      requestPermission: vi.fn().mockResolvedValue(true),
      disconnect: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']),
    };
    vi.mocked(connectionService.getConnectionService).mockReturnValue(mockConnectionService as any);

    // Mock approval service
    const mockApprovalService = {
      requestApproval: vi.fn().mockResolvedValue(true),
      resolveApproval: vi.fn().mockReturnValue(true),
    };
    vi.mocked(approvalService.getApprovalService).mockReturnValue(mockApprovalService as any);

    // Mock update service
    const mockUpdateService = {
      registerCriticalOperation: vi.fn(),
      unregisterCriticalOperation: vi.fn(),
    };
    vi.mocked(updateService.getUpdateService).mockReturnValue(mockUpdateService as any);

    vi.mocked(signFlow.beginSignFlow).mockImplementation(entry =>
      signFlow.signFlowStorage.store({ ...entry, status: 'pending' }));
    vi.mocked(signFlow.findSafeChangeSigningAddress).mockResolvedValue(null);
    
    // Setup settings mocks - default to no connected sites
    // (Already set up above with DEFAULT_SETTINGS)
    vi.mocked(walletManager.updateSettings).mockResolvedValue(undefined);
    
    // Setup rate limiter mocks
    vi.mocked(rateLimiter.connectionRateLimiter.isAllowed).mockReturnValue(true);
    vi.mocked(rateLimiter.transactionRateLimiter.isAllowed).mockReturnValue(true);
    vi.mocked(rateLimiter.signPopupRateLimiter.isAllowed).mockReturnValue(true);
    vi.mocked(rateLimiter.apiRateLimiter.isAllowed).mockReturnValue(true);
    
    // Setup security mocks  
    vi.mocked(replayPrevention.checkReplayAttempt).mockResolvedValue({ isReplay: false });
    
    // Analytics mocked in module setup
    
    // Create a fresh instance for each test
    providerService = createProviderService();
  });
  
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('handleRequest', () => {
    describe('xcp_requestAccounts', () => {
      const activeAddress = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';
      const siblingAddress = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
      const origin = 'https://test.com';

      beforeEach(async () => {
        const wallet = vi.mocked(walletService.getWalletService)();
        vi.mocked(walletManager.getActiveWallet).mockReturnValue(await wallet.getActiveWallet());
        vi.mocked(walletManager.getSettings).mockReturnValue({
          ...DEFAULT_SETTINGS, connectedWebsites: [origin, 'https://newsite.com'],
          lastActiveAddress: activeAddress,
        });
      });

      const grantPair = () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        vi.mocked(connection.hasPermission).mockResolvedValue(true);
        vi.mocked(connection.hasPairedAddressPermission).mockResolvedValue(true);
        vi.mocked(walletManager.getSettings).mockReturnValue({
          ...walletManager.getSettings(), providerCapabilities: {
            [origin]: { walletId: 'wallet1', address: activeAddress, pairedAddresses: true },
          },
        });
        const wallet = vi.mocked(walletService.getWalletService)();
        vi.mocked(wallet.signMessage).mockImplementation(async (_message, address) => ({
          address, signature: `proof-${address}`,
        }));
        return { connection, wallet };
      };

      it('should return accounts if already connected', async () => {
        // Setup: site is already connected
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        const result = await providerService.handleRequest(
          'https://test.com',
          'xcp_requestAccounts',
          []
        ) as any;

        expect(result.accounts).toEqual(['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']);
        expect(result.proof).toBeDefined();
        expect(result.proof.verification).toEqual({ method: 'BIP-322', format: 'p2wpkh' });
        const wallet = vi.mocked(walletService.getWalletService)();
        expect(wallet.signMessage).toHaveBeenCalledWith(expect.any(String), activeAddress,
          { walletId: 'wallet1', address: activeAddress });
        expect(wallet.getPairedAddresses).not.toHaveBeenCalled();
      });

      it('returns distinct proofs only for the approved active address and its sibling', async () => {
        const { wallet } = grantPair();
        const result = await providerService.handleRequest(origin, 'xcp_requestAccounts', []) as any;
        expect(result.accounts).toEqual([activeAddress]);
        expect(result.proof).toMatchObject({ address: activeAddress,
          verification: { method: 'BIP-322', format: 'p2wpkh' } });
        expect(result.proofs).toEqual([
          result.proof,
          expect.objectContaining({ address: siblingAddress,
            verification: { method: 'BIP-137', format: 'legacy_recoverable' } }),
        ]);
        expect(new Set(result.proofs.map((proof: { message: string }) => proof.message)).size).toBe(2);
        expect(wallet.signMessage).toHaveBeenCalledWith(expect.any(String), siblingAddress,
          { walletId: 'wallet1', address: activeAddress });
      });

      it.each(['success', 'wrong address', 'declined'] as const)(
        'uses the guarded hardware signer and handles %s', async outcome => {
          const { wallet, connection } = grantPair();
          vi.mocked(connection.hasPairedAddressPermission).mockResolvedValue(false);
          const hardware = { ...walletManager.getActiveWallet()!, id: 'trezor1', type: 'hardware' as const };
          vi.mocked(wallet.getActiveWallet).mockResolvedValue(hardware);
          vi.mocked(walletManager.getActiveWallet).mockReturnValue(hardware);
          if (outcome === 'wrong address') vi.mocked(wallet.signMessage).mockResolvedValue({
            address: siblingAddress, signature: 'wrong-proof',
          });
          if (outcome === 'declined') vi.mocked(wallet.signMessage).mockRejectedValue(new Error('Device declined'));
          const result = await providerService.handleRequest(origin, 'xcp_requestAccounts', []) as any;
          expect(result.accounts).toEqual([activeAddress]);
          if (outcome === 'success') expect(result.proof).toMatchObject({ address: activeAddress,
            verification: { method: 'BIP-137', format: 'legacy_recoverable' } });
          else expect(result.proof).toBeNull();
          expect(wallet.signMessage).toHaveBeenCalledWith(
            expect.stringMatching(/^xcp-wallet\norigin:https:\/\/test\.com\nnonce:[0-9a-f]{16}\nissued:\d+$/),
            activeAddress, { walletId: 'trezor1', address: activeAddress });
          expect(wallet.getPairedAddresses).not.toHaveBeenCalled();
        },
      );

      it.each(['grant lookup', 'pair derivation'] as const)(
        'rejects a wallet switch during %s before signing any proof', async boundary => {
          const { wallet, connection } = grantPair();
          const other = { ...walletManager.getActiveWallet()!, id: 'other-wallet' };
          const switchWallet = () => {
            vi.mocked(wallet.getActiveWallet).mockResolvedValue(other);
            vi.mocked(walletManager.getActiveWallet).mockReturnValue(other);
          };
          if (boundary === 'grant lookup') {
            vi.mocked(connection.hasPairedAddressPermission).mockImplementationOnce(async () => {
              switchWallet();
              return true;
            });
          } else {
            const pair = await wallet.getPairedAddresses();
            vi.mocked(wallet.getPairedAddresses).mockImplementationOnce(async () => {
              switchWallet();
              return pair;
            });
          }
          await expect(providerService.handleRequest(origin, 'xcp_requestAccounts', [])).rejects.toThrow('The active address changed');
          expect(wallet.signMessage).not.toHaveBeenCalled();
        },
      );

      it.each(['lock', 'switch', 'disconnect', 'revoke pair'] as const)(
        'withholds every proof when a pending signature encounters %s', async mutation => {
          const { wallet } = grantPair();
          vi.mocked(wallet.signMessage).mockImplementationOnce(async (_message, address) => {
            if (mutation === 'lock') session.generation++;
            if (mutation === 'switch') vi.mocked(walletManager.getActiveWallet).mockReturnValue({
              ...walletManager.getActiveWallet()!, id: 'other-wallet',
            });
            if (mutation === 'disconnect') vi.mocked(walletManager.getSettings).mockReturnValue({
              ...walletManager.getSettings(), connectedWebsites: [],
            });
            if (mutation === 'revoke pair') vi.mocked(walletManager.getSettings).mockReturnValue({
              ...walletManager.getSettings(), providerCapabilities: {},
            });
            return { address, signature: 'must-not-be-disclosed' };
          });
          await expect(providerService.handleRequest(origin, 'xcp_requestAccounts', [])).rejects.toThrow();
          expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        },
      );

      it('rechecks a grant revoked during the final asynchronous delivery validation', async () => {
        const { wallet } = grantPair();
        vi.mocked(wallet.signMessage).mockImplementation(async (_message, address) => {
          if (address === siblingAddress) vi.mocked(wallet.getActiveWallet).mockImplementationOnce(async () => {
            const active = walletManager.getActiveWallet();
            queueMicrotask(() => vi.mocked(walletManager.getSettings).mockReturnValue({
              ...walletManager.getSettings(), providerCapabilities: {},
            }));
            return active;
          });
          return { address, signature: 'must-not-be-disclosed' };
        });
        await expect(providerService.handleRequest(origin, 'xcp_requestAccounts', [])).rejects.toThrow('Paired address access was revoked');
        expect(wallet.signMessage).toHaveBeenCalledTimes(2);
      });
      
      it('should request permission if not connected', async () => {
        // Mock connection service to return false for hasPermission, then connect
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        // Not connected when the connect limit is checked, nor when the request is handled.
        mockConnectionService.hasPermission = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
        mockConnectionService.connect = vi.fn().mockResolvedValue(['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']);

        // Request accounts should call connectionService.connect
        const result = await providerService.handleRequest(
          'https://newsite.com',
          'xcp_requestAccounts',
          []
        );

        // Verify connect was called with correct parameters
        expect(mockConnectionService.connect).toHaveBeenCalledWith(
          'https://newsite.com',
          'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',  // activeAddress from mock
          'wallet1',      // activeWallet.id from mock (no hyphen)
          false,           // paired addresses are opt-in
          {}               // an unlocked wallet opens the approval in a new window
        );

        // Should return accounts with proof
        expect((result as any).accounts).toEqual(['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']);
        expect((result as any).proof).toBeDefined();
      });

      describe('asking for paired addresses from a wallet with no pair', () => {
        const useUnpairedWallet = async () => {
          const wallet = vi.mocked(walletService.getWalletService)();
          const taprootWallet = { ...(await wallet.getActiveWallet())!, addressFormat: AddressFormat.P2TR };
          vi.mocked(wallet.getActiveWallet).mockResolvedValue(taprootWallet);
          vi.mocked(walletManager.getActiveWallet).mockReturnValue(taprootWallet);
          return wallet;
        };
        const paired = [{ capabilities: { pairedAddresses: true } }];

        it('connects without offering the capability', async () => {
          const wallet = await useUnpairedWallet();
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
          connection.connect = vi.fn().mockResolvedValue([activeAddress]);

          const result = await providerService.handleRequest('https://newsite.com', 'xcp_requestAccounts', paired) as any;

          expect(connection.connect).toHaveBeenCalledWith('https://newsite.com', activeAddress, 'wallet1', false, {});
          expect(result.accounts).toEqual([activeAddress]);
          expect(wallet.getPairedAddresses).not.toHaveBeenCalled();
        });

        it('does not ask an already connected site to approve a pair', async () => {
          await useUnpairedWallet();
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          connection.requestPairedAddressPermission = vi.fn().mockResolvedValue(undefined);

          const result = await providerService.handleRequest(origin, 'xcp_requestAccounts', paired) as any;

          expect(connection.requestPairedAddressPermission).not.toHaveBeenCalled();
          expect(result.accounts).toEqual([activeAddress]);
        });
      });

      describe('while the wallet is locked', () => {
        const unlockThenConnect = async (pairedAddresses: boolean) => {
          const wallet = vi.mocked(walletService.getWalletService)();
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(false);
          (chrome.windows.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 77 });
          const pending = providerService.handleRequest(origin, 'xcp_requestAccounts',
            pairedAddresses ? [{ capabilities: { pairedAddresses: true } }] : []);
          await vi.waitFor(() => expect(chrome.windows.create).toHaveBeenCalledTimes(1));
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(true);
          eventEmitterService.emit('wallet-unlocked', {});
          return pending;
        };

        it('opens the unlock window marked to wait for the request to continue in it', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValueOnce(false).mockResolvedValue(true);
          await unlockThenConnect(false);
          const { url } = vi.mocked(chrome.windows.create).mock.calls[0]![0]!;
          expect(new URL(url as string).searchParams.has('continues')).toBe(true);
        });

        it('continues into the connect approval in the window the user unlocked', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValueOnce(false).mockResolvedValue(true);
          vi.mocked(connection.connect).mockImplementation(async (...args) => {
            args[4]?.onReused?.();
            return [activeAddress];
          });
          const result = await unlockThenConnect(false) as any;
          expect(connection.connect).toHaveBeenCalledWith(origin, activeAddress, 'wallet1', false,
            expect.objectContaining({ reuseWindowId: 77 }));
          // The unlock window is the only window this request opened.
          expect(chrome.windows.create).toHaveBeenCalledTimes(1);
          expect(result.accounts).toEqual([activeAddress]);
          // The approval took the window, so nothing sends it home afterwards.
          expect(chrome.tabs.update).not.toHaveBeenCalled();
        });

        it('closes the unlock window when no approval was needed', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValue(true);
          await unlockThenConnect(false);
          expect(connection.connect).not.toHaveBeenCalled();
          await vi.waitFor(() => expect(chrome.windows.remove).toHaveBeenCalledWith(77));
          expect(chrome.tabs.update).not.toHaveBeenCalled();
        });

        it('waits in the unlock window already open instead of opening another', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValue(true);
          const wallet = vi.mocked(walletService.getWalletService)();
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(false);
          (chrome.windows.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 77 });
          const pending = [origin, 'https://second-site.example'].map(site =>
            providerService.handleRequest(site, 'xcp_requestAccounts', []));
          vi.mocked(walletManager.getSettings).mockReturnValue({
            ...DEFAULT_SETTINGS, connectedWebsites: [origin, 'https://second-site.example'],
          });
          // The second request brings the shared window to the front.
          await vi.waitFor(() => expect(chrome.windows.update).toHaveBeenCalledWith(77, { focused: true }));
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(true);
          eventEmitterService.emit('wallet-unlocked', {});
          const results = await Promise.all(pending) as any[];
          expect(results.map(result => result.accounts)).toEqual([[activeAddress], [activeAddress]]);
          expect(chrome.windows.create).toHaveBeenCalledTimes(1);
          await vi.waitFor(() => expect(chrome.windows.remove).toHaveBeenCalledTimes(1));

          // A later lock starts over with a window of its own.
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(false);
          const later = providerService.handleRequest(origin, 'xcp_requestAccounts', []);
          await vi.waitFor(() => expect(chrome.windows.create).toHaveBeenCalledTimes(2));
          vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(true);
          eventEmitterService.emit('wallet-unlocked', {});
          await later;
        });

        it('opens a new window after the last one failed to open', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValue(true);
          vi.mocked(vi.mocked(walletService.getWalletService)().isKeychainUnlocked).mockResolvedValue(false);
          (chrome.windows.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('no window'));
          await expect(providerService.handleRequest(origin, 'xcp_requestAccounts', [])).rejects.toThrow('no window');
          vi.mocked(chrome.windows.create).mockClear();
          await unlockThenConnect(false);
        });

        it('continues a paired-address upgrade in the same unlocked window', async () => {
          const { connection } = grantPair();
          vi.mocked(connection.hasPairedAddressPermission).mockResolvedValue(true);
          await unlockThenConnect(true);
          expect(connection.requestPairedAddressPermission).toHaveBeenCalledWith(
            origin, activeAddress, 'wallet1', expect.objectContaining({ reuseWindowId: 77 }));
          expect(connection.connect).not.toHaveBeenCalled();
        });
      });

    });

    describe('xcp_accounts', () => {
      it('should return empty array if not connected', async () => {
        // Mock connection service to return false
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        const result = await providerService.handleRequest(
          'https://notconnected.com',
          'xcp_accounts',
          []
        );

        expect(result).toEqual([]);
      });
      
      it('should return accounts if connected and wallet unlocked', async () => {
        // Mock connection service to return true
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        const result = await providerService.handleRequest(
          'https://connected.com',
          'xcp_accounts',
          []
        );

        expect(result).toEqual(['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']);
      });
      
      it('should return empty array if wallet is locked', async () => {
        // Mock connection service to return true
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        // Override specific methods for this test
        const mockWalletService = vi.mocked(walletService.getWalletService)();
        mockWalletService.getActiveAddress = vi.fn().mockResolvedValue(null);
        mockWalletService.isKeychainUnlocked = vi.fn().mockResolvedValue(false);

        const result = await providerService.handleRequest(
          'https://connected.com',
          'xcp_accounts',
          []
        );

        expect(result).toEqual([]);
      });
    });
    
    describe('xcp_getAddresses', () => {
      it('returns a stable active-only shape without paired permission', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(false);

        const result = await providerService.handleRequest(
          'https://connected.com',
          'xcp_getAddresses',
          []
        ) as any;

        expect(result).toEqual({
          active: {
            address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
            publicKey: '02aa',
            type: 'p2wpkh',
          },
          signing: {
            message: { marketplaceIntents: ['cancel_offers'], maxCancelOfferCoins: 100 },
            psbt: {
              supported: true,
              sighashTypes: [0x01, 0x81, 0x83],
              inputScope: 'selected',
              externalInputs: 'any',
              marketplaceIntents: ['invalidate_offers'],
              marketplaceDelivery: ['wallet-owned-detached'],
            },
            psbtBatch: {
              supported: true,
              sighashTypes: [0x01, 0x83],
              inputScope: 'selected',
              externalInputs: 'any',
              maxRequests: 8,
              maxListingRequests: 40,
              maxPolicyOfferAlternatives: 100,
              marketplaceBundles: ['attach-and-list', 'authorize-offers', 'fund-and-authorize-offers', 'fund-policy-offer'],
            },
          },
        });
        expect(vi.mocked(walletService.getWalletService)().getPairedAddresses).not.toHaveBeenCalled();
      });

      it('advertises commit-and-reveal once the Counterparty API is 11.5 or newer', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(false);
        coreFeatures.taprootReveals = true;
        try {
          const result = await providerService.handleRequest('https://connected.com', 'xcp_getAddresses', []) as any;
          expect(result.signing.psbtBatch.marketplaceBundles).toContain('commit-and-reveal');
        } finally {
          coreFeatures.taprootReveals = false;
        }
      });

      it('reports the narrow hardware signing contract without exposing wallet type', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(false);
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1',
          name: 'Trezor',
          type: 'hardware',
          addressFormat: 'p2wpkh',
          addresses: [],
        } as never);

        const result = await providerService.handleRequest(
          'https://connected.com',
          'xcp_getAddresses',
          [],
        ) as any;

        expect(result.signing).toEqual({
          message: { marketplaceIntents: ['cancel_offers'], maxCancelOfferCoins: 100 },
          psbt: {
            supported: true,
            sighashTypes: [0x01],
            inputScope: 'selected',
            externalInputs: 'presigned',
          },
          psbtBatch: {
            supported: true,
            sighashTypes: [0x01],
            inputScope: 'selected',
            externalInputs: 'presigned',
            maxRequests: 8,
            maxListingRequests: 0,
            maxPolicyOfferAlternatives: 0,
            marketplaceBundles: [],
          },
        });
        expect(result).not.toHaveProperty('walletType');
      });

      it('returns both formats only with identity-bound paired permission', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        const result = await providerService.handleRequest(
          'https://connected.com',
          'xcp_getAddresses',
          []
        ) as any;

        expect(result.active.address).toBe('bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty');
        expect(result.legacy.address).toBe('1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7');
        expect(result.segwit.address).toBe('bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty');
        expect(connection.hasPairedAddressPermission).toHaveBeenCalledWith(
          'https://connected.com',
          'wallet1',
          'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty'
        );
      });

      it('serves the active address alone when a paired grant is held by a wallet with no pair', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        const active = await wallet.getActiveWallet();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({ ...active!, addressFormat: AddressFormat.P2TR });

        const result = await providerService.handleRequest('https://connected.com', 'xcp_getAddresses', []) as any;

        expect(result.active).toMatchObject({ type: 'p2tr' });
        expect(result).not.toHaveProperty('legacy');
        expect(result).not.toHaveProperty('segwit');
        expect(wallet.getPairedAddresses).not.toHaveBeenCalled();
      });
    });

    describe('xcp_chainId', () => {
      it('should return 0x0 for Bitcoin mainnet', async () => {
        const result = await providerService.handleRequest(
          'https://any.com',
          'xcp_chainId',
          []
        );
        
        expect(result).toBe('0x0');
      });
    });
    
    describe('unsupported methods', () => {
      it('should throw error for unsupported method', async () => {
        await expect(
          providerService.handleRequest(
            'https://test.com',
            'unsupported_method',
            []
          )
        ).rejects.toThrow('Unsupported method: unsupported_method');
      });
    });
    
    describe('unauthorized requests', () => {
      it('should throw error for unauthorized xcp_signMessage', async () => {
        // Mock connection service to return false
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_signMessage',
            ['message', 'address']
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });
      
      it('should throw error for unauthorized xcp_signPsbt', async () => {
        // Mock connection service to return false
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_signPsbt',
            [{ hex: VALID_PSBT_HEX }]
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });

      it('should throw error for an unauthorized atomic PSBT bundle', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);
        const seller = MARKETPLACE_CPFP_INTENT.seller;

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_signPsbts',
            [{
              requests: [
                {
                  hex: VALID_PSBT_HEX,
                  signInputs: { [seller]: [0] },
                  sighashTypes: [0x01],
                  intent: {
                    ...MARKETPLACE_EXACT_INTENT,
                    action: 'accept_exact_offer',
                    seller,
                  },
                },
                {
                  hex: VALID_PSBT_HEX,
                  signInputs: { [seller]: [0] },
                  sighashTypes: [0x01],
                  intent: MARKETPLACE_CPFP_INTENT,
                },
              ],
            }],
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });

      it('should throw error for unauthorized xcp_signTransaction', async () => {
        // Mock connection service to return false
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_signTransaction',
            [{ hex: 'rawtx' }]
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });
      
      it('should throw error for unauthorized xcp_broadcastTransaction', async () => {
        // Mock connection service to return false
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_broadcastTransaction',
            ['signedtx']
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });
    });
  });
  
  describe('Phase 2 - Signing Methods', () => {
    describe('xcp_signPsbt', () => {
      it.each(['omitted selection', 'explicit selection', 'explicit DEFAULT'] as const)(
        'admits and signs the same real Taproot DEFAULT PSBT with %s', async mode => {
          const internalKey = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
          const taproot = p2tr(internalKey);
          const tx = new Transaction();
          tx.addInput({ txid: '11'.repeat(32), index: 0, sighashType: 0,
            tapInternalKey: internalKey, witnessUtxo: { script: taproot.script, amount: 100_000n } });
          tx.addOutput({ script: taproot.script, amount: 99_000n });
          const psbtHex = hex.encode(tx.toPSBT());
          const connection = vi.mocked(connectionService.getConnectionService)();
          vi.mocked(connection.hasPermission).mockResolvedValue(true);
          const wallet = vi.mocked(walletService.getWalletService)();
          vi.mocked(wallet.getActiveWallet).mockResolvedValue({
            ...(await wallet.getActiveWallet())!, addressFormat: AddressFormat.P2TR,
          });
          vi.mocked(wallet.getActiveAddress).mockResolvedValue({
            ...(await wallet.getActiveAddress())!, address: taproot.address,
          });
          vi.mocked(signFlow.beginSignFlow).mockRejectedValueOnce(new Error('preflight complete'));
          await expect(providerService.handleRequest('https://test.com', 'xcp_signPsbt', [{
            hex: psbtHex,
            ...(mode === 'omitted selection' ? {} : { signInputs: { [taproot.address]: [0] } }),
            ...(mode === 'explicit DEFAULT' ? { sighashTypes: [0] } : {}),
          }])).rejects.toThrow('preflight complete');
          expect(signFlow.beginSignFlow).toHaveBeenCalledWith(expect.objectContaining({
            signInputs: { [taproot.address]: [0] },
          }));
          const signed = signPSBT(psbtHex, '01'.padStart(64, '0'), [0], AddressFormat.P2TR,
            mode === 'explicit DEFAULT' ? [0] : undefined);
          expect(Transaction.fromPSBT(hex.decode(signed)).getInput(0).tapKeySig).toHaveLength(64);
        },
      );

      // T2: an embedded NONE (0x02) with explicit signInputs and no sighashTypes used to reach the
      // approval screen and fail only inside the signer, after the user had approved it.
      it.each([0x02, 0x03, 0x82])('refuses an embedded sighash %i on an explicitly requested input at intake', async sighash => {
        const internalKey = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
        const taproot = p2tr(internalKey);
        const tx = new Transaction({ allowUnknownInputs: true, disableScriptCheck: true });
        tx.addInput({ txid: '11'.repeat(32), index: 0, sighashType: sighash,
          tapInternalKey: internalKey, witnessUtxo: { script: taproot.script, amount: 100_000n } });
        tx.addOutput({ script: taproot.script, amount: 99_000n });
        const connection = vi.mocked(connectionService.getConnectionService)();
        vi.mocked(connection.hasPermission).mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        vi.mocked(wallet.getActiveWallet).mockResolvedValue({
          ...(await wallet.getActiveWallet())!, addressFormat: AddressFormat.P2TR,
        });
        vi.mocked(wallet.getActiveAddress).mockResolvedValue({
          ...(await wallet.getActiveAddress())!, address: taproot.address,
        });
        await expect(providerService.handleRequest('https://test.com', 'xcp_signPsbt', [{
          hex: hex.encode(tx.toPSBT()), signInputs: { [taproot.address]: [0] },
        }])).rejects.toThrow(/unsupported sighash/);
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('should require authorization', async () => {
        // Mock connection service to return false (not connected)
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(false);

        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_signPsbt',
            [{ hex: VALID_PSBT_HEX }]
          )
        ).rejects.toThrow('Unauthorized - not connected to wallet');
      });

      it('should require hex parameter', async () => {
        // Mock connection service to return true (authorized)
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(
          providerService.handleRequest(
            'https://connected.com',
            'xcp_signPsbt',
            []
          )
        ).rejects.toThrow('PSBT parameters must be an object with hex property');
      });
    });

    describe('xcp_broadcastTransaction', () => {
      it('should require authorization', async () => {
        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_broadcastTransaction',
            ['0100000001...']
          )
        ).rejects.toThrow('Unauthorized');
      });

      it('should require signed transaction', async () => {
        // Mock connection service to return true (authorized)
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(
          providerService.handleRequest(
            'https://connected.com',
            'xcp_broadcastTransaction',
            []
          )
        ).rejects.toThrow('Signed transaction is required');
      });

      it('remembers safe wallet-owned outputs before returning a successful broadcast', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);
        const mockWalletService = vi.mocked(walletService.getWalletService)();
        mockWalletService.broadcastTransaction = vi.fn().mockResolvedValue({ txid: 'ab'.repeat(32) });
        const signedTx = '01000000000000000000';
        vi.mocked(signFlow.findSafeChangeSigningAddress).mockResolvedValue('bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty');

        await providerService.handleRequest(
          'https://connected.com',
          'xcp_broadcastTransaction',
          [signedTx]
        );

        expect(rememberSuccessfulBroadcast).toHaveBeenCalledWith(signedTx, ['bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty']);
      });

      it('does not trust change from a transaction the extension did not safely sign', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);
        const mockWalletService = vi.mocked(walletService.getWalletService)();
        mockWalletService.broadcastTransaction = vi.fn().mockResolvedValue({ txid: 'ab'.repeat(32) });

        await providerService.handleRequest(
          'https://connected.com',
          'xcp_broadcastTransaction',
          ['01000000000000000000']
        );

        expect(rememberSuccessfulBroadcast).not.toHaveBeenCalled();
      });
    });
  });

  describe('Phase 3 - Data Methods', () => {
    describe('xcp_getBalances', () => {
      it('should require authorization', async () => {
        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_getBalances',
            []
          )
        ).rejects.toThrow('Unauthorized');
      });

      it('should require active address', async () => {
        // Mock connection service to return true (authorized)
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        // Override specific methods for this test
        const mockWalletService = vi.mocked(walletService.getWalletService)();
        mockWalletService.getActiveAddress = vi.fn().mockResolvedValue(null);

        await expect(
          providerService.handleRequest(
            'https://connected.com',
            'xcp_getBalances',
            []
          )
        ).rejects.toMatchObject({ code: 4100, message: 'Wallet is locked or not set up. Unlock XCP Wallet and try again.' });
      });
    });

    describe('xcp_getAssets', () => {
      it('should not be supported', async () => {
        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_getAssets',
            []
          )
        ).rejects.toThrow('Method xcp_getAssets is not supported');
      });
    });

    describe('xcp_getHistory', () => {
      it('should require authorization', async () => {
        await expect(
          providerService.handleRequest(
            'https://notconnected.com',
            'xcp_getHistory',
            []
          )
        ).rejects.toThrow('Permission denied - transaction history not available through provider');
      });
    });
  });
  
  describe('disconnect', () => {
    it('should remove origin from connected websites', async () => {
      const mockConnectionService = vi.mocked(connectionService.getConnectionService)();

      await providerService.disconnect('https://site1.com');

      // Should call connectionService.disconnect
      expect(mockConnectionService.disconnect).toHaveBeenCalledWith('https://site1.com');
    });
    
    it('should handle disconnect even if origin was not connected', async () => {
      const mockConnectionService = vi.mocked(connectionService.getConnectionService)();

      await providerService.disconnect('https://notconnected.com');

      // Should still call connectionService.disconnect even if not connected
      expect(mockConnectionService.disconnect).toHaveBeenCalledWith('https://notconnected.com');
    });
  });

  describe('Advanced Provider Features', () => {
    describe('Sign Message Request', () => {
      it.each([true, false])('stores normalized optional cancellation metadata (wrapped: %s)', async wrapped => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        const intent = { standard: 'counterparty-marketplace', action: 'cancel_offers', offerIds: ['offer-1'],
          coins: [{ outpoint: { txid: 'a'.repeat(64), vout: 0 }, stillCommitted: false }] };
        void providerService.handleRequest('https://test.com', 'xcp_signMessage', [
          'Cancellation message stays unchanged', undefined, wrapped ? { intent: { ...intent, coins: [...intent.coins, null] } } : intent,
        ]).catch(() => {});
        await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalledWith(expect.objectContaining({
          message: 'Cancellation message stays unchanged', cancelOffersIntent: intent,
        })));
      });

      it('ignores malformed cancellation metadata without blocking ordinary message signing', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        void providerService.handleRequest('https://test.com', 'xcp_signMessage', ['hello', undefined, { intent: { coins: 'bad' } }]).catch(() => {});
        await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalled());
        expect(vi.mocked(signFlow.beginSignFlow).mock.calls[0]?.[0]).not.toHaveProperty('cancelOffersIntent');
      });
      it('rejects the reserved connection-proof namespace before opening approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signMessage',
          ['xcp-wallet\norigin:https://target.example\nnonce:forged\nissued:1']
        )).rejects.toThrow('connection-proof namespace');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('should handle xcp_signMessage with proper storage', async () => {
        // Mock connection service to return true
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        // Mock storage

        const message = 'Hello Bitcoin';
        const address = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';

        // Start the request - it will return a promise that waits for events
        providerService.handleRequest(
          'https://test.com',
          'xcp_signMessage',
          [message, address]
        ).catch(() => {}); // Catch as it will try to open popup

        // Wait for async operations
        await new Promise(resolve => setTimeout(resolve, 10));

        // Verify storage was called - the actual storage includes id and timestamp
        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://test.com',
            message,
            address,
            signingAddress: address,
          })
        );
      });

      it('allows a paired sibling to sign without changing the active address', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const pairedLegacy = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';

        providerService.handleRequest(
          'https://test.com',
          'xcp_signMessage',
          ['Hello Bitcoin', pairedLegacy]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(connection.hasPairedAddressPermission).toHaveBeenCalledWith(
          'https://test.com',
          'wallet1',
          'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty'
        );
        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty',
            signingAddress: pairedLegacy,
          })
        );
      });

      it('refuses a paired sibling message signer without paired permission', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(false);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signMessage',
          ['Hello Bitcoin', '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7']
        )).rejects.toThrow('Paired Legacy/SegWit address access has not been granted');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('refuses a message signer outside the active pair', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signMessage',
          ['Hello Bitcoin', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT']
        )).rejects.toThrow('not the active address or its paired sibling');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
    });

    // F6: the limit sits where a popup opens, after validation, and counts open popups rather
    // than every call a site made in the last minute.
    describe('Signing request limits', () => {
      const origin = 'https://test.com';
      const openFlow = (id: string, flowOrigin = origin) => signFlow.signFlowStorage.insert({
        id, origin: flowOrigin, requestKey: `key-${id}`, kind: 'sign-message', message: id,
        address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', walletId: 'wallet1',
        timestamp: Date.now(), status: 'pending',
      });
      // The auto-mocked limiters share one prototype mock, so give each its own for these tests.
      const popup = rateLimiter.signPopupRateLimiter as unknown as Record<string, unknown>;
      const broadcast = rateLimiter.transactionRateLimiter as unknown as Record<string, unknown>;
      const saved = { popup: { ...popup }, broadcast: { ...broadcast } };
      let popupAllowed: ReturnType<typeof vi.fn>;
      let broadcastAllowed: ReturnType<typeof vi.fn>;
      beforeEach(() => {
        popupAllowed = vi.fn().mockReturnValue(true);
        broadcastAllowed = vi.fn().mockReturnValue(false);
        popup.isAllowed = popupAllowed;
        popup.getResetTime = vi.fn().mockReturnValue(30_000);
        broadcast.isAllowed = broadcastAllowed;
      });
      afterEach(() => {
        Object.assign(popup, saved.popup);
        Object.assign(broadcast, saved.broadcast);
      });
      const connect = () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
      };

      it('does not charge requests rejected at intake', async () => {
        connect();
        await expect(providerService.handleRequest(origin, 'xcp_signMessage',
          ['xcp-wallet' + String.fromCharCode(10) + 'origin:x'])).rejects.toThrow('connection-proof namespace');
        await expect(providerService.handleRequest(origin, 'xcp_signPsbt', [{}]))
          .rejects.toThrow('PSBT hex is required');
        expect(popupAllowed).not.toHaveBeenCalled();
        expect(broadcastAllowed).not.toHaveBeenCalled();
      });

      it('opens a popup whatever the per-minute broadcast budget says', async () => {
        connect();
        providerService.handleRequest(origin, 'xcp_signMessage', ['Hello Bitcoin']).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(signFlow.beginSignFlow).toHaveBeenCalled();
        expect(popupAllowed).toHaveBeenCalledWith(origin);
      });

      it(`refuses a new popup while ${signFlow.MAX_OPEN_SIGN_FLOWS_PER_ORIGIN} of the site's are open`, async () => {
        connect();
        for (let index = 0; index < signFlow.MAX_OPEN_SIGN_FLOWS_PER_ORIGIN; index++) await openFlow(`open-${index}`);
        expect(await signFlow.countOpenSignFlows(origin)).toBe(signFlow.MAX_OPEN_SIGN_FLOWS_PER_ORIGIN);
        await expect(providerService.handleRequest(origin, 'xcp_signMessage', ['one more']))
          .rejects.toThrow(/Too many signing requests are waiting/);
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
        expect(popupAllowed).not.toHaveBeenCalled();
      });

      it("does not count another site's open popups, or settled ones", async () => {
        connect();
        for (let index = 0; index < signFlow.MAX_OPEN_SIGN_FLOWS_PER_ORIGIN; index++) {
          await openFlow(`other-${index}`, 'https://other.example');
        }
        await openFlow('settled');
        await signFlow.recordSignOutcome('settled', 'cancelled');
        expect(await signFlow.countOpenSignFlows(origin)).toBe(0);
        providerService.handleRequest(origin, 'xcp_signMessage', ['Hello Bitcoin']).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(signFlow.beginSignFlow).toHaveBeenCalled();
      });

      it('refuses when the popup backstop is spent, before opening anything', async () => {
        connect();
        popupAllowed.mockReturnValue(false);
        await expect(providerService.handleRequest(origin, 'xcp_signMessage', ['Hello Bitcoin']))
          .rejects.toThrow(/Signing request rate limit exceeded/);
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
    });

    describe('Sign PSBT Request', () => {
      it('rejects an unsigned external hardware input before opening approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1',
          name: 'Trezor',
          type: 'hardware',
          addressFormat: 'p2wpkh',
          addresses: [{
            address: 'bc1qtest123',
            path: "m/84'/0'/0'/0/0",
            pubKey: '02aa',
            name: 'Address 1',
          }],
        } as never);

        await expect(providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { bc1qtest123: [0] },
            sighashTypes: [0x01, 0x01],
            intent: MARKETPLACE_PREPARE_INTENT,
          }],
        )).rejects.toThrow('requires external input 1 to be pre-signed');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it.each([
        ['xcp_signPsbt', false],
        ['xcp_signPsbts', true],
      ] as const)('refuses hardware exact-offer acceptance through %s with a clear reason', async (method, bundle) => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        const seller = 'bc1qtest123';
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1',
          name: 'Trezor',
          type: 'hardware',
          addressFormat: 'p2wpkh',
          addresses: [{ address: seller, path: "m/84'/0'/0'/0/0", pubKey: '02aa', name: 'Address 1' }],
        } as never);
        wallet.getActiveAddress = vi.fn().mockResolvedValue({ address: seller } as never);
        const acceptIntent = { ...MARKETPLACE_EXACT_INTENT, action: 'accept_exact_offer', seller };
        const parent = { hex: VALID_PSBT_HEX, signInputs: { [seller]: [1] }, sighashTypes: [0x01, 0x01] };

        await expect(providerService.handleRequest(
          'https://digirare.com',
          method,
          bundle
            ? [{ requests: [
              { ...parent, intent: acceptIntent },
              { hex: VALID_PSBT_HEX, signInputs: { [seller]: [0] }, sighashTypes: [0x01],
                intent: { ...MARKETPLACE_CPFP_INTENT, seller } },
            ] }]
            : [{ ...parent, intent: acceptIntent }],
        )).rejects.toThrow(/cannot accept offers: the market adds the buyer's signature only after the seller signs/);

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('rejects an unsupported hardware address format before opening approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1',
          name: 'Trezor',
          type: 'hardware',
          addressFormat: 'p2tr',
          addresses: [],
        } as never);

        await expect(providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { bc1qtest123: [0, 1] },
            sighashTypes: [0x01, 0x01],
            intent: MARKETPLACE_PREPARE_INTENT,
          }],
        )).rejects.toThrow('cannot sign PSBTs through the provider');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('rejects an explicitly empty signer map before opening approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, signInputs: {} }]
        )).rejects.toThrow('at least one input');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
      it.each([null, []])('rejects a malformed signer map (%j) before opening approval', async (signInputs) => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, signInputs }]
        )).rejects.toThrow('signInputs must be an address-to-input-indices object');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
      it('rejects unknown signer addresses before opening approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, signInputs: { '1attacker': [0] } }]
        )).rejects.toThrow('not in this wallet');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('rejects a different HD derivation index even when it belongs to the wallet', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1',
          name: 'Test Wallet',
          type: 'mnemonic',
          addressFormat: 'p2wpkh',
          addresses: [
            { address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', path: "m/84'/0'/0'/0/0", pubKey: '02aa', name: 'Address 1' },
            { address: 'bc1qotherindex', path: "m/84'/0'/0'/0/1", pubKey: '02cc', name: 'Address 2' },
          ],
        });

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, signInputs: { bc1qotherindex: [0] } }]
        )).rejects.toThrow('not in this wallet');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
      it('requires paired permission before accepting a sibling-format signer', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(false);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] } }]
        )).rejects.toThrow('Paired Legacy/SegWit address access has not been granted');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('rejects sighash entries beyond the PSBT input count', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, sighashTypes: [0x01, 0x01, 0x01] }]
        )).rejects.toThrow('more entries than the PSBT has inputs');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
      it('rejects a short sighash override instead of silently falling back', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX, sighashTypes: [0x01] }]
        )).rejects.toThrow('indexed by absolute PSBT input index and is missing entries for inputs: 1');

        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });
      it('should handle xcp_signPsbt with proper storage', async () => {
        // Mock connection service to return true
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        // Mock storage

        const psbtHex = VALID_PSBT_HEX;

        // Start the request - it will return a promise that waits for events
        providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: psbtHex }]
        ).catch(() => {}); // Catch as it will try to open popup

        // Wait for async operations
        await new Promise(resolve => setTimeout(resolve, 10));

        // Verify storage was called
        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://test.com',
            psbtHex
          })
        );
      });

      it('stores a bounded marketplace claim for independent approval proof', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x83],
            intent: MARKETPLACE_LISTING_INTENT,
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            signingPurpose: 'counterparty',
            marketplaceIntent: MARKETPLACE_LISTING_INTENT,
          })
        );
      });

      it('stores a bounded attach claim without treating its XCP fee quote as authority', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x01],
            intent: MARKETPLACE_ATTACH_INTENT,
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            signingPurpose: 'counterparty',
            marketplaceIntent: MARKETPLACE_ATTACH_INTENT,
          })
        );
      });

      it('stores a bounded buy-listings claim without granting it origin-based trust', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x01],
            intent: MARKETPLACE_BUY_INTENT,
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            signingPurpose: 'counterparty',
            marketplaceIntent: MARKETPLACE_BUY_INTENT,
          })
        );
      });

      it('stores a bounded exact-offer claim without granting it origin-based trust', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x01],
            intent: MARKETPLACE_EXACT_INTENT,
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            signingPurpose: 'counterparty',
            marketplaceIntent: MARKETPLACE_EXACT_INTENT,
          })
        );
      });

      it('rejects an exact-offer PSBT with an incompatible transaction header', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        await expect(providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: V3_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x01],
            intent: MARKETPLACE_EXACT_INTENT,
          }],
        )).rejects.toThrow(
          'exact_offer_v1 requires Bitcoin transaction version 2 with locktime 0',
        );
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('stores one atomic exact-acceptance plus CPFP signing flow', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const seller = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
        const acceptIntent = {
          ...MARKETPLACE_EXACT_INTENT,
          action: 'accept_exact_offer' as const,
          seller,
        };

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbts',
          [{
            requests: [
              {
                hex: VALID_PSBT_HEX,
                signInputs: { [seller]: [0] },
                sighashTypes: [0x01],
                intent: acceptIntent,
              },
              {
                hex: VALID_PSBT_HEX,
                signInputs: { [seller]: [0] },
                sighashTypes: [0x01],
                intent: MARKETPLACE_CPFP_INTENT,
              },
            ],
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            kind: 'sign-psbts',
            bundleKind: 'acceptance-cpfp',
            items: [
              expect.objectContaining({ marketplaceIntent: acceptIntent }),
              expect.objectContaining({ marketplaceIntent: MARKETPLACE_CPFP_INTENT }),
            ],
          })
        );
      });

      it('stores a bounded price-free prepare-asset claim for independent proof', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbt',
          [{
            hex: VALID_PSBT_HEX,
            signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
            sighashTypes: [0x01],
            intent: MARKETPLACE_PREPARE_INTENT,
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            signingPurpose: 'counterparty',
            marketplaceIntent: MARKETPLACE_PREPARE_INTENT,
          })
        );
      });

      it('stores one linked attach-and-list flow for a single approval', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const seller = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
        const listingIntent = {
          ...MARKETPLACE_LISTING_INTENT,
          operationId: 'attach-and-list-1',
          seller,
        };
        const attachIntent = {
          ...MARKETPLACE_ATTACH_INTENT,
          operationId: listingIntent.operationId,
          seller,
          utxoAddress: seller,
          utxoValueSats: listingIntent.utxoValueSats,
          expectedAttachedOutpoint: listingIntent.assets[0].sourceOutpoint,
        };

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbts',
          [{
            requests: [
              {
                hex: VALID_PSBT_HEX,
                signInputs: { [seller]: [0] },
                sighashTypes: [0x01],
                intent: attachIntent,
              },
              {
                hex: listingPsbtHex(),
                signInputs: { [seller]: [1] },
                sighashTypes: [0x01, 0x83],
                intent: listingIntent,
              },
            ],
          }],
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            kind: 'sign-psbts',
            bundleKind: 'attach-and-list',
            items: [
              expect.objectContaining({ marketplaceIntent: attachIntent }),
              expect.objectContaining({ marketplaceIntent: listingIntent }),
            ],
          }),
        );
      });

      it('stores a bounded homogeneous bulk fan-out phase', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const seller = MARKETPLACE_FANOUT_INTENT.seller;

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbts',
          [{
            requests: [{
              hex: VALID_PSBT_HEX,
              signInputs: { [seller]: [0] },
              sighashTypes: [0x01],
              intent: MARKETPLACE_FANOUT_INTENT,
            }],
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            origin: 'https://digirare.com',
            kind: 'sign-psbts',
            bundleKind: 'bulk-fanout',
            items: [expect.objectContaining({ marketplaceIntent: MARKETPLACE_FANOUT_INTENT })],
          })
        );
      });

      describe('funded_policy_offer_v1 requests', () => {
        const claim = POLICY_OFFER_VECTORS.fund.wpkh.claim;
        /** `count` compact alternatives; the shape the wallet admits before any byte is proved. */
        const policyRequests = (count: number) => Array.from({ length: count }, (_, index) => ({
          hex: POLICY_OFFER_VECTORS.fund.wpkh.requests[0]!.hex,
          signInputs: { [claim.bidder]: [0] },
          sighashTypes: [0x01, 0x00],
          intent: {
            ...claim,
            alternatives: [{ ...claim.alternatives[0]!, expectedParentTxid: index.toString(16).padStart(64, '0') }],
          },
        }));
        const connect = () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        };

        it('admits more than eight alternatives, with DEFAULT for the unsigned anchor', async () => {
          connect();
          // Past the count gate the request reaches the byte checks; this signer does not own the
          // vector's bidder, so it is refused there, not for its size or its sighash entries.
          await expect(providerService.handleRequest('https://digirare.com', 'xcp_signPsbts', [{
            requests: policyRequests(9),
          }])).rejects.toThrow(/not in this wallet|does not belong/);
        });

        it('refuses more than 100 alternatives', async () => {
          connect();
          await expect(providerService.handleRequest('https://digirare.com', 'xcp_signPsbts', [{
            requests: policyRequests(101),
          }])).rejects.toThrow('1..100');
        });

        it('keeps unrelated phases at eight requests', async () => {
          connect();
          const seller = MARKETPLACE_FANOUT_INTENT.seller;
          await expect(providerService.handleRequest('https://digirare.com', 'xcp_signPsbts', [{
            requests: Array.from({ length: 9 }, () => ({
              hex: VALID_PSBT_HEX, signInputs: { [seller]: [0] }, sighashTypes: [0x01], intent: MARKETPLACE_FANOUT_INTENT,
            })),
          }])).rejects.toThrow('1..8');
        });

        it('refuses a lone parent through xcp_signPsbt', async () => {
          connect();
          const [request] = policyRequests(1);
          await expect(providerService.handleRequest('https://digirare.com', 'xcp_signPsbt', [request]))
            .rejects.toThrow(/must be requested through xcp_signPsbts/);
        });
      });

      it.each([20, 40])('admits %i independent listings through the provider', async count => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const seller = MARKETPLACE_LISTING_INTENT.seller;
        const requests = Array.from({ length: count }, (_, index) => ({
          hex: listingPsbtHex(), signInputs: { [seller]: [1] }, sighashTypes: [0x01, 0x83],
          intent: { ...MARKETPLACE_LISTING_INTENT, operationId: `listing-${index}`,
            assets: [{ ...MARKETPLACE_LISTING_INTENT.assets[0], sourceOutpoint: { txid: 'ab'.repeat(32), vout: index } }],
          },
        }));
        // Admission only; background review still proves every claimed outpoint against its PSBT.
        providerService.handleRequest('https://digirare.com', 'xcp_signPsbts', [{ requests }]).catch(() => {});
        await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalledWith(expect.objectContaining({
          kind: 'sign-psbts', bundleKind: 'bulk-listing', items: expect.any(Array),
        })));
        const stored = vi.mocked(signFlow.beginSignFlow).mock.calls[0]![0];
        expect(stored.kind === 'sign-psbts' && stored.items.length).toBe(count);
      });

      it('rejects 41 listings at admission before opening an approval', async () => {
        const requests = Array.from({ length: 41 }, () => ({
          hex: listingPsbtHex(), signInputs: { [MARKETPLACE_LISTING_INTENT.seller]: [1] },
          sighashTypes: [0x01, 0x83], intent: MARKETPLACE_LISTING_INTENT,
        }));
        await expect(providerService.handleRequest('https://digirare.com', 'xcp_signPsbts', [{ requests }]))
          .rejects.toThrow('1..40');
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it('permits only the intentional null buyer placeholder in a listing batch', async () => {
        const connection = vi.mocked(connectionService.getConnectionService)();
        connection.hasPermission = vi.fn().mockResolvedValue(true);
        connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
        const seller = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';

        providerService.handleRequest(
          'https://digirare.com',
          'xcp_signPsbts',
          [{
            requests: [{
              hex: listingPsbtHex(),
              signInputs: { [seller]: [1] },
              sighashTypes: [0x01, 0x83],
              intent: { ...MARKETPLACE_LISTING_INTENT, seller },
            }],
          }]
        ).catch(() => {});

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            bundleKind: 'bulk-listing',
            items: [expect.objectContaining({
              sighashTypes: [0x01, 0x83],
            })],
          })
        );
      });

      describe('xcp_signBitcoinPsbt', () => {
        const paymentParams = {
          hex: VALID_PSBT_HEX,
          signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
          sighashTypes: [0x01],
          intent: BITCOIN_PAYMENT_INTENT,
        };

        it('requires a versioned payment intent before approval', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);

          await expect(providerService.handleRequest(
            'https://emblem.finance',
            'xcp_signBitcoinPsbt',
            [{ ...paymentParams, intent: undefined }]
          )).rejects.toThrow('intent must be an object');

          expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
        });

        it('requires an explicit owned-input map', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);

          await expect(providerService.handleRequest(
            'https://emblem.finance',
            'xcp_signBitcoinPsbt',
            [{ ...paymentParams, signInputs: undefined }]
          )).rejects.toThrow('require explicit signInputs');

          expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
        });

        it.each([undefined, [0x81], [0x83]])(
          'requires explicit SIGHASH_ALL entries (%j)',
          async (sighashTypes) => {
            const connection = vi.mocked(connectionService.getConnectionService)();
            connection.hasPermission = vi.fn().mockResolvedValue(true);

            await expect(providerService.handleRequest(
              'https://emblem.finance',
              'xcp_signBitcoinPsbt',
              [{ ...paymentParams, sighashTypes }]
            )).rejects.toThrow(/SIGHASH_ALL/);

            expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
          }
        );

        it('still requires normal site connection permission', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(false);

          await expect(providerService.handleRequest(
            'https://emblem.finance',
            'xcp_signBitcoinPsbt',
            [paymentParams]
          )).rejects.toThrow('Unauthorized - not connected to wallet');

          expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
        });

        it('stores the proved-capability context without trusting the origin', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

          providerService.handleRequest(
            'https://emblem.finance',
            'xcp_signBitcoinPsbt',
            [paymentParams]
          ).catch(() => {});

          await new Promise(resolve => setTimeout(resolve, 10));

          expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
            expect.objectContaining({
              origin: 'https://emblem.finance',
              psbtHex: VALID_PSBT_HEX,
              signInputs: paymentParams.signInputs,
              sighashTypes: [0x01],
              signingPurpose: 'bitcoin-payment',
              bitcoinPaymentIntent: BITCOIN_PAYMENT_INTENT,
            })
          );
        });

        it('tracks bitcoin_psbt_signed with /provider/xcp_signBitcoinPsbt on completion', async () => {
          const origin = 'https://emblem.finance';
          const address = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);
          vi.mocked(walletManager.getSettings).mockReturnValue({
            ...DEFAULT_SETTINGS,
            connectedWebsites: [origin],
            providerCapabilities: { [origin]: { pairedAddresses: true, walletId: 'wallet1', address } },
          });
          vi.mocked(walletManager.getActiveWallet).mockReturnValue({
            id: 'wallet1', name: 'Test Wallet', type: 'mnemonic', addressFormat: 'p2pkh', addressCount: 1,
            addresses: [{ address, name: 'Address 1', path: "m/44'/0'/0'/0/0", pubKey: '02aa' }],
          });
          const wallet = vi.mocked(walletService.getWalletService)();
          wallet.getActiveAddress = vi.fn().mockResolvedValue({
            id: 'addr1', address, label: 'Legacy', walletId: 'wallet1', walletName: 'Test Wallet', index: 0, pubKey: '02aa',
          });
          wallet.getActiveWallet = vi.fn().mockResolvedValue({
            id: 'wallet1', name: 'Test Wallet', type: 'mnemonic', addressFormat: 'p2pkh',
            addresses: [{ address, path: "m/44'/0'/0'/0/0", pubKey: '02aa' }],
          });

          const pending = providerService.handleRequest(
            origin,
            'xcp_signBitcoinPsbt',
            [paymentParams]
          );

          await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalledTimes(1));
          const created = vi.mocked(signFlow.beginSignFlow).mock.calls[0]![0];
          await signFlow.signFlowStorage.update(created.id, entry => ({
            id: entry.id,
            origin: entry.origin,
            timestamp: entry.timestamp,
            address: entry.address,
            walletId: entry.walletId,
            requestKey: entry.requestKey,
            kind: 'sign-psbt',
            status: 'completed',
            result: { signedPsbtHex: VALID_PSBT_HEX },
          }));
          eventEmitterService.emit(`sign-psbt-complete-${created.id}`, { signedPsbtHex: VALID_PSBT_HEX });

          await expect(pending).resolves.toEqual({ hex: VALID_PSBT_HEX });
          expect(analytics.track).toHaveBeenCalledWith(
            'provider_request_xcp_signBitcoinPsbt',
            undefined,
            '/provider/xcp_signBitcoinPsbt',
          );
          expect(analytics.track).toHaveBeenCalledWith(
            'bitcoin_psbt_signed',
            undefined,
            '/provider/xcp_signBitcoinPsbt',
          );
        });

        it('preserves permissioned mixed Legacy and SegWit signers in the payment profile', async () => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          connection.hasPairedAddressPermission = vi.fn().mockResolvedValue(true);

          const segwitAddress = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';
          const legacyAddress = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
          const wallet = vi.mocked(walletService.getWalletService)();
          wallet.getActiveAddress = vi.fn().mockResolvedValue({
            id: 'addr1',
            address: segwitAddress,
            label: 'SegWit',
            walletId: 'wallet1',
            walletName: 'Test Wallet',
            index: 0,
            pubKey: '02aa',
          });
          wallet.getActiveWallet = vi.fn().mockResolvedValue({
            id: 'wallet1',
            name: 'Test Wallet',
            type: 'mnemonic',
            addressFormat: 'p2wpkh',
            addresses: [{
              address: segwitAddress,
              path: "m/84'/0'/0'/0/0",
              pubKey: '02aa',
              name: 'SegWit',
            }],
          });
          wallet.getPairedAddresses = vi.fn().mockResolvedValue({
            legacy: {
              address: legacyAddress,
              pubKey: '02bb',
              path: "m/44'/0'/0'/0/0",
              name: 'Legacy',
              format: 'p2pkh',
              type: 'p2pkh',
            },
            segwit: {
              address: segwitAddress,
              pubKey: '02aa',
              path: "m/84'/0'/0'/0/0",
              name: 'SegWit',
              format: 'p2wpkh',
              type: 'p2wpkh',
            },
          });

          const signInputs = {
            [legacyAddress]: [0],
            [segwitAddress]: [1],
          };
          providerService.handleRequest(
            'https://rare-btc-assets.com',
            'xcp_signBitcoinPsbt',
            [{ ...paymentParams, signInputs, sighashTypes: [0x01, 0x01] }]
          ).catch(() => {});

          await new Promise(resolve => setTimeout(resolve, 10));

          expect(connection.hasPairedAddressPermission).toHaveBeenCalledWith(
            'https://rare-btc-assets.com',
            'wallet1',
            segwitAddress
          );
          expect(signFlow.beginSignFlow).toHaveBeenCalledWith(
            expect.objectContaining({
              origin: 'https://rare-btc-assets.com',
              psbtHex: VALID_PSBT_HEX,
              signInputs,
              sighashTypes: [0x01, 0x01],
              signingPurpose: 'bitcoin-payment',
            })
          );
        });
      });

      // Removed in 0.14.x: under Core 11.5 a site-signed reveal never proves, so a site still
      // sending one hears where the commit-and-reveal bundle went, before anything opens.
      describe('the removed reveal parameter', () => {
        const paymentParams = {
          hex: VALID_PSBT_HEX,
          signInputs: { '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7': [0] },
          sighashTypes: [0x01],
          intent: BITCOIN_PAYMENT_INTENT,
        };

        it.each([
          ['xcp_signPsbt', 'a signed reveal', { hex: VALID_PSBT_HEX, reveal: 'ab'.repeat(80) }],
          ['xcp_signPsbt', 'a malformed reveal', { hex: VALID_PSBT_HEX, reveal: 42 }],
          ['xcp_signPsbt', 'a reveal without a PSBT', { reveal: 'ab'.repeat(80) }],
          ['xcp_signPsbt', 'a reveal with an inscription context', {
            hex: VALID_PSBT_HEX, reveal: 'ab'.repeat(80),
            inscription: { revealScript: 'ab', tapInternalKey: 'cd'.repeat(32) },
          }],
          ['xcp_signBitcoinPsbt', 'a signed reveal', { ...paymentParams, reveal: 'ab'.repeat(80) }],
        ])('%s refuses %s with -32602, before any check or popup', async (method, _label, params) => {
          const connection = vi.mocked(connectionService.getConnectionService)();
          connection.hasPermission = vi.fn().mockResolvedValue(true);
          const approval = vi.mocked(approvalService.getApprovalService)();
          vi.mocked(chrome.windows.create).mockClear();

          await expect(providerService.handleRequest('https://counterwallet.example', method, [params]))
            .rejects.toMatchObject({
              code: -32602,
              message: 'The reveal parameter is no longer supported: send the commit and its unsigned reveal as a commit-and-reveal bundle with xcp_signPsbts',
            });

          expect(connection.hasPermission).not.toHaveBeenCalled();
          expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
          expect(approval.requestApproval).not.toHaveBeenCalled();
          expect(chrome.windows.create).not.toHaveBeenCalled();
        });
      });
    });

    describe('Critical Operations and Update Management', () => {
      beforeEach(() => {
        const address = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';
        vi.mocked(walletManager.getSettings).mockReturnValue({
          ...DEFAULT_SETTINGS, connectedWebsites: ['https://test.com'], providerCapabilities: {
            'https://test.com': { pairedAddresses: true, walletId: 'wallet1', address },
          },
        });
        vi.mocked(walletManager.getActiveWallet).mockReturnValue({
          id: 'wallet1', name: 'Test Wallet', type: 'mnemonic', addressFormat: 'p2wpkh', addressCount: 1,
          addresses: [{ address, name: 'Address 1', path: "m/84'/0'/0'/0/0", pubKey: '02aa' }],
        });
      });
      describe.each(['live', 'poll', 'recovery'] as const)('%s signature delivery', mode => {
        it.each(['connected', 'revoked', 'paired', 'address', 'wallet', 'locked', 'session', 'late-revoked', 'late-paired', 'continuation-revoked'] as const)(
          'checks authorization after terminal storage when %s', async state => {
            vi.useFakeTimers();
            const origin = 'https://test.com';
            const address = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';
            const signingAddress = state.includes('paired') ? '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7' : address;
            const identity = { address, walletId: 'wallet1' };
            const id = `delivery-${mode}-${state}`;
            const connection = vi.mocked(connectionService.getConnectionService)();
            vi.mocked(connection.hasPermission).mockResolvedValue(true);
            vi.mocked(connection.hasPairedAddressPermission).mockResolvedValue(true);
            const wallet = vi.mocked(walletService.getWalletService)();
            await signFlow.beginSignFlow({
              ...identity, origin, id, timestamp: Date.now(), kind: 'sign-message',
              message: 'deliver me', signingAddress,
              requestKey: signFlow.computeRequestKey(origin, 'xcp_signMessage', {
                message: 'deliver me', signingAddress,
              }, identity),
            });
            const storedResult = { signature: 'durable-signature' };
            const reachedStorage = Promise.withResolvers<void>();
            const releaseStorage = Promise.withResolvers<void>();
            if (mode === 'recovery') {
              await signFlow.recordSignOutcome(id, 'completed', storedResult);
              const read = signFlow.signFlowStorage.getAll.bind(signFlow.signFlowStorage);
              vi.spyOn(signFlow.signFlowStorage, 'getAll').mockImplementationOnce(async () => {
                const snapshot = await read();
                reachedStorage.resolve();
                await releaseStorage.promise;
                return snapshot;
              });
            } else {
              const update = signFlow.signFlowStorage.update.bind(signFlow.signFlowStorage);
              vi.spyOn(signFlow.signFlowStorage, 'update').mockImplementationOnce(async (requestId, change) => {
                const result = await update(requestId, change);
                reachedStorage.resolve();
                await releaseStorage.promise;
                return result;
              });
            }
            const delivery = providerService.handleRequest(origin, 'xcp_signMessage', ['deliver me', signingAddress])
              .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
            let persistence: Promise<signFlow.SignFlowEntry | null> | undefined;
            if (mode !== 'recovery') {
              await vi.waitFor(() => expect(updateService.getUpdateService().registerCriticalOperation)
                .toHaveBeenCalledWith(`sign-message-${id}`));
              persistence = signFlow.recordSignOutcome(id, 'completed', storedResult);
            }
            await reachedStorage.promise;
            if (state === 'revoked') vi.mocked(connection.hasPermission).mockResolvedValue(false);
            if (state === 'paired') vi.mocked(connection.hasPairedAddressPermission).mockResolvedValue(false);
            if (state === 'address') vi.mocked(wallet.getActiveAddress).mockResolvedValue({
              address: 'other-address', pubKey: '02aa', path: "m/84'/0'/0'/0/1", name: 'Other',
            });
            if (state === 'wallet') {
              const activeWallet = await wallet.getActiveWallet();
              if (!activeWallet) throw new Error('Missing fixture wallet');
              vi.mocked(wallet.getActiveWallet).mockResolvedValue({ ...activeWallet, id: 'other-wallet' });
            }
            if (state === 'locked') vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(false);
            if (state === 'session') session.generation += 1;
            if (state === 'late-revoked' || state === 'late-paired') {
              const activeWallet = await wallet.getActiveWallet();
              vi.mocked(wallet.getActiveWallet).mockImplementationOnce(async () => {
                // The permission reads have returned true. A queued settings
                // mutation runs before the last awaited identity read resumes.
                queueMicrotask(() => vi.mocked(walletManager.getSettings).mockReturnValue({
                  ...DEFAULT_SETTINGS,
                  connectedWebsites: state === 'late-revoked' ? [] : [origin],
                  providerCapabilities: {},
                }));
                return activeWallet;
              });
            }
            if (state === 'continuation-revoked') {
              const granted = walletManager.getSettings();
              vi.mocked(walletManager.getSettings).mockImplementationOnce(() => {
                // The helper's final snapshot is valid, but returning its
                // Promise still yields before the provider resolves the site.
                queueMicrotask(() => vi.mocked(walletManager.getSettings).mockReturnValue({
                  ...granted, connectedWebsites: [], providerCapabilities: {},
                }));
                return granted;
              });
            }
            releaseStorage.resolve();
            await persistence;
            if (mode === 'live') {
              eventEmitterService.emit(`sign-message-complete-${id}`, { signature: 'event-payload-is-not-authoritative' });
            } else if (mode === 'poll') await vi.advanceTimersByTimeAsync(SIGN_FLOW_RECOVERY_POLL_MS);
            const outcome = await delivery;
            if (state === 'connected') expect(outcome).toEqual({ ok: true, value: storedResult.signature });
            else expect(outcome).toMatchObject({ ok: false, error: expect.any(Error) });
            expect(await signFlow.getSignFlow(id)).toMatchObject({ status: 'completed', result: storedResult });
            expect(wallet.signMessage).not.toHaveBeenCalled();
          },
        );
      });

      it.each(['connected', 'revoked', 'locked', 'identity'])('rechecks authorization while recovering a completed signature: %s', async state => {
        const origin = 'https://test.com';
        const address = 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty';
        const identity = { address, walletId: 'wallet1' };
        const connection = vi.mocked(connectionService.getConnectionService)();
        vi.mocked(connection.hasPermission).mockResolvedValue(true);
        const wallet = vi.mocked(walletService.getWalletService)();
        await signFlow.beginSignFlow({
          ...identity, origin, id: 'completed-recovery', timestamp: Date.now(), kind: 'sign-message',
          message: 'recover me', signingAddress: address,
          requestKey: signFlow.computeRequestKey(origin, 'xcp_signMessage', {
            message: 'recover me', signingAddress: address,
          }, identity),
        });
        await signFlow.recordSignOutcome('completed-recovery', 'completed', { signature: 'original-signature' });
        if (state === 'revoked') vi.mocked(connection.hasPermission).mockResolvedValueOnce(true).mockResolvedValue(false);
        if (state === 'locked') vi.mocked(wallet.isKeychainUnlocked).mockResolvedValue(false);
        if (state === 'identity') vi.mocked(wallet.getActiveAddress)
          .mockResolvedValueOnce({ address } as never).mockResolvedValue({ address: 'new-address' } as never);
        const call = providerService.handleRequest(origin, 'xcp_signMessage', ['recover me']);
        if (state === 'connected') {
          await expect(call).resolves.toBe('original-signature');
          expect(await signFlow.getSignFlow('completed-recovery')).toMatchObject({ status: 'completed' });
        } else await expect(call).rejects.toThrow();
        expect(wallet.signMessage).not.toHaveBeenCalled();
      });

      it('re-reads the stored outcome of a waiting request at most every few seconds', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(connectionService.getConnectionService)().hasPermission = vi.fn().mockResolvedValue(true);
          const reads = vi.spyOn(signFlow.signFlowStorage, 'get');
          providerService.handleRequest('https://test.com', 'xcp_signPsbt', [{ hex: VALID_PSBT_HEX }]).catch(() => {});
          await vi.waitFor(() => expect(updateService.getUpdateService().registerCriticalOperation).toHaveBeenCalled());
          reads.mockClear();
          await vi.advanceTimersByTimeAsync(60_000);
          // Was one read every 1.5s: 40 a minute for as long as the popup stayed open.
          expect(reads.mock.calls.length).toBeGreaterThan(0);
          expect(reads.mock.calls.length).toBeLessThanOrEqual(60_000 / SIGN_FLOW_RECOVERY_POLL_MS);
        } finally {
          vi.useRealTimers();
        }
      });

      it('should register critical operations during signing', async () => {
        const mockUpdateService = vi.mocked(updateService.getUpdateService)();
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        // Start the request - it will return a promise that waits for events
        providerService.handleRequest(
          'https://test.com',
          'xcp_signPsbt',
          [{ hex: VALID_PSBT_HEX }]
        ).catch(() => {});

        // Wait for async operations
        await new Promise(resolve => setTimeout(resolve, 10));

        // Verify critical operation was registered for signing
        expect(mockUpdateService.registerCriticalOperation).toHaveBeenCalledWith(
          expect.stringMatching(/^sign-psbt-sign-psbt-\d+-[a-z0-9]+$/)
        );
      });
    });

    describe('Error Handling', () => {
      it('should handle missing parameters gracefully', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(
          providerService.handleRequest(
            'https://test.com',
            'xcp_signPsbt',
            []
          )
        ).rejects.toThrow('PSBT parameters must be an object with hex property');
      });

      it('should handle invalid parameters gracefully', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        await expect(
          providerService.handleRequest(
            'https://test.com',
            'xcp_signPsbt',
            [null]
          )
        ).rejects.toThrow('PSBT parameters must be an object with hex property');
      });

      it('should handle wallet lock during operation', async () => {
        const mockConnectionService = vi.mocked(connectionService.getConnectionService)();
        mockConnectionService.hasPermission = vi.fn().mockResolvedValue(true);

        const mockWalletService = vi.mocked(walletService.getWalletService)();
        mockWalletService.getActiveAddress = vi.fn().mockResolvedValue(null);

        await expect(
          providerService.handleRequest(
            'https://test.com',
            'xcp_signPsbt',
            [{ hex: VALID_PSBT_HEX }]
          )
        ).rejects.toMatchObject({ code: 4100, message: 'Wallet is locked or not set up. Unlock XCP Wallet and try again.' });
      });
    });

  });

  describe('what a dApp is told when a request fails', () => {
    // content.ts answers the page with classifyProviderError(error), so that is what a site sees.
    const origin = 'https://test.com';
    const seen = async (request: Promise<unknown>) => {
      const error = await request.then(() => { throw new Error('expected the request to fail'); }, (e: unknown) => e);
      return classifyProviderError(error);
    };
    const connect = () => {
      vi.mocked(connectionService.getConnectionService)().hasPermission = vi.fn().mockResolvedValue(true);
    };
    type Limiter = typeof rateLimiter.apiRateLimiter;
    const limiters: Limiter[] = [
      rateLimiter.connectionRateLimiter, rateLimiter.transactionRateLimiter,
      rateLimiter.apiRateLimiter, rateLimiter.signPopupRateLimiter,
    ];
    // The auto-mocked limiters share one prototype mock, so give each its own for these tests.
    const saved = limiters.map(limiter => ({ limiter, isAllowed: limiter.isAllowed, getResetTime: limiter.getResetTime }));
    const refuse = (limiter: Limiter) => {
      for (const other of limiters) {
        Object.assign(other, {
          isAllowed: vi.fn().mockReturnValue(other !== limiter),
          getResetTime: vi.fn().mockReturnValue(30_000),
        });
      }
    };
    afterEach(() => {
      for (const { limiter, isAllowed, getResetTime } of saved) Object.assign(limiter, { isAllowed, getResetTime });
    });

    it.each<[string, Limiter, string, unknown[], RegExp]>([
      ['connection', rateLimiter.connectionRateLimiter, 'xcp_requestAccounts', [], /^Rate limit exceeded\. Please wait 30 seconds/],
      ['broadcast', rateLimiter.transactionRateLimiter, 'xcp_broadcastTransaction', ['00'], /^Transaction rate limit exceeded\. Please wait 30 seconds/],
      ['general API', rateLimiter.apiRateLimiter, 'xcp_chainId', [], /^API rate limit exceeded\. Please wait 30 seconds/],
    ])('surfaces the %s rate limit as -32005 with its wait', async (_label, limiter, method, params, message) => {
      refuse(limiter);
      const answer = await seen(providerService.handleRequest(origin, method, params));
      expect(answer.code).toBe(-32005);
      expect(answer.message).toMatch(message);
    });

    it('surfaces the signing popup rate limit as -32005', async () => {
      connect();
      refuse(rateLimiter.signPopupRateLimiter);
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signMessage', ['Hello']));
      expect(answer).toEqual({ code: -32005, message: 'Signing request rate limit exceeded. Please wait 30 seconds.' });
      // A refusal from inside the sign flow still reaches handleRequest's failure accounting.
      expect(analytics.track).toHaveBeenCalledWith(
        'provider_error_rate_limited',
        undefined,
        '/provider/xcp_signMessage',
      );
    });

    it('tracks allowlisted RPC method requests and method paths without inflating on passive probes or rate-limit rejection', async () => {
      connect();
      await providerService.handleRequest(origin, 'xcp_chainId', []);
      expect(analytics.track).toHaveBeenCalledWith(
        'provider_request_xcp_chainId',
        undefined,
        '/provider/xcp_chainId',
      );

      vi.mocked(analytics.track).mockClear();
      await providerService.handleRequest(origin, 'xcp_accounts', []);
      expect(analytics.track).not.toHaveBeenCalledWith(
        'provider_request_xcp_accounts',
        expect.anything(),
        expect.anything(),
      );

      vi.mocked(analytics.track).mockClear();
      const unknownAnswer = await seen(providerService.handleRequest(origin, 'xcp_custom_probe', []));
      expect(unknownAnswer.code).toBe(4200);
      expect(analytics.track).toHaveBeenCalledWith(
        'provider_request_unknown',
        undefined,
        '/provider/unknown',
      );
      expect(analytics.track).toHaveBeenCalledWith(
        'provider_error_unsupported_method',
        undefined,
        '/provider/unknown',
      );

      vi.mocked(analytics.track).mockClear();
      refuse(rateLimiter.apiRateLimiter);
      const limitedAnswer = await seen(providerService.handleRequest(origin, 'xcp_accounts', []));
      expect(limitedAnswer.code).toBe(-32005);
      expect(analytics.track).not.toHaveBeenCalledWith(
        'provider_request_xcp_accounts',
        expect.anything(),
        expect.anything(),
      );
      expect(analytics.track).toHaveBeenCalledWith(
        'provider_error_rate_limited',
        undefined,
        '/provider/xcp_accounts',
      );
    });

    it('does not count a signing request nobody approved as a provider error', async () => {
      vi.useFakeTimers();
      connect();
      const answer = seen(providerService.handleRequest(origin, 'xcp_signMessage', ['Hello']));
      await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(signFlow.SIGN_FLOW_TTL_MS + 1);
      expect((await answer).code).toBe(4001);
      expect(
        vi.mocked(analytics.track).mock.calls.some(([name]) => name.startsWith('provider_error')),
      ).toBe(false);
    });

    it('surfaces the cap on signing requests waiting for approval as -32005', async () => {
      connect();
      for (let index = 0; index < signFlow.MAX_OPEN_SIGN_FLOWS_PER_ORIGIN; index++) {
        await signFlow.signFlowStorage.insert({
          id: `open-${index}`, origin, requestKey: `key-${index}`, kind: 'sign-message', message: `m${index}`,
          address: 'bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty', walletId: 'wallet1',
          timestamp: Date.now(), status: 'pending',
        });
      }
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signMessage', ['one more']));
      expect(answer.code).toBe(-32005);
      expect(answer.message).toMatch(/Too many signing requests are waiting for approval/);
    });

    it.each<[string, string, unknown[], string | RegExp]>([
      ['a payload over 1MB', 'xcp_signMessage', ['x'.repeat(1024 * 1024 + 1)], 'Request parameters too large (max 1MB)'],
      ['a missing message', 'xcp_signMessage', [], 'Message is required'],
      ['PSBT params that are not an object', 'xcp_signPsbt', [null], 'PSBT parameters must be an object with hex property'],
      ['a lone fund_policy_offer', 'xcp_signPsbt', [{ hex: VALID_PSBT_HEX, intent: POLICY_OFFER_VECTORS.fund.wpkh.claim }],
        'fund_policy_offer must be requested through xcp_signPsbts'],
      ['signInputs that is not an object', 'xcp_signPsbt', [{ hex: VALID_PSBT_HEX, signInputs: [0] }],
        'signInputs must be an address-to-input-indices object'],
      ['an unsupported sighash', 'xcp_signPsbt', [{ hex: VALID_PSBT_HEX, sighashTypes: [0x02] }],
        'Only SIGHASH_ALL, ALL|ANYONECANPAY, and SINGLE|ANYONECANPAY are supported'],
      ['more sighash entries than inputs', 'xcp_signPsbt', [{
        hex: VALID_PSBT_HEX,
        signInputs: { bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty: [1] },
        sighashTypes: [0x01, 0x01, 0x01],
      }], 'sighashTypes contains more entries than the PSBT has inputs'],
      ['signInputs naming an address outside the wallet', 'xcp_signPsbt', [{
        hex: VALID_PSBT_HEX, signInputs: { '1BoatSLRHtKNngkdXEeobR76b6hrLPUnoP': [1] },
      }], /is not in this wallet/],
      ['a malformed PSBT bundle', 'xcp_signPsbts', [{ requests: [{ hex: VALID_PSBT_HEX }] }],
        'PSBT bundle request 0 requires explicit signInputs'],
      ['a non-string broadcast', 'xcp_broadcastTransaction', [42], 'Signed transaction must be a hex string'],
    ])('surfaces %s as -32602 with its reason', async (_label, method, params, message) => {
      connect();
      const answer = await seen(providerService.handleRequest(origin, method, params));
      expect(answer.code).toBe(-32602);
      if (typeof message === 'string') expect(answer.message).toBe(message);
      else expect(answer.message).toMatch(message);
    });

    describe('site-caused refusals that used to be masked as -32603', () => {
      const seller = '1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7';
      const acceptIntent = { ...MARKETPLACE_EXACT_INTENT, action: 'accept_exact_offer', seller };
      const cpfp = { hex: VALID_PSBT_HEX, signInputs: { [seller]: [0] }, sighashTypes: [0x01], intent: MARKETPLACE_CPFP_INTENT };
      /** A PSBT whose only input carries no prevout, so its amount is not authenticated. */
      const missingPrevoutPsbtHex = () => {
        const source = Transaction.fromPSBT(hex.decode(VALID_PSBT_HEX), { allowUnknownInputs: true, allowUnknownOutputs: true });
        const tx = new Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
        tx.addInput({ txid: new Uint8Array(32).fill(1), index: 0 });
        tx.addOutput(source.getOutput(0));
        return hex.encode(tx.toPSBT());
      };

      it.each<[string, string, () => unknown[], string]>([
        ['a message signer outside the active pair', 'xcp_signMessage',
          () => ['Hello Bitcoin', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'],
          'Specified address is not the active address or its paired sibling'],
        ['an exact-offer PSBT with the wrong transaction header', 'xcp_signPsbt',
          () => [{ hex: V3_PSBT_HEX, signInputs: { [seller]: [0] }, sighashTypes: [0x01], intent: MARKETPLACE_EXACT_INTENT }],
          'exact_offer_v1 requires Bitcoin transaction version 2 with locktime 0'],
        ['a bundle PSBT with the wrong transaction header', 'xcp_signPsbts',
          () => [{ requests: [{ hex: V3_PSBT_HEX, signInputs: { [seller]: [0] }, sighashTypes: [0x01], intent: acceptIntent }, cpfp] }],
          'PSBT bundle request 0: exact_offer_v1 requires Bitcoin transaction version 2 with locktime 0'],
        ['a bundle PSBT without authenticated prevouts', 'xcp_signPsbts',
          () => [{ requests: [{ hex: missingPrevoutPsbtHex(), signInputs: { [seller]: [0] }, sighashTypes: [0x01], intent: acceptIntent }, cpfp] }],
          'PSBT bundle request 0 must be fully funded with authenticated prevouts'],
        ['a Bitcoin payment PSBT without authenticated prevouts', 'xcp_signBitcoinPsbt',
          () => [{ hex: missingPrevoutPsbtHex(), signInputs: { bc1qvux25709r4uw6rzc8wyl7wwecjdhrx085hm5ty: [0] },
            sighashTypes: [0x01], intent: BITCOIN_PAYMENT_INTENT }],
          'Plain Bitcoin payment requests must be fully funded with authenticated prevout amounts before review'],
      ])('surfaces %s as -32602 with its reason', async (_label, method, params, message) => {
        connect();
        const answer = await seen(providerService.handleRequest(origin, method, params()));
        expect(answer).toEqual({ code: -32602, message });
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

      it.each(['xcp_signPsbt', 'xcp_signPsbts'])('surfaces a hardware wallet asked to accept an offer through %s as -32602', async (method) => {
        connect();
        const wallet = vi.mocked(walletService.getWalletService)();
        wallet.getActiveWallet = vi.fn().mockResolvedValue({
          id: 'wallet1', name: 'Trezor', type: 'hardware', addressFormat: 'p2wpkh',
          addresses: [{ address: 'bc1qtest123', path: "m/84'/0'/0'/0/0", pubKey: '02aa', name: 'Address 1' }],
        } as never);
        wallet.getActiveAddress = vi.fn().mockResolvedValue({ address: 'bc1qtest123' } as never);
        const intent = { ...acceptIntent, seller: 'bc1qtest123' };
        const parent = { hex: VALID_PSBT_HEX, signInputs: { bc1qtest123: [1] }, sighashTypes: [0x01, 0x01], intent };
        const params = method === 'xcp_signPsbts'
          ? [{ requests: [parent, { ...cpfp, signInputs: { bc1qtest123: [0] }, intent: { ...MARKETPLACE_CPFP_INTENT, seller: 'bc1qtest123' } }] }]
          : [parent];

        const answer = await seen(providerService.handleRequest(origin, method, params));

        expect(answer.code).toBe(-32602);
        expect(answer.message).toMatch(/^The active wallet cannot accept offers/);
      });
    });

    it('still masks an internal failure', async () => {
      connect();
      vi.mocked(walletService.getWalletService)().getActiveWallet = vi.fn().mockRejectedValue(new Error('wallet storage read failed'));
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signPsbt', [{ hex: VALID_PSBT_HEX }]));
      expect(answer).toEqual({ code: -32603, message: 'Request failed' });
    });

    it.each(['xcp_getAddresses', 'xcp_getBalances', 'xcp_signMessage', 'xcp_signPsbt'])(
      'tells a connected site the wallet is locked (4100) from %s', async (method) => {
        connect();
        vi.mocked(walletService.getWalletService)().getActiveAddress = vi.fn().mockResolvedValue(undefined);
        const params = method === 'xcp_signMessage' ? ['Hello']
          : method === 'xcp_signPsbt' ? [{ hex: VALID_PSBT_HEX }] : [];
        const answer = await seen(providerService.handleRequest(origin, method, params));
        expect(answer).toEqual({ code: 4100, message: 'Wallet is locked or not set up. Unlock XCP Wallet and try again.' });
        expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
      });

    it.each([
      ['not hex', 'zz-not-hex'],
      ['the wrong magic', VALID_PSBT_HEX.replace(/^70736274ff/, '70736274fe')],
      ['junk after the magic', '70736274ff' + '00'.repeat(20)],
    ])('surfaces a PSBT that is %s as -32602 without the parser internals', async (_label, psbtHex) => {
      connect();
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signPsbt', [{ hex: psbtHex }]));
      expect(answer).toEqual({ code: -32602, message: 'PSBT could not be parsed' });
    });

    it('refuses a { hex } that is not a string before the sign-popup limiter or a flow', async () => {
      connect();
      Object.assign(rateLimiter.signPopupRateLimiter, { isAllowed: vi.fn().mockReturnValue(true) });
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signTransaction', [{ hex: 42 }]));
      expect(answer).toEqual({ code: -32602, message: 'Transaction hex must be a string' });
      expect(rateLimiter.signPopupRateLimiter.isAllowed).not.toHaveBeenCalled();
      expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
    });

    it('refuses a bare transaction for a hardware wallet before opening an approval', async () => {
      connect();
      vi.mocked(walletService.getWalletService)().getActiveWallet = vi.fn().mockResolvedValue({
        id: 'trezor', name: 'Trezor', type: 'hardware', addressFormat: 'p2wpkh', addressCount: 1, addresses: [],
      });
      const answer = await seen(providerService.handleRequest(origin, 'xcp_signTransaction', [{ hex: '0200' }]));
      expect(answer).toEqual({
        code: 4200, message: 'The active wallet signs PSBTs only: send this transaction with xcp_signPsbt',
      });
      expect(signFlow.beginSignFlow).not.toHaveBeenCalled();
    });

    it('tells the site the request expired (4001) when nobody unlocks in time', async () => {
      vi.useFakeTimers();
      vi.mocked(walletService.getWalletService)().isKeychainUnlocked = vi.fn().mockResolvedValue(false);
      const answer = seen(providerService.handleRequest(origin, 'xcp_requestAccounts', []));
      await vi.waitFor(() => expect(chrome.windows.onRemoved.addListener).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(await answer).toEqual({ code: 4001, message: 'Unlock timeout - please try again' });
    });

    it('tells the site the request expired (4001) when a signing approval times out', async () => {
      vi.useFakeTimers();
      connect();
      const answer = seen(providerService.handleRequest(origin, 'xcp_signMessage', ['Hello']));
      await vi.waitFor(() => expect(signFlow.beginSignFlow).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(signFlow.SIGN_FLOW_TTL_MS + 1);
      expect(await answer).toEqual({ code: 4001, message: 'Sign message request timeout' });
    });
  });

  describe('closing the window a connect request opened', () => {
    const origin = 'https://test.com';
    const onRemoved = () => vi.mocked(chrome.windows.onRemoved);
    const closeWindow = (windowId: number) => {
      for (const [listener] of onRemoved().addListener.mock.calls) (listener as (id: number) => void)(windowId);
    };

    it('rejects a locked connect with 4001 as soon as the unlock window closes', async () => {
      const wallet = vi.mocked(walletService.getWalletService)();
      wallet.isKeychainUnlocked = vi.fn().mockResolvedValue(false);
      (chrome.windows.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 77 });
      const pending = providerService.handleRequest(origin, 'xcp_requestAccounts', []);
      const settled = vi.fn();
      pending.then(settled, settled);
      await vi.waitFor(() => expect(onRemoved().addListener).toHaveBeenCalledTimes(1));

      closeWindow(78); // another window
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).not.toHaveBeenCalled();

      closeWindow(77);
      const error = await pending.catch((e: unknown) => e);
      expect(classifyProviderError(error)).toEqual({ code: 4001, message: 'User closed the unlock window' });
      const [listener] = onRemoved().addListener.mock.calls[0]!;
      expect(onRemoved().removeListener).toHaveBeenCalledWith(listener);

      // A later unlock no longer continues the abandoned request.
      wallet.isKeychainUnlocked = vi.fn().mockResolvedValue(true);
      eventEmitterService.emit('wallet-unlocked', {});
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(vi.mocked(connectionService.getConnectionService)().connect).not.toHaveBeenCalled();
    });

    it('stops watching the unlock window once the wallet is unlocked', async () => {
      const wallet = vi.mocked(walletService.getWalletService)();
      wallet.isKeychainUnlocked = vi.fn().mockResolvedValue(false);
      (chrome.windows.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 77 });
      const pending = providerService.handleRequest(origin, 'xcp_requestAccounts', []);
      await vi.waitFor(() => expect(onRemoved().addListener).toHaveBeenCalledTimes(1));
      wallet.isKeychainUnlocked = vi.fn().mockResolvedValue(true);
      eventEmitterService.emit('wallet-unlocked', {});
      await pending.catch(() => { /* how the connection ends is covered above; the watch is what matters */ });
      const [listener] = onRemoved().addListener.mock.calls[0]!;
      expect(onRemoved().removeListener).toHaveBeenCalledWith(listener);
    });

    it('rejects a connect waiting on wallet setup with 4001 when the setup window closes', async () => {
      // No wallet when the connect limit is checked, nor when the request is handled.
      vi.mocked(keychainExists).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      (chrome.windows.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 55 });
      const pending = providerService.handleRequest(origin, 'xcp_requestAccounts', []);
      await vi.waitFor(() => expect(onRemoved().addListener).toHaveBeenCalledTimes(1));
      closeWindow(55);
      const error = await pending.catch((e: unknown) => e);
      expect(classifyProviderError(error)).toEqual({ code: 4001, message: 'User closed the wallet setup window' });
      const [listener] = onRemoved().addListener.mock.calls[0]!;
      expect(onRemoved().removeListener).toHaveBeenCalledWith(listener);
    });
  });
});
