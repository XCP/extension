import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import {
  ESPLORA_FALLBACK_TIMEOUT_MS,
  EXTENDED_ESPLORA_BASES,
  fetchEsplora,
  orderedEsploraBases,
  probeEsplora,
  resetEsploraHealth,
  TRUSTED_ESPLORA_BASES,
} from '@/core/bitcoin/esplora';

vi.mock('@/core/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/api/client')>();
  return {
    ...actual,
    apiClient: { get: vi.fn(), post: vi.fn() },
  };
});

const mockGet = vi.mocked(apiClient.get);

function httpError(status: number, extra: { retryAfter?: number } = {}) {
  return Object.assign(new Error(`HTTP ${status}`), {
    code: 'HTTP_ERROR' as const,
    status,
    ...extra,
  });
}

describe('esplora sticky failover', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    mockGet.mockReset();
    resetEsploraHealth();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetEsploraHealth();
  });

  it('cools down a 429/failing primary and routes subsequent requests directly to the healthy mirror', async () => {
    mockGet
      .mockRejectedValueOnce(httpError(429, { retryAfter: 30 }))
      .mockResolvedValueOnce({ data: { confirmed: true }, status: 200 } as never)
      .mockResolvedValueOnce({ data: { confirmed: true }, status: 200 } as never);

    expect(await fetchEsplora('/tx/aa/status', { bases: TRUSTED_ESPLORA_BASES })).toEqual({ confirmed: true });
    expect(await fetchEsplora('/tx/bb/status', { bases: TRUSTED_ESPLORA_BASES })).toEqual({ confirmed: true });

    expect(mockGet.mock.calls.map(([url]) => url)).toEqual([
      'https://mempool.space/api/tx/aa/status',
      'https://blockstream.info/api/tx/aa/status',
      // Second call skips mempool.space while its 30s Retry-After cooldown is active.
      'https://blockstream.info/api/tx/bb/status',
    ]);
    // Primary leg with fallback uses tighter 5s timeout.
    expect(mockGet.mock.calls[0]?.[1]).toMatchObject({
      retries: 0,
      reportStatus: false,
      timeout: ESPLORA_FALLBACK_TIMEOUT_MS,
    });

    // After 30s cooldown expires, primary preference is restored.
    vi.advanceTimersByTime(30_001);
    expect(orderedEsploraBases(TRUSTED_ESPLORA_BASES)).toEqual([...TRUSTED_ESPLORA_BASES]);
  });

  it('does not cool down a host on HTTP 404 or cancellation', async () => {
    mockGet
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce({ data: 'deadbeef', status: 200 } as never);

    expect(await fetchEsplora('/tx/aa/hex', { bases: TRUSTED_ESPLORA_BASES })).toBe('deadbeef');
    expect(orderedEsploraBases(TRUSTED_ESPLORA_BASES)).toEqual([...TRUSTED_ESPLORA_BASES]);

    const abortError = new DOMException('Aborted', 'AbortError');
    mockGet.mockRejectedValueOnce(abortError);
    await expect(fetchEsplora('/tx/bb/hex', { bases: TRUSTED_ESPLORA_BASES })).rejects.toThrow('Aborted');
    expect(orderedEsploraBases(TRUSTED_ESPLORA_BASES)).toEqual([...TRUSTED_ESPLORA_BASES]);
  });

  it('still tries all hosts (earliest-expiry first) when every mirror is in cooldown', async () => {
    mockGet
      .mockRejectedValueOnce(httpError(429, { retryAfter: 45 }))
      .mockRejectedValueOnce(httpError(429, { retryAfter: 10 }));

    expect(await fetchEsplora('/tx/aa/status', { bases: TRUSTED_ESPLORA_BASES })).toBeNull();
    // blockstream has the shorter cooldown (10s vs 45s), so it is tried first next time.
    expect(orderedEsploraBases(TRUSTED_ESPLORA_BASES)).toEqual([
      'https://blockstream.info/api',
      'https://mempool.space/api',
    ]);

    mockGet.mockResolvedValueOnce({ data: { confirmed: true }, status: 200 } as never);
    expect(await fetchEsplora('/tx/bb/status', { bases: TRUSTED_ESPLORA_BASES })).toEqual({ confirmed: true });
    expect(mockGet.mock.calls[2]?.[0]).toBe('https://blockstream.info/api/tx/bb/status');
  });

  it('only contacts btcscan.org in EXTENDED_ESPLORA_BASES when both primary hosts fail', async () => {
    expect(TRUSTED_ESPLORA_BASES).not.toContain('https://btcscan.org/api');
    expect(EXTENDED_ESPLORA_BASES).toContain('https://btcscan.org/api');

    mockGet
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValueOnce({ data: '02000000', status: 200 } as never);

    expect(await fetchEsplora('/tx/aa/hex', { bases: EXTENDED_ESPLORA_BASES })).toBe('02000000');
    expect(mockGet.mock.calls.map(([url]) => url)).toEqual([
      'https://mempool.space/api/tx/aa/hex',
      'https://blockstream.info/api/tx/aa/hex',
      'https://btcscan.org/api/tx/aa/hex',
    ]);
  });

  it('probeEsplora returns not_found on HTTP 404 and fails over on 429/5xx', async () => {
    mockGet
      .mockRejectedValueOnce(httpError(429))
      .mockRejectedValueOnce(httpError(404));

    expect(await probeEsplora('/tx/aa/hex', { bases: TRUSTED_ESPLORA_BASES })).toEqual({ status: 'not_found' });
    expect(mockGet.mock.calls.map(([url]) => url)).toEqual([
      'https://mempool.space/api/tx/aa/hex',
      'https://blockstream.info/api/tx/aa/hex',
    ]);
  });
});
