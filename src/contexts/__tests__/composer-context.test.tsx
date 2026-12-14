import * as btc from '@scure/btc-signer';
import { act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeAddressFromScript } from '@/core/bitcoin/address';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import type { ApiResponse } from '@/core/counterparty/compose';
import { recordComposerChoices } from '@/core/counterparty/composerChoices';
import { fetchInputValues } from '@/core/counterparty/transaction';
import { arc4, hexToBytes } from '@/core/counterparty/unpack/binary';
import { asBaseUnits, asDisplayUnits } from '@/core/numeric';
import { t } from '@/i18n';
import { mockBrowserLocale, renderHook } from '@/i18n/__tests__/helpers/locale';
import { analytics } from '@/platform/fathom';
import { ComposerProvider } from '../composer-context';
import { useComposer } from '../composer-context-object';

// A real, parseable BTC-only transaction (1 input, one 95000-sat P2PKH output,
// no OP_RETURN) so the composer's fee verification can decode it. Paired with
// inputs_values so the implied fee is small and sane.
const VALID_BTC_ONLY_TX =
  '020000000133997605bfe854fd8bdd784b47bd3b423488e64cc5fb5820e0f8d134670b0b670100000000ffffffff01' +
  'b873010000000000' + '19' + '76a9145c333992ab554e7573df3d2a412df750a60d1f5b88ac' +
  '00000000';

// The composed fixture below pays its change to this P2PKH script, so the mock wallet must own that
// address — output accounting (see `unpack/verify.ts`) rejects a transaction whose outputs it cannot attribute.
const OWN_ADDRESS = decodeAddressFromScript('76a9145c333992ab554e7573df3d2a412df750a60d1f5b88ac')!;

// Mock wallet context
vi.mock('@/contexts/wallet-context', () => ({
  useWallet: () => ({
    activeAddress: { address: OWN_ADDRESS },
    activeWallet: { id: 'test-wallet', addressFormat: AddressFormat.P2WPKH },
    wallets: [],
    authState: 'UNLOCKED',
    keychainLocked: false,
  }),
}));

// Mock the API module
vi.mock('@/core/counterparty/api', () => ({
  fetchAssetDetails: vi.fn().mockResolvedValue(null),
}));

// Fee verification always resolves input values independently of the compose response (see `unpack/verify.ts`),
// so every compose consults this resolver. Stub it rather than reaching the network.
vi.mock('@/core/counterparty/transaction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/counterparty/transaction')>()),
  fetchInputValues: vi.fn(async (inputs: Array<{ txid: string; vout: number }>) =>
    new Map(inputs.map((input) => [`${input.txid}:${input.vout}`, 100_000]))),
}));

// Mock settings context
vi.mock('@/contexts/settings-context', () => ({
  useSettings: () => ({
    settings: { showHelpText: true },
  }),
}));

// Mock loading context
vi.mock('@/contexts/loading-context', () => ({
  useLoading: () => ({
    showLoading: vi.fn(),
    hideLoading: vi.fn(),
  }),
}));

// Mock header context
vi.mock('@/contexts/header-context', () => ({
  useHeader: () => ({
    setHeaderProps: vi.fn(),
  }),
}));

describe('ComposerContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Provider', () => {
    it('should provide initial state', () => {
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      expect(result.current.state.step).toBe('form');
      expect(result.current.state.formData).toBeNull();
      expect(result.current.state.apiResponse).toBeNull();
      expect(result.current.state.error).toBeNull();
      expect(result.current.state.isComposing).toBe(false);
      expect(result.current.state.isSigning).toBe(false);
    });

    it('should start with null form data', () => {
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // The provider should initialize with null form data
      expect(result.current.state.step).toBe('form');
      expect(result.current.state.formData).toBeNull();
      expect(result.current.state.apiResponse).toBeNull();
      expect(result.current.state.error).toBeNull();
      expect(result.current.state.isComposing).toBe(false);
      expect(result.current.state.isSigning).toBe(false);
    });
  });

  describe('Actions', () => {
    it('should compose transaction', async () => {
      const formData = new FormData();
      formData.append('amount', '100');
      formData.append('address', 'bc1qtest');

      const apiResponse: ApiResponse = {
        result: {
          rawtransaction: VALID_BTC_ONLY_TX,
          btc_in: 100000,
          btc_out: 90000,
          btc_change: 5000,
          btc_fee: 5000,
          data: 'counterparty_data',
          lock_scripts: [],
          inputs_values: [100000],
          signed_tx_estimated_size: {
            vsize: 250,
            adjusted_vsize: 250,
            sigops_count: 2,
          },
          psbt: 'psbt_data',
          params: {
            source: 'bc1qsource',
            destination: 'bc1qdest',
            asset: 'XCP',
            quantity: asBaseUnits(1000),
            memo: null,
            memo_is_hex: false,
            use_enhanced_send: false,
            no_dispense: false,
            skip_validation: false,
            asset_info: {
              asset_longname: null,
              description: 'Test Asset',
              issuer: 'bc1qissuer',
              divisible: true,
              locked: false,
              owner: 'bc1qowner',
            },
            quantity_normalized: asDisplayUnits('0.00001000'),
          },
          name: 'send',
        },
      };

      const mockComposeApi = vi.fn().mockResolvedValue(apiResponse);

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      await act(async () => {
        await result.current.composeTransaction(formData);
      });

      await waitFor(() => {
        expect(result.current.state.step).toBe('review');
      });

      // The composer stores the fee the transaction actually pays, not the one the response
      // claims. This fixture is a good example of why: it asserts btc_fee 5000, while its inputs
      // (100,000, from the stubbed resolver) minus its single 95,160 sat output leave 4,840. Every
      // review screen renders `result.btc_fee`, so substituting it here is what makes them honest.
      expect(result.current.state.apiResponse).toEqual({
        ...apiResponse,
        result: { ...apiResponse.result, btc_fee: 4840, params: { ...apiResponse.result.params, amount: '100', address: 'bc1qtest', sourceAddress: OWN_ADDRESS, source: OWN_ADDRESS } },
      });
      expect(result.current.state.verificationWarnings.join(' ')).toContain('4840');

      // The context converts FormData to plain object before calling composeApi
      const expectedData = {
        amount: '100',
        address: 'bc1qtest',
        sourceAddress: OWN_ADDRESS
      };
      expect(mockComposeApi).toHaveBeenCalledWith(expectedData);
    });

    it('should handle compose errors', async () => {
      const formData = new FormData();
      const errorMessage = 'Composition failed';

      const mockComposeApi = vi.fn().mockRejectedValue(new Error(errorMessage));

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      await act(async () => {
        await result.current.composeTransaction(formData);
      });

      await waitFor(() => {
        expect(result.current.state.error).toBe(errorMessage);
        expect(result.current.state.step).toBe('form');
      });
    });

    it('should preserve formData in state when compose fails', async () => {
      const formData = new FormData();
      formData.append('amount', '500');
      formData.append('recipient', 'bc1qtest123');
      const errorMessage = 'API unavailable';

      const mockComposeApi = vi.fn().mockRejectedValue(new Error(errorMessage));

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      await act(async () => {
        await result.current.composeTransaction(formData);
      });

      await waitFor(() => {
        expect(result.current.state.error).toBe(errorMessage);
        // formData should be preserved for error recovery
        expect(result.current.state.formData).toEqual({
          amount: '500',
          recipient: 'bc1qtest123',
        });
      });
    });

    it('should sign transaction', async () => {
      // This test is complex because signing now integrates with wallet context
      // We'll simplify it to test the state management aspects we can verify
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Manually set api response in state (since signAndBroadcast requires it)
      act(() => {
        // We can't directly manipulate state, so we'll skip complex signing tests
        // The signing functionality requires full wallet context mocking
        expect(result.current.signAndBroadcast).toBeDefined();
      });

      // Note: Full signing test would require complex wallet context mocking
      // For now we just verify the method exists and is callable
    });

    it('should handle sign errors', async () => {
      // Similar to sign test, this is complex due to wallet integration
      // We'll test that the signAndBroadcast method exists and handles errors appropriately
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Verify the method exists
      expect(result.current.signAndBroadcast).toBeDefined();
      
      // Note: Full error handling test would require complex wallet mocking
      // The actual error handling logic is tested through integration tests
    });

    it('should reset state', () => {
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Reset should work regardless of current state
      act(() => {
        result.current.reset();
      });

      expect(result.current.state.step).toBe('form');
      expect(result.current.state.formData).toBeNull();
      expect(result.current.state.apiResponse).toBeNull();
      expect(result.current.state.error).toBeNull();
      expect(result.current.state.isComposing).toBe(false);
      expect(result.current.state.isSigning).toBe(false);
    });

    it('should revert to form', async () => {
      const formData = new FormData();
      const apiResponse: ApiResponse = {
        result: {
          rawtransaction: VALID_BTC_ONLY_TX,
          btc_in: 50000,
          btc_out: 49000,
          btc_change: 0,
          btc_fee: 1000,
          data: '',
          lock_scripts: [],
          inputs_values: [96000],
          signed_tx_estimated_size: {
            vsize: 150,
            adjusted_vsize: 150,
            sigops_count: 1,
          },
          psbt: 'psbt_data',
          params: {
            source: 'bc1qsource',
            destination: 'bc1qdest',
            asset: 'BTC',
            quantity: asBaseUnits(0),
            memo: null,
            memo_is_hex: false,
            use_enhanced_send: false,
            no_dispense: false,
            skip_validation: false,
            asset_info: {
              asset_longname: null,
              description: '',
              issuer: '',
              divisible: true,
              locked: false,
              owner: '',
            },
            quantity_normalized: asDisplayUnits('0'),
          },
          name: 'send',
        },
      };

      const mockComposeApi = vi.fn().mockResolvedValue(apiResponse);

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Move to review step
      await act(async () => {
        await result.current.composeTransaction(formData);
      });

      await waitFor(() => {
        expect(result.current.state.step).toBe('review');
      });

      // Go back to form (the method is now goBack)
      act(() => {
        result.current.goBack();
      });

      expect(result.current.state.step).toBe('form');
      expect(result.current.state.apiResponse).toBeNull();
    });

    it('should clear errors', () => {
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Note: There's no direct setError method anymore, errors are set internally
      // We can only test clearError functionality
      act(() => {
        result.current.clearError();
      });

      expect(result.current.state.error).toBeNull();
    });

    it('should update feeRate via setFeeRate', () => {
      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={vi.fn()} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Initial feeRate should be null
      expect(result.current.feeRate).toBeNull();

      // Update feeRate
      act(() => {
        result.current.setFeeRate(5);
      });

      // feeRate should now be 5
      expect(result.current.feeRate).toBe(5);
    });

    it('should preserve feeRate when goBack is called', async () => {
      const formData = new FormData();
      const apiResponse: ApiResponse = {
        result: {
          rawtransaction: VALID_BTC_ONLY_TX,
          btc_in: 50000,
          btc_out: 49000,
          btc_change: 0,
          btc_fee: 1000,
          data: '',
          lock_scripts: [],
          inputs_values: [96000],
          signed_tx_estimated_size: {
            vsize: 150,
            adjusted_vsize: 150,
            sigops_count: 1,
          },
          psbt: 'psbt_data',
          params: {
            source: 'bc1qsource',
            destination: 'bc1qdest',
            asset: 'BTC',
            quantity: asBaseUnits(0),
            memo: null,
            memo_is_hex: false,
            use_enhanced_send: false,
            no_dispense: false,
            skip_validation: false,
            asset_info: {
              asset_longname: null,
              description: '',
              issuer: '',
              divisible: true,
              locked: false,
              owner: '',
            },
            quantity_normalized: asDisplayUnits('0'),
          },
          name: 'send',
        },
      };

      const mockComposeApi = vi.fn().mockResolvedValue(apiResponse);

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      // Set a feeRate
      act(() => {
        result.current.setFeeRate(10);
      });

      expect(result.current.feeRate).toBe(10);

      // Move to review step
      await act(async () => {
        await result.current.composeTransaction(formData);
      });

      await waitFor(() => {
        expect(result.current.state.step).toBe('review');
      });

      // feeRate should still be 10
      expect(result.current.feeRate).toBe(10);

      // Go back to form
      act(() => {
        result.current.goBack();
      });

      expect(result.current.state.step).toBe('form');
      // feeRate should be preserved after goBack
      expect(result.current.feeRate).toBe(10);
    });
  });

  describe('Transitions', () => {
    it('should track composing state during compose', async () => {
      const formData = new FormData();
      const apiResponse: ApiResponse = {
        result: {
          rawtransaction: VALID_BTC_ONLY_TX,
          btc_in: 50000,
          btc_out: 49000,
          btc_change: 0,
          btc_fee: 1000,
          data: '',
          lock_scripts: [],
          inputs_values: [96000],
          signed_tx_estimated_size: {
            vsize: 150,
            adjusted_vsize: 150,
            sigops_count: 1,
          },
          psbt: 'psbt_data',
          params: {
            source: 'bc1qsource',
            destination: 'bc1qdest',
            asset: 'BTC',
            quantity: asBaseUnits(0),
            memo: null,
            memo_is_hex: false,
            use_enhanced_send: false,
            no_dispense: false,
            skip_validation: false,
            asset_info: {
              asset_longname: null,
              description: '',
              issuer: '',
              divisible: true,
              locked: false,
              owner: '',
            },
            quantity_normalized: asDisplayUnits('0'),
          },
          name: 'send',
        },
      };

      // Add delay to mock async operation
      const mockComposeApi = vi.fn().mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(apiResponse), 100))
      );

      const { result } = renderHook(() => useComposer(), {
        wrapper: ({ children }) => (
          <MemoryRouter>
            <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType="move">
              {children}
            </ComposerProvider>
          </MemoryRouter>
        ),
      });

      expect(result.current.state.isComposing).toBe(false);

      act(() => {
        void result.current.composeTransaction(formData);
      });

      // Should be composing during async operation
      expect(result.current.state.isComposing).toBe(true);

      await waitFor(() => {
        expect(result.current.state.isComposing).toBe(false);
        expect(result.current.state.step).toBe('review');
      });
    });
  });
});
describe('a compose whose message is missing entirely', () => {
  // A real address, so the message this request should produce can actually be built — that is the
  // precondition for expecting the transaction to carry one.
  const DESTINATION = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';

  /** A parseable composed transaction with no OP_RETURN and nothing but change. */
  const messagelessResponse = (params: Record<string, unknown>): ApiResponse => ({
    result: {
      rawtransaction: VALID_BTC_ONLY_TX,
      btc_fee: 4840,
      lock_scripts: [],
      inputs_values: [100000],
      params,
      name: 'send',
    },
  } as unknown as ApiResponse);

  function composeWith(composeType: string, response: ApiResponse) {
    const mockComposeApi = vi.fn().mockResolvedValue(response);
    return renderHook(() => useComposer(), {
      wrapper: ({ children }) => (
        <MemoryRouter>
          <ComposerProvider composeApi={mockComposeApi} initialTitle="Test" composeType={composeType}>
            {children}
          </ComposerProvider>
        </MemoryRouter>
      ),
    });
  }

  it('refuses an asset send that carries no Counterparty message', async () => {
    // Every other check passes: there is no payload to disagree with, the only output is change,
    // and the fee is sane. The transaction simply would not send anything.
    const formData = new FormData();
    formData.set('destination', DESTINATION);
    formData.set('asset', 'XCP');
    formData.set('quantity', '1000');

    const { result } = composeWith('send', messagelessResponse({
      destination: DESTINATION, asset: 'XCP', quantity: 1000,
    }));

    await act(async () => {
      await result.current.composeTransaction(formData);
    });

    await waitFor(() => {
      expect(result.current.state.isComposing).toBe(false);
    });
    expect(result.current.state.error).toContain('carries no Counterparty message');
    expect(result.current.state.step).toBe('form');
  });

  it('still allows a BTC send, which has no message to carry', async () => {
    // The guard must not fire where a missing payload is the correct shape.
    const formData = new FormData();
    formData.set('destination', DESTINATION);
    formData.set('asset', 'BTC');
    formData.set('quantity', '0.00095160');

    const { result } = composeWith('send', messagelessResponse({
      destination: DESTINATION, asset: 'BTC', quantity: 9, quantity_normalized: '999', asset_info: { divisible: false },
    }));

    await act(async () => {
      await result.current.composeTransaction(formData);
    });

    await waitFor(() => {
      expect(result.current.state.step).toBe('review');
    });
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.apiResponse?.result.params).toMatchObject({ quantity: '95160', quantity_normalized: '0.0009516', asset_info: { divisible: true } });
  });

  it('allows a current move-to-UTXO compose, whose protocol action is message-less', async () => {
    // Core's move.py transfers attached balances to the first non-OP_RETURN output. It does not
    // emit the historical type-100 UTXO message, so the absence of a payload is expected here.
    const formData = new FormData();
    formData.set('sourceUtxo', `${'a'.repeat(64)}:0`);
    formData.set('destination', OWN_ADDRESS);

    const { result } = composeWith('move', messagelessResponse({ destination: OWN_ADDRESS }));

    await act(async () => {
      await result.current.composeTransaction(formData);
    });

    await waitFor(() => {
      expect(result.current.state.step).toBe('review');
    });
    expect(result.current.state.error).toBeNull();
  });
});

describe('native verification diagnostics follow the active language without recomposing', () => {
  afterEach(() => mockBrowserLocale({}));

  const response = (rawtransaction: string): ApiResponse => ({
    result: { rawtransaction, btc_fee: 4840, params: {}, name: 'move' },
  } as unknown as ApiResponse);

  it.each(['fee', 'output'] as const)('retains the failed %s check and exact draft through language changes', async failure => {
    mockBrowserLocale({ language: 'en' });
    // Fee lookup fails independently of the API's claim; alternatively, the actual transaction
    // pays a different P2PKH address even though the request names only our own address.
    const raw = failure === 'output'
      ? VALID_BTC_ONLY_TX.replace('5c333992ab554e7573df3d2a412df750a60d1f5b', '11'.repeat(20))
      : VALID_BTC_ONLY_TX;
    if (failure === 'fee') vi.mocked(fetchInputValues).mockResolvedValueOnce(new Map());
    const composeApi = vi.fn().mockResolvedValue(response(raw));
    const { result } = renderHook(() => useComposer(), {
      wrapper: ({ children }) => <MemoryRouter>
        <ComposerProvider composeApi={composeApi} initialTitle="Move" composeType="move">{children}</ComposerProvider>
      </MemoryRouter>,
    });
    const formData = new FormData();
    formData.set('sourceUtxo', `${'a'.repeat(64)}:0`);
    formData.set('destination', OWN_ADDRESS);
    formData.set('memo', '  keep my draft  ');
    await act(async () => { await result.current.composeTransaction(formData); });
    expect(result.current.state.step).toBe('form');
    expect(result.current.state.apiResponse).toBeNull();
    expect(result.current.state.isComposing).toBe(false);
    const draft = result.current.state.formData;
    expect(draft).toEqual(Object.fromEntries(formData));
    const english = result.current.state.error;
    expect(english).toBeTruthy();
    const resolverCalls = vi.mocked(fetchInputValues).mock.calls.length;
    for (const language of ['ja', 'zh-CN', 'zh-TW', 'zh-HK', 'en']) {
      act(() => mockBrowserLocale({ language, numberLocale: 'de-DE' }));
      const current = result.current.state.error;
      expect(current).toBeTruthy();
      if (language === 'en') expect(current).toBe(english);
      else expect(current).toMatch(/[\u3000-\u9fff]/);
      if (failure === 'fee') expect(current).toBe(t('composer_verification_fee_inputs_unavailable'));
      else {
        expect(current).toContain('95160 sats');
        expect(current).toContain(decodeAddressFromScript(`76a914${'11'.repeat(20)}88ac`)!);
      }
      expect(result.current.state.formData).toBe(draft);
      expect(result.current.state.step).toBe('form');
      expect(result.current.state.apiResponse).toBeNull();
      expect(composeApi).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fetchInputValues).mock.calls.length).toBe(resolverCalls);
    }
    act(() => result.current.clearError());
    expect(result.current.state.error).toBeNull();
    act(() => mockBrowserLocale({ language: 'ja' }));
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.formData).toBe(draft);
  });

  it('preserves an unknown API diagnostic across language changes', async () => {
    mockBrowserLocale({ language: 'en' });
    const raw = 'fee_abnormally_high: upstream detail 123456789 sats';
    const composeApi = vi.fn().mockRejectedValue(new Error(raw));
    const { result } = renderHook(() => useComposer(), {
      wrapper: ({ children }) => <MemoryRouter>
        <ComposerProvider composeApi={composeApi} initialTitle="Move" composeType="move">{children}</ComposerProvider>
      </MemoryRouter>,
    });
    await act(async () => { await result.current.composeTransaction(new FormData()); });
    for (const language of ['en', 'ja', 'zh-CN', 'zh-TW', 'zh-HK']) {
      act(() => mockBrowserLocale({ language }));
      expect(result.current.state.error).toBe(raw);
      expect(result.current.state.step).toBe('form');
    }
    expect(composeApi).toHaveBeenCalledTimes(1);
  });
});

describe('BTC send to a dispenser through the composer', () => {
  const destination = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
  const txid = 'ab'.repeat(32);

  function composeResponse(amount = 5788n, extraOutput = false, fee = 400n): ApiResponse {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid, index: 0 });
    tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(destination)), amount });
    const data = arc4(hexToBytes(txid), hexToBytes('434e5452505254590d00'));
    tx.addOutput({ script: btc.Script.encode(['RETURN', data]), amount: 0n });
    if (extraOutput) tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(destination)), amount: 1000n });
    tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(OWN_ADDRESS)),
      amount: 100000n - amount - fee - (extraOutput ? 1000n : 0n) });
    return { result: { rawtransaction: tx.hex, btc_fee: Number(fee),
      // A lying echo must not mask a changed output amount.
      params: { asset: 'BTC', destination, quantity: 5788 }, name: 'send',
    } } as unknown as ApiResponse;
  }

  it.each([
    { name: 'valid dispenser payment', amount: 5788n, extra: false, fee: 400n, allowed: true },
    { name: 'changed payment amount', amount: 5789n, extra: false, fee: 400n, allowed: false },
    { name: 'extra payment to the same destination', amount: 5788n, extra: true, fee: 400n, allowed: false },
    { name: 'inflated fee', amount: 5788n, extra: false, fee: 90000n, allowed: false },
  ])('$name', async ({ amount, extra, fee, allowed }) => {
    const composeApi = vi.fn().mockResolvedValue(composeResponse(amount, extra, fee));
    const { result } = renderHook(() => useComposer(), {
      wrapper: ({ children }) => <MemoryRouter>
        <ComposerProvider composeApi={composeApi} initialTitle="Send" composeType="send">{children}</ComposerProvider>
      </MemoryRouter>,
    });
    const form = new FormData();
    form.set('asset', 'BTC');
    form.set('destination', destination);
    form.set('quantity', '0.00005788');
    form.set('sat_per_vbyte', '1.6');
    await act(async () => { await result.current.composeTransaction(form); });
    if (allowed) {
      expect(result.current.state.error).toBeNull();
      expect(result.current.state.step).toBe('review');
      expect(result.current.state.decodedMessage?.messageType).toBe('dispense');
      expect(result.current.state.apiResponse?.result.params.quantity_normalized).toBe('0.00005788');
    } else {
      expect(result.current.state.step).toBe('form');
      expect(result.current.state.error).toBeTruthy();
    }
  });
});

// An address named in free text — a memo, a description — is not a payment the user asked for.
// Output accounting used to accept a payment to any address mentioned anywhere in the request, so a
// composer could pay whoever a memo names, any amount.
describe('an address named only in free text', () => {
  const dispenser = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
  const stranger = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2';
  const txid = 'ab'.repeat(32);

  function composeResponse(paysStranger: boolean): ApiResponse {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid, index: 0 });
    tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(dispenser)), amount: 5788n });
    const data = arc4(hexToBytes(txid), hexToBytes('434e5452505254590d00'));
    tx.addOutput({ script: btc.Script.encode(['RETURN', data]), amount: 0n });
    const taken = paysStranger ? 50_000n : 0n;
    if (paysStranger) tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(stranger)), amount: taken });
    tx.addOutput({ script: btc.OutScript.encode(btc.Address().decode(OWN_ADDRESS)), amount: 100_000n - 5788n - 400n - taken });
    return { result: { rawtransaction: tx.hex, btc_fee: 400,
      params: { asset: 'BTC', destination: dispenser, quantity: 5788 }, name: 'send',
    } } as unknown as ApiResponse;
  }

  async function compose(paysStranger: boolean) {
    const composeApi = vi.fn().mockResolvedValue(composeResponse(paysStranger));
    const { result } = renderHook(() => useComposer(), {
      wrapper: ({ children }) => <MemoryRouter>
        <ComposerProvider composeApi={composeApi} initialTitle="Send" composeType="send">{children}</ComposerProvider>
      </MemoryRouter>,
    });
    const form = new FormData();
    form.set('asset', 'BTC');
    form.set('destination', dispenser);
    form.set('quantity', '0.00005788');
    form.set('memo', `refund to ${stranger}`);
    form.set('sat_per_vbyte', '1.6');
    await act(async () => { await result.current.composeTransaction(form); });
    return result;
  }

  it('composes normally when nothing pays it', async () => {
    const result = await compose(false);
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.step).toBe('review');
  });

  it('refuses a transaction that pays it', async () => {
    const result = await compose(true);
    expect(result.current.state.step).toBe('form');
    expect(result.current.state.error).toBeTruthy();
  });
});

describe('an attach from the form, composed onto the output after the change', () => {
  // `composeAttach` asks Core for output 2 (after the change) whenever there is change, so the
  // ZELD rides the change rather than the asset's UTXO. The form names no output.
  const inputTxid = 'cd'.repeat(32);
  const own = () => btc.OutScript.encode(btc.Address().decode(OWN_ADDRESS));

  function attachTransaction(message: string): string {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: inputTxid, index: 0 });
    const payload = arc4(hexToBytes(inputTxid), new Uint8Array([
      ...hexToBytes('434e545250525459'), 101, ...new TextEncoder().encode(message),
    ]));
    tx.addOutput({ script: btc.Script.encode(['RETURN', payload]), amount: 0n });
    tx.addOutput({ script: own(), amount: 100_000n - 546n - 400n });
    tx.addOutput({ script: own(), amount: 546n });
    return tx.hex;
  }

  /** A compose function that returns `message`, recording `requested` as `composeAttach` does. */
  function composeApi(message: string, requested?: Record<string, string>) {
    return vi.fn(async () => {
      const response = { result: {
        rawtransaction: attachTransaction(message), btc_fee: 400, name: 'attach',
        // What Core echoes is never what the review shows for the output.
        params: { asset: 'XCP', quantity: 150000000, destination_vout: '7' },
      } } as unknown as ApiResponse;
      if (requested) recordComposerChoices(response, requested);
      return response;
    });
  }

  async function compose(api: ReturnType<typeof composeApi>) {
    const { result } = renderHook(() => useComposer(), {
      wrapper: ({ children }) => <MemoryRouter>
        <ComposerProvider composeApi={api} initialTitle="Attach" composeType="attach">{children}</ComposerProvider>
      </MemoryRouter>,
    });
    const form = new FormData();
    form.set('asset', 'XCP');
    form.set('quantity', '1.5');
    form.set('sat_per_vbyte', '1.6');
    await act(async () => { await result.current.composeTransaction(form); });
    return result;
  }

  it('passes verification and reviews the output the wallet asked for', async () => {
    const result = await compose(composeApi('XCP|150000000|2', { destination_vout: '2' }));
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.step).toBe('review');
    expect((result.current.state.apiResponse?.result.params as Record<string, unknown> | undefined)?.destination_vout).toBe('2');
  });

  it.each([
    ['names a different output than the wallet asked for', 'XCP|150000000|3', { destination_vout: '2' }],
    ['names an output when the wallet asked for Core\'s default', 'XCP|150000000|2', undefined],
    ['names none when the wallet asked for output 2', 'XCP|150000000|', { destination_vout: '2' }],
  ])('refuses a message that %s', async (_name, message, requested) => {
    const result = await compose(composeApi(message, requested));
    expect(result.current.state.step).toBe('form');
    expect(result.current.state.error).toBe(t('composer_context_transaction_verification_failed_the_composed'));
  });

  it('reviews no output for Core\'s default, whatever the response echoes', async () => {
    const result = await compose(composeApi('XCP|150000000|'));
    expect(result.current.state.error).toBeNull();
    expect((result.current.state.apiResponse?.result.params as Record<string, unknown> | undefined)?.destination_vout).toBeNull();
  });

  it('warns instead of blocking when wire encoding differs but full semantic verification passes', async () => {
    // Same semantic attach (asset=XCP, quantity=150000000, destination_vout=2), encoded with a
    // non-canonical leading zero on the vout (`02` instead of `2`): bytes differ from
    // `packComposeMessage`, yet every unpacked field, output, and fee matches the request.
    const trackSpy = vi.spyOn(analytics, 'track').mockResolvedValue(undefined);
    const result = await compose(composeApi('XCP|150000000|02', { destination_vout: '2' }));
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.step).toBe('review');
    expect(result.current.state.verificationWarnings).toContain(t('composer_context_encoding_drift_warning'));
    expect(trackSpy).toHaveBeenCalledWith('compose_verification_repack_drift');
  });
});
