import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { ComposerForm } from "@/components/composer/composer-form";
import type { FormValues } from "@/components/composer/form-values";
import { AddressHeader } from "@/components/domain/address/address-header";
import { AssetSelectInput } from "@/components/domain/asset/asset-select-input";
import { AmountWithMaxInput } from "@/components/domain/balance/amount-with-max-input";
import { BalanceHeader } from "@/components/domain/balance/balance-header";
import { FaCog } from "@/components/icons";
import { ErrorAlert } from "@/components/ui/error-alert";
import { PriceWithSuggestInput } from "@/components/ui/inputs/price-with-suggest-input";
import { useComposer } from "@/contexts/composer-context-object";
import type { OrderOptions } from "@/core/counterparty/compose";
import { formatForInput, isComposableAmount } from "@/core/format";
import { asDisplayUnits, largestExactOrderAmount, toBigNumber, toFiniteNumber } from '@/core/numeric';
import { DEFAULT_ORDER_EXPIRATION } from "@/core/settings";
import { useAssetDetails } from "@/hooks/useAssetDetails";
import { usePool } from "@/hooks/usePool";
import { useTradingPair } from "@/hooks/useTradingPair";
import { t } from '@/i18n';
import { OrderSettings } from "@/pages/settings/order-settings";

// Extended type for form data that includes user-facing fields
interface OrderFormData extends OrderOptions {
  type?: "buy" | "sell";
  amount?: string;
  price?: string;
  quote_asset?: string;
  is_pair_flipped?: string;
}

/**
 * URL parameters for pre-filling the form (e.g., from market order click)
 */
interface OrderUrlParams {
  type?: "buy" | "sell" | null;
  quote?: string | null;
  price?: string | null;
  amount?: string | null;
}

interface OrderFormProps {
  formAction: (formData: FormData) => void;
  initialFormData: FormValues<OrderFormData> | null;
  giveAsset: string;
  urlParams?: OrderUrlParams;
}

/**
 * Form for creating a buy/sell order using React 19 Actions.
 */
export function OrderForm({
  formAction,
  initialFormData,
  giveAsset,
  urlParams,
}: OrderFormProps): ReactElement {
  // Context hooks
  const { activeAddress, activeWallet, settings, showHelpText, feeRate } = useComposer();
  const navigate = useNavigate();

  const initialBaseAsset = giveAsset || (
    initialFormData?.type === "buy"
      ? initialFormData.get_asset
      : initialFormData?.give_asset
  ) || "";
  const [baseAsset, setBaseAsset] = useState<string>(initialBaseAsset);

  // Form state - defined before hooks that depend on it
  // Priority: initialFormData (from form persistence) > urlParams (from URL) > defaults
  const [quoteAsset, setQuoteAsset] = useState<string>(
    initialFormData?.quote_asset || urlParams?.quote || (baseAsset === "XCP" ? "BTC" : "XCP")
  );

  // Data fetching hooks - use current quoteAsset state for reactivity
  const { data: giveAssetDetails } = useAssetDetails(baseAsset);
  const { data: quoteAssetDetails } = useAssetDetails(quoteAsset);

  // A pool for this pair unlocks the Swap tab (BTC pairs never have pools)
  const hasBtcInPair = baseAsset === "BTC" || quoteAsset === "BTC";
  const { data: pairPool } = usePool(
    !hasBtcInPair && baseAsset ? baseAsset : undefined,
    !hasBtcInPair && baseAsset ? quoteAsset : undefined,
  );
  
  // Local error state management for form-specific errors
  const [validationError, setValidationError] = useState<string | null>(null);
  
  // Tab state - priority: initialFormData > urlParams > default (sell)
  const initialType = initialFormData?.type || urlParams?.type || "sell";
  const [activeTab, setActiveTab] = useState<"buy" | "sell" | "settings">(
    initialType === "buy" ? "buy" : "sell"
  );
  const [previousTab, setPreviousTab] = useState<"buy" | "sell">(
    initialType === "buy" ? "buy" : "sell"
  );
  const [tabLoading, setTabLoading] = useState(false);

  // Form state - priority: initialFormData > urlParams > empty
  const [price, setPrice] = useState<string>(initialFormData?.price || urlParams?.price || "");
  const [amount, setAmount] = useState<string>(initialFormData?.amount || urlParams?.amount || "");
  const [customExpiration, setCustomExpiration] = useState<number | undefined>(toFiniteNumber(initialFormData?.expiration));
  const [customFeeRequired, setCustomFeeRequired] = useState<number>(toFiniteNumber(initialFormData?.fee_required) ?? 0);
  // Note: quoteAsset state is defined above the data fetching hooks for proper reactivity
  
  // Trading state - restore from initialFormData if present
  const [isPairFlipped, setIsPairFlipped] = useState(initialFormData?.is_pair_flipped === "true");

  // Sync URL params when they arrive after initial render (e.g., page.goto() in tests or direct URL
  // entry). Only applies if no initialFormData (user wasn't editing a form).
  // The form fields are read as "has the user set this yet?" guards and are deliberately not
  // deps: listing them would re-run on the user's own edits and force each field back to the URL.
  useEffect(() => {
    if (initialFormData) return; // Don't override persisted form state

    if (urlParams?.type && urlParams.type !== (activeTab === "buy" ? "buy" : "sell")) {
      const newTab = urlParams.type === "buy" ? "buy" : "sell";
      setActiveTab(newTab);
      setPreviousTab(newTab);
    }
    if (urlParams?.price && !price) {
      setPrice(urlParams.price);
    }
    if (urlParams?.amount && !amount) {
      setAmount(urlParams.amount);
    }
    if (urlParams?.quote && urlParams.quote !== quoteAsset) {
      setQuoteAsset(urlParams.quote);
    }
  }, [urlParams?.type, urlParams?.price, urlParams?.amount, urlParams?.quote]);

  // Computed values
  const isBuy = activeTab === "buy";
  const isBaseAssetDivisible = giveAssetDetails?.isDivisible ?? true;
  const isQuoteAssetDivisible = quoteAssetDetails?.isDivisible ?? true;
  const baseDecimals = isBaseAssetDivisible ? 8 : 0;
  const quoteDecimals = isQuoteAssetDivisible ? 8 : 0;
  const availableBalance = giveAssetDetails?.spendableBalance ?? giveAssetDetails?.availableBalance ?? "0";
  const quoteAssetBalance = quoteAssetDetails?.spendableBalance ?? quoteAssetDetails?.availableBalance ?? "0";

  const baseReady = giveAssetDetails?.assetInfo?.asset === baseAsset && typeof giveAssetDetails.assetInfo.divisible === "boolean";
  const quoteReady = quoteAssetDetails?.assetInfo?.asset === quoteAsset && typeof quoteAssetDetails.assetInfo.divisible === "boolean";
  const validPrice = isComposableAmount(price, 8) && toBigNumber(price).isGreaterThan(0);
  const validAmount = isComposableAmount(amount, baseDecimals) && toBigNumber(amount).isGreaterThan(0);
  // The Counterparty order encodes give_quantity and get_quantity separately, so the product
  // `amount * price` must itself fit the quote asset's divisibility and uint63 range.
  const totalQuote = validPrice && validAmount
    ? toBigNumber(amount).multipliedBy(toBigNumber(price))
    : null;
  const totalQuoteStr = totalQuote ? totalQuote.toFixed() : "";
  const validTotalQuote = totalQuote !== null
    && totalQuote.isGreaterThan(0)
    && isComposableAmount(totalQuoteStr, quoteDecimals);
  const totalQuoteError = baseReady && quoteReady && totalQuote !== null && !validTotalQuote
    ? (quoteDecimals === 0 && !totalQuote.isInteger()
      ? t('order_form_total_must_be_whole', [totalQuoteStr, quoteAsset])
      : t('order_form_total_precision', [totalQuoteStr, quoteAsset]))
    : null;
  // Core escrows the give side when the order opens, so it must be covered now. BTC is never
  // escrowed: it is paid after a match, so an order giving BTC is not held to the balance.
  const escrowAsset = isBuy ? quoteAsset : baseAsset;
  const escrowBalance = isBuy ? quoteAssetBalance : availableBalance;
  const escrowReady = isBuy ? quoteReady : baseReady;
  const escrowAmount = isBuy ? totalQuote : (validAmount ? toBigNumber(amount) : null);
  const balanceError = escrowReady && escrowAsset !== "BTC" && escrowAmount?.isGreaterThan(escrowBalance)
    ? t('order_form_insufficient_balance', [escrowAsset, escrowBalance])
    : null;
  const orderError = totalQuoteError ?? balanceError;
  // Buying Max is derived: floor in the base asset's units, then down to an amount whose total is
  // exact. When no such amount exists the plain floor stands and totalQuoteError says why.
  const buyMaximum = (() => {
    if (!validPrice || !baseReady || !quoteReady) return "";
    const affordable = toBigNumber(quoteAssetBalance).dividedBy(price).decimalPlaces(baseDecimals, 1);
    const exact = largestExactOrderAmount(affordable, toBigNumber(price), baseDecimals, quoteDecimals);
    return formatForInput(exact.isGreaterThan(0) ? exact : affordable, baseDecimals);
  })();

  // Trading pair data - for orders, swap direction depends on buy/sell
  const tradingPairGive = isBuy ? quoteAsset : baseAsset;
  const tradingPairGet = isBuy ? baseAsset : quoteAsset;
  const { data: tradingPairData } = useTradingPair(tradingPairGive, tradingPairGet);
  
  // Effects

  useEffect(() => {
    if (giveAsset) {
      setBaseAsset(giveAsset);
    }
  }, [giveAsset]);

  // Focus amount input on mount
  useEffect(() => {
    if (!tabLoading) {
      const input = document.querySelector("input[name='amount']") as HTMLInputElement;
      input?.focus();
    }
  }, [tabLoading]);

  // Handlers
  const handleTabChange = (newTab: "buy" | "sell" | "settings") => {
    if (newTab !== "settings") {
      setTabLoading(true);
      setTimeout(() => setTabLoading(false), 150);
      setPreviousTab(newTab); // Remember the last buy/sell tab
      setAmount(""); // Reset amount when switching between buy/sell
    }
    setActiveTab(newTab);
  };

  const handlePriceChange = (newPrice: string) => {
    setPrice(newPrice);
  };

  const handleQuoteAssetChange = (newQuoteAsset: string) => {
    if (newQuoteAsset !== quoteAsset) {
      // Clear price and amount when quote asset changes to avoid mistakes
      setPrice("");
      setAmount("");
      setIsPairFlipped(false);
      setQuoteAsset(newQuoteAsset);
    }
  };

  const handleBaseAssetChange = (newBaseAsset: string) => {
    if (newBaseAsset !== baseAsset) {
      setBaseAsset(newBaseAsset);
      setAmount("");
      setPrice("");
      setIsPairFlipped(false);
      if (newBaseAsset === quoteAsset) {
        setQuoteAsset(newBaseAsset === "XCP" ? "BTC" : "XCP");
      }
    }
  };

  return (
    <div className="space-y-4">
      {activeAddress && baseAsset && giveAssetDetails ? (
        <BalanceHeader
          balance={{
            asset: baseAsset,
            quantity_normalized: asDisplayUnits(giveAssetDetails.spendableBalance ?? giveAssetDetails.availableBalance),
            asset_info: giveAssetDetails.assetInfo ? {
              asset_longname: giveAssetDetails.assetInfo.asset_longname,
              description: giveAssetDetails.assetInfo.description || '',
              issuer: giveAssetDetails.assetInfo.issuer || 'Unknown',
              divisible: giveAssetDetails.assetInfo.divisible,
              locked: giveAssetDetails.assetInfo.locked,
              supply: giveAssetDetails.assetInfo.supply,
            } : undefined,
          }}
          className="mt-1 mb-5"
            pendingIncoming={giveAssetDetails.pendingIncoming}
        />
      ) : activeAddress ? (
        <AddressHeader
          address={activeAddress.address}
          walletName={activeWallet?.name ?? activeAddress.name}
          className="mt-1 mb-5"
        />
      ) : null}
      <div className="flex justify-between items-center mb-2">
        <div className="flex space-x-4">
          <button
            type="button"
            className={`text-lg font-semibold bg-transparent p-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded ${
              activeTab === "buy" || (activeTab === "settings" && previousTab === "buy") ? "underline" : ""
            }`}
            onClick={() => handleTabChange("buy")}
            disabled={false}
          >
            {t('common_buy')}
          </button>
          <button
            type="button"
            className={`text-lg font-semibold bg-transparent p-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded ${
              activeTab === "sell" || (activeTab === "settings" && previousTab === "sell") ? "underline" : ""
            }`}
            onClick={() => handleTabChange("sell")}
            disabled={false}
          >
            {t('common_sell')}
          </button>
          {pairPool && (
            <button
              type="button"
              className="text-lg font-semibold bg-transparent p-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded"
              onClick={() => void navigate(`/compose/swap/${encodeURIComponent(baseAsset)}/${encodeURIComponent(quoteAsset)}`)}
            >
              {t('common_swap')}
            </button>
          )}
        </div>
        <button
          type="button"
          className={`p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
            activeTab === "settings" ? "bg-gray-100" : ""
          }`}
          onClick={() => activeTab === "settings" ? handleTabChange(previousTab) : handleTabChange("settings")}
          disabled={false}
          aria-label={t('order_form_order_settings')}
        >
          <FaCog className="size-4 text-gray-600" aria-hidden="true" />
        </button>
      </div>
      {tabLoading ? (
        <div className="flex justify-center items-center h-[21rem]">{t('common_loading')}</div>
      ) : activeTab === "settings" ? (
        <OrderSettings
          customExpiration={customExpiration}
          onExpirationChange={setCustomExpiration}
          customFeeRequired={customFeeRequired}
          onFeeRequiredChange={setCustomFeeRequired}
          isBuyingBTC={previousTab === "buy" && baseAsset === "BTC"}
          showHelpText={showHelpText}
        />
      ) : (
        <ComposerForm
          formAction={(formData) => {
            if (!validPrice || !validAmount || !validTotalQuote || balanceError || !baseReady || !quoteReady || baseAsset === quoteAsset) return;
            // Store user-facing values for form persistence
            formData.set('amount', amount);
            formData.set('price', price);
            formData.set('type', activeTab);
            formData.set('quote_asset', quoteAsset);
            formData.set('is_pair_flipped', isPairFlipped.toString());
            
            // Calculate give_quantity and get_quantity based on buy/sell
            const amountBN = toBigNumber(amount);
            const priceBN = toBigNumber(price);
            
            if (amountBN.isGreaterThan(0) && priceBN.isGreaterThan(0)) {
              if (isBuy) {
                // Buying: give quote asset, get base asset
                // give_quantity = amount * price (in quote asset)
                // get_quantity = amount (in base asset)
                const giveQty = amountBN.multipliedBy(priceBN);
                const getQty = amountBN;
                
                formData.set('give_quantity', giveQty.toFixed());
                formData.set('get_quantity', getQty.toFixed());
              } else {
                // Selling: give base asset, get quote asset
                // give_quantity = amount (in base asset)
                // get_quantity = amount * price (in quote asset)
                const giveQty = amountBN;
                const getQty = amountBN.multipliedBy(priceBN);
                
                formData.set('give_quantity', giveQty.toFixed());
                formData.set('get_quantity', getQty.toFixed());
              }
            } else {
              // If amount or price is 0 or invalid, set quantities to 0
              formData.set('give_quantity', '0');
              formData.set('get_quantity', '0');
            }
            
            formAction(formData);
          }}
          submitDisabled={!baseAsset || !baseReady || !quoteReady || baseAsset === quoteAsset || !validPrice || !validAmount || !validTotalQuote || balanceError !== null}
        >
          {(validationError || orderError) && (
            <div className="mb-4">
              <ErrorAlert
                message={validationError || orderError!}
                onClose={validationError ? () => setValidationError(null) : undefined}
              />
            </div>
          )}
            {!giveAsset && (
              <AssetSelectInput
                selectedAsset={baseAsset}
                onChange={handleBaseAssetChange}
                label={t('common_asset')}
                description={isBuy ? t('order_form_select_asset_to_buy') : t('order_form_select_asset_to_sell')}
                showHelpText={showHelpText}
                required
              />
            )}
            <input type="hidden" name="give_asset" value={isBuy ? quoteAsset : baseAsset} />
            <input type="hidden" name="get_asset" value={isBuy ? baseAsset : quoteAsset} />
            <input
              type="hidden"
              name="expiration"
              value={customExpiration ?? settings?.defaultOrderExpiration ?? DEFAULT_ORDER_EXPIRATION}
            />
            {isBuy && baseAsset === "BTC" && (
              <input type="hidden" name="fee_required" value={customFeeRequired} />
            )}
            <AmountWithMaxInput
              asset={baseAsset}
              availableBalance={isBuy ? "" : availableBalance}
              value={amount}
              onChange={setAmount}
              feeRate={feeRate}
              setError={setValidationError}
              showHelpText={showHelpText}
              sourceAddress={activeAddress}
              maxAmount={isBuy ? buyMaximum : availableBalance}
              disableMaxButton={!baseReady || !quoteReady || (isBuy && !validPrice)}
              label={t('common_amount')}
              name="amount"
              description={isBuy
                ? (isBaseAssetDivisible ? t('order_form_amount_to_buy_enter_up') : t('order_form_amount_to_buy_enter_whole'))
                : (isBaseAssetDivisible ? t('common_amount_to_sell_enter_up') : t('common_amount_to_sell_enter_whole'))}
              disabled={false}
              isDivisible={isBaseAssetDivisible}
            />
            <AssetSelectInput
              selectedAsset={quoteAsset}
              onChange={handleQuoteAssetChange}
              label={t('order_form_quote')}
              showHelpText={showHelpText}
            />
            <PriceWithSuggestInput
              value={price}
              onChange={handlePriceChange}
              tradingPairData={tradingPairData}
              showHelpText={showHelpText}
              label={t('common_price')}
              name="price"
              priceDescription={t('order_form_price_per_unit_in', [String(quoteAsset)])}
              showPairFlip={true}
              isPairFlipped={isPairFlipped}
              setIsPairFlipped={setIsPairFlipped}
            />
        </ComposerForm>
      )}
    </div>
  );
}
