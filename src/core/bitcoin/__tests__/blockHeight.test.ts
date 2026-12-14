import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import {
  clearBlockHeightCache,
  fetchFromBlockchainInfo,
  fetchFromBlockstream,
  fetchFromMempoolSpace,
  getCurrentBlockHeight,
} from '@/core/bitcoin/blockHeight';

vi.mock('@/core/api/client');

const mockedApiClient = vi.mocked(apiClient);

describe('Block Height Utilities', () => {
  const mockBlockHeight = 850000;

  beforeEach(() => {
    vi.clearAllMocks();
    clearBlockHeightCache();
  });

  describe('fetchFromBlockstream', () => {
    it('should fetch block height successfully', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: mockBlockHeight.toString(),
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const height = await fetchFromBlockstream();
      expect(height).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledWith(
        'https://blockstream.info/api/blocks/tip/height',
        { retries: 0, reportStatus: false, timeout: 5000 },
      );
    });

    it('should throw error when API response is not ok', async () => {
      mockedApiClient.get.mockRejectedValue(new Error('Failed to fetch block height'));

      await expect(fetchFromBlockstream()).rejects.toThrow('Failed to fetch block height');
    });

    it('should throw error when response data is invalid', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: 'not-a-number',
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      await expect(fetchFromBlockstream()).rejects.toThrow('Invalid block height data');
    });

    it('should throw error when response is empty', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: '',
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      await expect(fetchFromBlockstream()).rejects.toThrow('Invalid block height data');
    });

    it('should handle network errors', async () => {
      mockedApiClient.get.mockRejectedValue(new Error('Network error'));

      await expect(fetchFromBlockstream()).rejects.toThrow('Network error');
    });
  });

  describe('fetchFromMempoolSpace', () => {
    it('should fetch block height successfully', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: mockBlockHeight.toString(),
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const height = await fetchFromMempoolSpace();
      expect(height).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledWith(
        'https://mempool.space/api/blocks/tip/height',
        { retries: 0, reportStatus: false, timeout: 5000 },
      );
    });

    it('should throw error when API response is not ok', async () => {
      mockedApiClient.get.mockRejectedValue(new Error('Failed to fetch block height'));

      await expect(fetchFromMempoolSpace()).rejects.toThrow('Failed to fetch block height');
    });

    it('should throw error when response data is invalid', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: 'invalid-height',
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      await expect(fetchFromMempoolSpace()).rejects.toThrow('Invalid block height data');
    });
  });

  describe('fetchFromBlockchainInfo', () => {
    it('should fetch block height successfully', async () => {
      mockedApiClient.get.mockResolvedValue({
        data: mockBlockHeight.toString(),
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const height = await fetchFromBlockchainInfo();
      expect(height).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledWith(
        'https://blockchain.info/q/getblockcount',
        { retries: 0, reportStatus: false, timeout: 5000 },
      );
    });

    it('should throw error when API response is not ok', async () => {
      mockedApiClient.get.mockRejectedValue(new Error('Failed to fetch block height'));

      await expect(fetchFromBlockchainInfo()).rejects.toThrow('Failed to fetch block height');
    });

    it('should throw error when response data is invalid or non-positive', async () => {
      for (const bad of ['NaN', '0', '-100']) {
        mockedApiClient.get.mockResolvedValueOnce({
          data: bad,
          status: 200,
          statusText: 'OK',
          headers: {},
        });
        await expect(fetchFromBlockchainInfo()).rejects.toThrow('Invalid block height data');
      }
    });
  });

  describe('getCurrentBlockHeight', () => {
    function mockAllSourcesSuccess(heightStr: string): void {
      mockedApiClient.get.mockResolvedValue({
        data: heightStr,
        status: 200,
        statusText: 'OK',
        headers: {},
      });
    }

    it('queries only the primary Esplora host on happy path instead of racing all 3 hosts', async () => {
      mockAllSourcesSuccess(mockBlockHeight.toString());

      const height = await getCurrentBlockHeight();
      expect(height).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(1);
      expect(mockedApiClient.get).toHaveBeenCalledWith(
        'https://mempool.space/api/blocks/tip/height',
        { retries: 0, reportStatus: false, timeout: 5000 },
      );
    });

    it('uses sticky Esplora failover and falls back to blockchain.info only when both Esplora mirrors fail', async () => {
      mockedApiClient.get
        .mockRejectedValueOnce(new Error('mempool.space down'))
        .mockResolvedValueOnce({
          data: mockBlockHeight.toString(),
          status: 200,
          statusText: 'OK',
          headers: {},
        });

      expect(await getCurrentBlockHeight()).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(2);

      // Next forced refresh skips cooled-down mempool.space and asks blockstream first.
      mockedApiClient.get.mockClear();
      mockedApiClient.get.mockResolvedValueOnce({
        data: (mockBlockHeight + 1).toString(),
        status: 200,
        statusText: 'OK',
        headers: {},
      });
      expect(await getCurrentBlockHeight(true)).toBe(mockBlockHeight + 1);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(1);
      expect(mockedApiClient.get).toHaveBeenCalledWith(
        'https://blockstream.info/api/blocks/tip/height',
        { retries: 0, reportStatus: false, timeout: 5000 },
      );

      // When both Esplora mirrors fail, blockchain.info answers once (no duplicate replay).
      clearBlockHeightCache();
      mockedApiClient.get.mockClear();
      mockedApiClient.get
        .mockRejectedValueOnce(new Error('mempool down'))
        .mockRejectedValueOnce(new Error('blockstream down'))
        .mockResolvedValueOnce({
          data: (mockBlockHeight + 2).toString(),
          status: 200,
          statusText: 'OK',
          headers: {},
        });
      expect(await getCurrentBlockHeight()).toBe(mockBlockHeight + 2);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(3);
    });

    it('skips zero or negative Esplora responses and falls back cleanly', async () => {
      mockedApiClient.get
        .mockResolvedValueOnce({ data: '0', status: 200, statusText: 'OK', headers: {} })
        .mockResolvedValueOnce({ data: mockBlockHeight.toString(), status: 200, statusText: 'OK', headers: {} });

      expect(await getCurrentBlockHeight()).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(2);
    });

    it('should return cached value when cache is valid', async () => {
      mockAllSourcesSuccess(mockBlockHeight.toString());

      const height1 = await getCurrentBlockHeight();
      expect(height1).toBe(mockBlockHeight);

      vi.clearAllMocks();

      const height2 = await getCurrentBlockHeight();
      expect(height2).toBe(mockBlockHeight);
      expect(mockedApiClient.get).not.toHaveBeenCalled();
    });

    it('should force refresh when forceRefresh is true', async () => {
      mockAllSourcesSuccess(mockBlockHeight.toString());

      await getCurrentBlockHeight();

      vi.clearAllMocks();
      const newHeight = mockBlockHeight + 1;
      mockAllSourcesSuccess(newHeight.toString());

      const height = await getCurrentBlockHeight(true);
      expect(height).toBe(newHeight);
      expect(mockedApiClient.get).toHaveBeenCalled();
    });

    it('should fetch new data when cache is expired', async () => {
      const originalDateNow = Date.now;
      let currentTime = 1000000;
      vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

      mockAllSourcesSuccess(mockBlockHeight.toString());
      await getCurrentBlockHeight();

      currentTime += 10 * 60 * 1000 + 1;

      const newHeight = mockBlockHeight + 1;
      mockedApiClient.get.mockClear();
      mockAllSourcesSuccess(newHeight.toString());

      const height = await getCurrentBlockHeight();
      expect(height).toBe(newHeight);
      expect(mockedApiClient.get).toHaveBeenCalled();

      Date.now = originalDateNow;
    });

    it('should throw error once when all 3 sources fail (no duplicate replay)', async () => {
      mockedApiClient.get.mockRejectedValue(new Error('All failed'));

      await expect(getCurrentBlockHeight()).rejects.toThrow('Failed to fetch current block height');
      expect(mockedApiClient.get).toHaveBeenCalledTimes(3);
    });

    it('should deduplicate concurrent requests into a single fetch', async () => {
      let resolveFirst: (value: { data: string; status: number; statusText: string; headers: Record<string, string> }) => void;

      mockedApiClient.get.mockImplementationOnce(
        () => new Promise((resolve) => { resolveFirst = resolve; }),
      );

      const promise1 = getCurrentBlockHeight();
      const promise2 = getCurrentBlockHeight();

      resolveFirst!({
        data: mockBlockHeight.toString(),
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const [height1, height2] = await Promise.all([promise1, promise2]);
      expect(height1).toBe(mockBlockHeight);
      expect(height2).toBe(mockBlockHeight);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(1);
    });
  });
});
