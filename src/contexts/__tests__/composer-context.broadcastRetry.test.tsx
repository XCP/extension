import { act, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeAddressFromScript } from '@/core/bitcoin/address';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import type { ApiResponse } from '@/core/counterparty/compose';
import { clearReplayPreventionData } from '@/platform/replayPrevention';
import { ComposerProvider } from '../composer-context';
import { useComposer } from '../composer-context-object';

// The same plain BTC spend the main composer tests use: one 100,000 sat input, one 95,160 sat
// output to OWN_ADDRESS. Its exact bytes are irrelevant here because the hunt itself is stubbed.
const VALID_BTC_ONLY_TX =
  '0200000001' + '0'.repeat(64) + '00000000' + '00' + 'ffffffff'
  + '01' + '98730100000000001976a9145c333992ab554e7573df3d2a412df750a60d1f5b88ac' + '00000000';
const OWN_ADDRESS = decodeAddressFromScript('76a9145c333992ab554e7573df3d2a412df750a60d1f5b88ac')!;

let zeldHuntSeconds = 0;
let addressFormat: AddressFormat = AddressFormat.P2WPKH;
const signTransaction = vi.fn();
const broadcastTransaction = vi.fn();
const getPrivateKey = vi.fn();

vi.mock('@/contexts/wallet-context', () => ({
  useWallet: () => ({
    activeAddress: { address: OWN_ADDRESS },
    activeWallet: { id: 'test-wallet', addressFormat, type: 'mnemonic' },
    signTransaction,
    broadcastTransaction,
    getPrivateKey,
    wallets: [],
    authState: 'UNLOCKED',
    keychainLocked: false,
  }),
}));

vi.mock('@/core/counterparty/api', () => ({
  fetchAssetDetails: vi.fn().mockResolvedValue(null),
  fetchOrderMatch: vi.fn().mockResolvedValue(null),
}));

// Fee verification resolves input values itself, so every compose consults this resolver.
vi.mock('@/core/counterparty/transaction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/counterparty/transaction')>()),
  fetchInputValues: vi.fn(async (inputs: Array<{ txid: string; vout: number }>) =>
    new Map(inputs.map((input) => [`${input.txid}:${input.vout}`, 100_000]))),
}));

vi.mock('@/contexts/settings-context', () => ({
  useSettings: () => ({ settings: { showHelpText: true, zeldHuntSeconds } }),
}));

vi.mock('@/contexts/loading-context', () => ({
  useLoading: () => ({ showLoading: vi.fn(), hideLoading: vi.fn() }),
}));

vi.mock('@/contexts/header-context', () => ({
  useHeader: () => ({ setHeaderProps: vi.fn(), clearBalances: vi.fn() }),
}));

const huntZeldForCompose = vi.fn();
vi.mock('@/core/zeld/composeHunt', () => ({
  huntZeldForCompose: (...args: unknown[]) => huntZeldForCompose(...args),
}));

function composeResponse(): ApiResponse {
  return {
    result: {
      rawtransaction: VALID_BTC_ONLY_TX,
      btc_in: 100000,
      btc_out: 95160,
      btc_change: 0,
      btc_fee: 4840,
      data: '',
      lock_scripts: [],
      inputs_values: [100000],
      signed_tx_estimated_size: { vsize: 110, adjusted_vsize: 110, sigops_count: 1 },
      psbt: 'psbt',
      params: {
        source: OWN_ADDRESS,
        destination: OWN_ADDRESS,
        asset: 'BTC',
        quantity: 95160,
        memo: null,
        memo_is_hex: false,
        use_enhanced_send: false,
        no_dispense: false,
        skip_validation: false,
        asset_info: { asset_longname: null, description: '', issuer: '', divisible: true, locked: false, owner: '' },
        quantity_normalized: '0.00095160',
      },
      name: 'send',
    },
  };
}

function renderComposer(composeApi: (data: unknown) => Promise<ApiResponse>) {
  return renderHook(() => useComposer(), {
    wrapper: ({ children }) => (
      <MemoryRouter>
        <ComposerProvider composeApi={composeApi} initialTitle="Test" composeType="move">
          {children}
        </ComposerProvider>
      </MemoryRouter>
    ),
  });
}

function moveForm(): FormData {
  const form = new FormData();
  form.set('sourceUtxo', `${'0'.repeat(64)}:0`);
  return form;
}

/**
 * A broadcast the node refused must not leave the composer's double-submit record pending, or the
 * same transaction is refused as a replay for five minutes although nothing went out.
 */
describe('retrying a failed broadcast from the composer', () => {
  beforeEach(() => {
    clearReplayPreventionData();
    huntZeldForCompose.mockReset();
    signTransaction.mockReset().mockResolvedValue(VALID_BTC_ONLY_TX);
    broadcastTransaction.mockReset();
    getPrivateKey.mockReset();
  });

  it('lets the same transaction be broadcast again after the first attempt failed', async () => {
    broadcastTransaction
      .mockRejectedValueOnce(new Error('Broadcast failed: network unreachable'))
      .mockResolvedValueOnce({ txid: 'b'.repeat(64) });
    const { result } = renderComposer(vi.fn().mockResolvedValue(composeResponse()));
    await act(async () => { await result.current.composeTransaction(moveForm()); });
    await waitFor(() => expect(result.current.state.step).toBe('review'));

    await act(async () => { await result.current.signAndBroadcast().catch(() => {}); });
    expect(broadcastTransaction).toHaveBeenCalledTimes(1);

    await act(async () => { await result.current.signAndBroadcast().catch(() => {}); });
    expect(broadcastTransaction).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.state.step).toBe('success'));
  });

  it('still refuses an immediate resubmit of a transaction that went out', async () => {
    broadcastTransaction.mockResolvedValue({ txid: 'c'.repeat(64) });
    const { result } = renderComposer(vi.fn().mockResolvedValue(composeResponse()));
    await act(async () => { await result.current.composeTransaction(moveForm()); });
    await waitFor(() => expect(result.current.state.step).toBe('review'));
    await act(async () => { await result.current.signAndBroadcast().catch(() => {}); });
    expect(broadcastTransaction).toHaveBeenCalledTimes(1);

    await act(async () => { await result.current.composeTransaction(moveForm()); });
    await waitFor(() => expect(result.current.state.step).toBe('review'));
    await act(async () => { await result.current.signAndBroadcast().catch(() => {}); });
    expect(broadcastTransaction).toHaveBeenCalledTimes(1);
  });
});
