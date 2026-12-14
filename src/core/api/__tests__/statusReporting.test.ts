import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, isApiError, resetProtocolWarningLog } from '@/core/api/client';
import { type ApiStatusEvent, clearApiStatus, subscribeApiStatus } from '@/core/api/status';
import { DEFAULT_SETTINGS, setSettingsProvider } from '@/core/settings';
import { fetchZeldBalance } from '@/core/zeld/api';

/**
 * The app-wide banner says the wallet's own backend is in trouble. An optional service, or one
 * source among fallbacks, failing is not that, and its callers already degrade quietly.
 */

let events: ApiStatusEvent[] = [];
let unsubscribe: () => void;

beforeEach(() => {
  clearApiStatus();
  resetProtocolWarningLog();
  events = [];
  unsubscribe = subscribeApiStatus(event => { events.push(event); });
  events = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502 })));
});

afterEach(() => {
  unsubscribe();
  clearApiStatus();
  resetProtocolWarningLog();
  setSettingsProvider(() => DEFAULT_SETTINGS);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('API status banner', () => {
  it('is raised by a 5xx by default', async () => {
    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([expect.objectContaining({ type: 'server-error', statusCode: 502 })]);
  });

  it('is not raised by a request that opts out', async () => {
    await expect(apiClient.get('https://api.kraken.com/0/public/Ticker', { retries: 0, reportStatus: false })).rejects.toThrow();
    expect(events).toEqual([]);
  });

  it('is not raised when the ZELD indexer is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/api/address/')
      ? Response.json([{ txid: 'ab'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }])
      : new Response('Bad Gateway', { status: 502 })));
    await expect(fetchZeldBalance('19QWXpMXeLkoEKEJv2xo9rn8wkPCyxACSX')).rejects.toThrow();
    expect(events).toEqual([]);
  });

  it('honors status opt-out on batch POST requests', async () => {
    await expect(apiClient.post('https://api.zeldhash.com/utxos', { utxos: [] }, { retries: 0, reportStatus: false })).rejects.toThrow();
    expect(events).toEqual([]);
  });

  it('does not raise the banner when a transient 5xx succeeds on retry', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
        .mockResolvedValueOnce(Response.json({ ok: true })));

      const pending = apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 1 });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ status: 200, data: { ok: true } });
      expect(events).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears an active banner once a reporting request succeeds, without clearing on opt-out traffic', async () => {
    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([expect.objectContaining({ type: 'server-error', statusCode: 502 })]);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));

    // An optional fallback succeeding does not prove the primary backend recovered.
    await apiClient.get('https://api.kraken.com/0/public/Ticker', { retries: 0, reportStatus: false });
    expect(events).toHaveLength(1);

    // A reporting request succeeding clears the banner automatically.
    await apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 });
    expect(events).toEqual([
      expect.objectContaining({ type: 'server-error', statusCode: 502 }),
      { type: null },
    ]);
  });

  it('emits updated retryAfter metadata even when the same status code recurs', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '5' } }))
      .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '30' } })));

    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();
    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();

    expect(events).toEqual([
      expect.objectContaining({ type: 'rate-limited', statusCode: 429, retryAfter: 5 }),
      expect.objectContaining({ type: 'rate-limited', statusCode: 429, retryAfter: 30 }),
    ]);
  });

  it('does not let non-primary traffic raise or clear the primary Counterparty banner', async () => {
    // Non-primary 5xx without reportStatus:false must not raise a primary-backend outage banner.
    await expect(apiClient.get('https://mempool.space/api/v1/fees/recommended', { retries: 0 })).rejects.toThrow();
    await expect(apiClient.post('https://api.xcp.io/v1/consolidation/report', {}, { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([]);

    // Primary Counterparty 503 raises the banner.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Service Unavailable', { status: 503 })));
    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([expect.objectContaining({ type: 'server-error', statusCode: 503 })]);

    // A non-primary 200 (even without reportStatus:false) leaves the primary banner up.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    await apiClient.get('https://mempool.space/api/tx/abcd', { retries: 0 });
    expect(events).toHaveLength(1);

    // Only a primary Counterparty 200 clears the banner.
    await apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 });
    expect(events).toEqual([
      expect.objectContaining({ type: 'server-error', statusCode: 503 }),
      { type: null },
    ]);
  });

  it('follows a custom counterpartyApiBase origin for banner reporting', async () => {
    setSettingsProvider(() => ({ ...DEFAULT_SETTINGS, counterpartyApiBase: 'https://node.example.test:4000' }));

    await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([]);

    await expect(apiClient.get('https://node.example.test:4000/v2/', { retries: 0 })).rejects.toThrow();
    expect(events).toEqual([expect.objectContaining({ type: 'server-error', statusCode: 502 })]);
  });

  it('preserves HTTP_ERROR status when a 5xx HTML page is mislabeled as application/json', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Bad Gateway</html>', {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })));

    let caught: unknown;
    try {
      await apiClient.get('https://api.zeldhash.com/addresses/test/utxos', { retries: 0, reportStatus: false });
    } catch (error) {
      caught = error;
    }

    expect(isApiError(caught)).toBe(true);
    if (isApiError(caught)) {
      expect(caught.code).toBe('HTTP_ERROR');
      expect(caught.status).toBe(502);
    }
  });

  it('fails fast without retrying on Core 11.6+ 503 protocol_upgrade_required and emits protocol-upgrade', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        error: 'protocol_upgrade_required',
        protocol_status: { status: 'incompatible', required_version: '11.7.0' },
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'incompatible',
          'X-COUNTERPARTY-REQUIRED-VERSION': '11.7.0',
        },
      }
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiClient.get('https://api.counterparty.io:4000/v2/addresses/bc1qtest/balances', { retries: 3 }))
      .rejects.toThrow('Counterparty node requires upgrade to v11.7.0.');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'protocol-upgrade',
        statusCode: 503,
        message: 'Counterparty node requires upgrade to v11.7.0.',
        requiredVersion: '11.7.0',
        protocolStatus: 'incompatible',
      }),
    ]);
  });

  it('fails fast without retrying on Core 11.6+ 503 protocol_status_unknown and emits protocol-upgrade', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        error: 'protocol_status_unknown',
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'unknown',
        },
      }
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiClient.get('https://api.counterparty.io:4000/v2/addresses/bc1qtest/balances', { retries: 3 }))
      .rejects.toThrow('Counterparty node protocol compatibility could not be verified.');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'protocol-upgrade',
        statusCode: 503,
        message: 'Counterparty node protocol compatibility could not be verified.',
        protocolStatus: 'unknown',
      }),
    ]);
  });

  it('still retries ordinary 503 responses and emits server-error when retries exhaust', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async () => new Response('Service Unavailable', { status: 503 }));
      vi.stubGlobal('fetch', fetchMock);

      const pending = apiClient.get('https://api.counterparty.io:4000/v2/addresses/bc1qtest/balances', { retries: 1 });
      const rejection = expect(pending).rejects.toThrow('Request failed with status 503');
      await vi.runAllTimersAsync();
      await rejection;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(events).toEqual([
        expect.objectContaining({
          type: 'server-error',
          statusCode: 503,
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('succeeds without an error banner on 200 upgrade_pending, stale, and bypassed headers and logs once per tuple', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'upgrade_pending',
          'X-COUNTERPARTY-REQUIRED-VERSION': '11.7.0',
        },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'upgrade_pending',
          'X-COUNTERPARTY-REQUIRED-VERSION': '11.7.0',
        },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'stale',
        },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'stale',
        },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'bypassed',
        },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true }, {
        headers: {
          'X-COUNTERPARTY-PROTOCOL-STATUS': 'bypassed',
        },
      }));
    vi.stubGlobal('fetch', fetchMock);

    for (let i = 0; i < 6; i++) {
      await expect(apiClient.get('https://api.counterparty.io:4000/v2/', { retries: 0 }))
        .resolves.toMatchObject({ status: 200, data: { ok: true } });
    }

    expect(events).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenNthCalledWith(1, expect.stringContaining('11.7.0'));
    expect(warnSpy).toHaveBeenNthCalledWith(2, expect.stringContaining('stale'));
    expect(warnSpy).toHaveBeenNthCalledWith(3, expect.stringContaining('bypassed'));
  });
});
