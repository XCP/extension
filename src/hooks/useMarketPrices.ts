import { useCallback, useEffect, useRef, useState } from 'react';
import { type FiatCurrency, getBtc24hStats, getBtcPrice } from '@/core/bitcoin/price';
import { getXCPPrice } from '@/core/counterparty/price';
import { t } from '@/i18n';

interface MarketPrices {
  btc: number | null;
  xcp: number | null;
  currency: FiatCurrency;
}

interface MarketPricesState extends MarketPrices {
  loading: boolean;
  error: string | null;
}

/**
 * Hook to fetch BTC and XCP prices for the market page
 * @param currency - Fiat currency to use (default: 'usd')
 *
 * For USD: Uses getBtcPrice() with Coinbase/Kraken/Mempool fallback (most reliable)
 * For non-USD: Uses getBtc24hStats() from CoinGecko (only option for other currencies)
 *
 * XCP prices are fetched in USD and converted to target currency using BTC ratio
 */
export const useMarketPrices = (currency: FiatCurrency = 'usd') => {
  const requestVersion = useRef(0);
  const [state, setState] = useState<MarketPricesState>({
    btc: null,
    xcp: null,
    currency,
    loading: true,
    error: null,
  });

  const fetchPrices = useCallback(async () => {
    const version = ++requestVersion.current;
    setState({ btc: null, xcp: null, currency, loading: true, error: null });

    // Every request starts at once. The BTC/USD quote is handed to the XCP lookup as a pending
    // promise because only its last-resort source needs it; xcp.io does not wait for BTC. Both
    // quotes are cached for a minute and shared, so a screen calling this hook twice costs one
    // request per source. Each leg publishes as soon as it resolves so a slow or failing XCP
    // lookup never hides the BTC fiat figure on review screens.
    const btcUsdRequest = getBtcPrice();
    const xcpUsdRequest = getXCPPrice(btcUsdRequest);

    if (currency === 'usd') {
      const btcLeg = btcUsdRequest.then(
        (btcPrice) => {
          if (version === requestVersion.current) {
            setState(prev => ({ ...prev, btc: btcPrice, currency, error: null }));
          }
          return { ok: true as const, value: btcPrice };
        },
        () => ({ ok: false as const, value: null }),
      );
      const xcpLeg = xcpUsdRequest.then(
        (xcpPrice) => {
          if (version === requestVersion.current) {
            setState(prev => ({ ...prev, xcp: xcpPrice, currency, error: null }));
          }
          return { ok: true as const, value: xcpPrice };
        },
        () => ({ ok: false as const, value: null }),
      );

      const [btcResult, xcpResult] = await Promise.all([btcLeg, xcpLeg]);
      if (version !== requestVersion.current) return;
      const bothFailed = !btcResult.ok && !xcpResult.ok;
      setState(prev => ({
        ...prev,
        btc: btcResult.ok ? btcResult.value : prev.btc,
        xcp: xcpResult.ok ? xcpResult.value : prev.xcp,
        currency,
        loading: false,
        error: bothFailed ? t('market_prices_unavailable') : null,
      }));
      return;
    }

    // For non-USD: BTC in the target currency comes from CoinGecko (the only source for
    // other currencies). XCP APIs only return USD, so XCP is converted through the BTC ratio.
    const btcStatsRequest = getBtc24hStats(currency);
    const btcFiatLeg = btcStatsRequest.then(
      (btcStats) => {
        const btcPrice = btcStats?.price ?? null;
        if (version === requestVersion.current) {
          setState(prev => ({ ...prev, btc: btcPrice, currency, error: null }));
        }
        return { ok: true as const, value: btcPrice };
      },
      () => ({ ok: false as const, value: null }),
    );
    const btcUsdLeg = btcUsdRequest.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    );
    const xcpUsdLeg = xcpUsdRequest.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    );

    const [btcFiatResult, btcUsdResult, xcpUsdResult] = await Promise.all([
      btcFiatLeg,
      btcUsdLeg,
      xcpUsdLeg,
    ]);
    if (version !== requestVersion.current) return;

    const btcPrice = btcFiatResult.value;
    const btcPriceUsd = btcUsdResult.value;
    const xcpPriceUsd = xcpUsdResult.value;
    const xcpPrice = xcpPriceUsd && btcPriceUsd && btcPrice
      ? xcpPriceUsd * (btcPrice / btcPriceUsd)
      : null;
    const allFailed = !btcFiatResult.ok && !btcUsdResult.ok && !xcpUsdResult.ok;

    setState({
      btc: btcPrice,
      xcp: xcpPrice,
      currency,
      loading: false,
      error: allFailed ? t('market_prices_unavailable') : null,
    });
  }, [currency]);

  // Quotes belong to one currency and one request; late answers cannot relabel an old price.
  useEffect(() => {
    void fetchPrices();
    return () => { requestVersion.current += 1; };
  }, [fetchPrices]);

  return {
    ...(state.currency === currency ? state : { btc: null, xcp: null, currency, loading: true, error: null }),
    refetch: fetchPrices,
  };
};
