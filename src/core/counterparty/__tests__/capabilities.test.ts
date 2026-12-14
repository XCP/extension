import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import {
  type ApiCacheBacking,
  clearSharedApiCache,
  setApiCacheBacking,
} from '@/core/counterparty/apiCache';
import { CounterpartyApiError } from '@/core/errors';
import { getActiveSettings } from '@/core/settings';
import {
  clearCounterpartyCapabilityCache,
  fetchCounterpartyServerInfo,
  getCounterpartyFeatureStatus,
  isVersionAtLeast,
  requireCounterpartyFeature,
} from '../capabilities';

vi.mock('@/core/api/client');
vi.mock('@/core/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/settings')>()),
  getActiveSettings: vi.fn(),
}));

const mockedApiClient = vi.mocked(apiClient, true);
const mockedGetSettings = vi.mocked(getActiveSettings);
const mockApiBase = 'https://api.counterparty.io:4000';

function mockServerInfo(overrides: Record<string, unknown> = {}) {
  mockedApiClient.get.mockResolvedValueOnce({
    data: {
      result: {
        server_ready: true,
        network: 'mainnet',
        version: '11.1.0',
        backend_height: 900000,
        counterparty_height: 952800,
        ...overrides,
      },
    },
    status: 200,
    statusText: 'OK',
    headers: {},
    config: {},
  } as any);
}

describe('counterparty capabilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCounterpartyCapabilityCache();
    mockedGetSettings.mockReturnValue({ counterpartyApiBase: mockApiBase } as any);
  });

  it('compares semantic versions using numeric components', () => {
    expect(isVersionAtLeast('11.1.0', '11.1.0')).toBe(true);
    expect(isVersionAtLeast('11.1.0-alpha.1', '11.1.0')).toBe(true);
    expect(isVersionAtLeast('11.2.0', '11.1.0')).toBe(true);
    expect(isVersionAtLeast('11.0.9', '11.1.0')).toBe(false);
    expect(isVersionAtLeast('11.10.0', '11.2.0')).toBe(true);
    expect(isVersionAtLeast('11.2.0', '11.10.0')).toBe(false);
  });

  it('reports AMM pools as supported when version and height are ready', async () => {
    mockServerInfo();

    const status = await getCounterpartyFeatureStatus('ammPools');

    expect(status.supported).toBe(true);
    expect(mockedApiClient.get).toHaveBeenCalledWith(`${mockApiBase}/v2/`, {
      retries: 1,
      timeout: 10_000,
    });
  });

  it('rejects AMM pools before the minimum API version', async () => {
    mockServerInfo({ version: '11.0.0' });

    await expect(requireCounterpartyFeature('ammPools')).rejects.toThrow(CounterpartyApiError);
    await expect(requireCounterpartyFeature('ammPools')).rejects.toThrow('11.1.0');
  });

  it('rejects AMM pools before activation height', async () => {
    mockServerInfo({ counterparty_height: 950000 });

    const status = await getCounterpartyFeatureStatus('ammPools');

    expect(status.supported).toBe(false);
    expect(status.reason).toContain('activate at block 952800');
  });

  it('reports indefinite orders as supported when version and height are ready', async () => {
    mockServerInfo();

    const status = await getCounterpartyFeatureStatus('indefiniteOrders');

    expect(status.supported).toBe(true);
  });

  it('rejects indefinite orders before activation height', async () => {
    mockServerInfo({ counterparty_height: 952799 });

    const status = await getCounterpartyFeatureStatus('indefiniteOrders');

    expect(status.supported).toBe(false);
    expect(status.reason).toContain('activate at block 952800');
  });

  it('allows AMM pools on regtest once the API version supports them', async () => {
    mockServerInfo({ network: 'regtest', counterparty_height: 0 });

    const status = await getCounterpartyFeatureStatus('ammPools');

    expect(status.supported).toBe(true);
  });

  describe('Taproot encoding, whose reveal the wallet signs (Core 11.5)', () => {
    it.each(['11.3.0', '11.4.9'])('is refused by an API at %s, with the translated reason', async (version) => {
      mockServerInfo({ version });
      const status = await getCounterpartyFeatureStatus('taprootReveals');
      expect(status.supported).toBe(false);
      expect(status.reason).toBe(
        `Taproot encoding and inscriptions need Counterparty API 11.5.0 or newer. This API runs ${version}.`);
    });

    it('is refused as a CounterpartyApiError, the error the wallet-chosen encoding falls back from', async () => {
      mockServerInfo({ version: '11.3.0' });
      await expect(requireCounterpartyFeature('taprootReveals')).rejects.toThrow(CounterpartyApiError);
    });

    // A pre-release reads as its release: 11.5.0-rc.1 compares equal to 11.5.0.
    it.each(['11.5.0', '11.5.0-rc.1', '11.5.3', '11.10.0', '12.0.0'])('is allowed by an API at %s on any network and height', async (version) => {
      for (const network of ['mainnet', 'testnet4', 'signet', 'regtest']) {
        clearCounterpartyCapabilityCache();
        mockServerInfo({ version, network, counterparty_height: 0 });
        await expect(requireCounterpartyFeature('taprootReveals')).resolves.toBeUndefined();
      }
    });

    it('is refused while the API is not ready', async () => {
      mockServerInfo({ version: '11.5.0', server_ready: false });
      const status = await getCounterpartyFeatureStatus('taprootReveals');
      expect(status.supported).toBe(false);
    });
  });

  describe('cache timestamp preservation and bounded requests', () => {
    it('preserves the original persisted timestamp instead of resetting TTL on hydration', async () => {
      vi.useFakeTimers();
      try {
        const t0 = 1_700_000_000_000;
        vi.setSystemTime(t0);
        const persistedInfo = {
          server_ready: true,
          network: 'mainnet',
          version: '11.5.0',
          backend_height: 900000,
          counterparty_height: 952800,
        };
        const backing: ApiCacheBacking = {
          get: vi.fn(async () => ({
            data: persistedInfo,
            timestamp: t0 - 4 * 60_000, // 4 minutes old (only 1 minute of 5m TTL left)
            ttlMs: 5 * 60_000,
          })) as ApiCacheBacking['get'],
          set: vi.fn(),
          clear: vi.fn(),
          clearMatching: vi.fn(),
        };
        setApiCacheBacking(backing);

        const hydrated = await fetchCounterpartyServerInfo();
        expect(hydrated.version).toBe('11.5.0');
        expect(mockedApiClient.get).not.toHaveBeenCalled();

        // Advance 2 minutes (entry is now 6 minutes old > 5m TTL): must re-fetch, not serve stale!
        vi.setSystemTime(t0 + 2 * 60_000);
        mockServerInfo({ version: '11.6.0' });
        const refreshed = await fetchCounterpartyServerInfo();
        expect(refreshed.version).toBe('11.6.0');
        expect(mockedApiClient.get).toHaveBeenCalledTimes(1);
      } finally {
        setApiCacheBacking(null);
        clearSharedApiCache();
        vi.useRealTimers();
      }
    });

    it('passes explicit bounded retries and quick timeout on /v2/ capability requests', async () => {
      mockServerInfo({ version: '11.5.0' });
      await fetchCounterpartyServerInfo();
      expect(mockedApiClient.get).toHaveBeenCalledWith(`${mockApiBase}/v2/`, {
        retries: 1,
        timeout: 10_000,
      });
    });

    it('reports unsupported when Core 11.6+ reports an incompatible protocol_status', async () => {
      mockServerInfo({
        version: '11.6.0',
        protocol_status: { status: 'incompatible', required_version: '11.7.0' },
      });
      const status = await getCounterpartyFeatureStatus('taprootReveals');
      expect(status.supported).toBe(false);
      expect(status.reason).toBe('Counterparty API requires upgrade to 11.7.0');
    });
  });
});
