import type { ReactElement } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { ComposerForm } from "@/components/composer/composer-form";
import type { FormValues } from "@/components/composer/form-values";
import { AddressHeader } from "@/components/domain/address/address-header";
import { AssetSelectInput } from "@/components/domain/asset/asset-select-input";
import { AmountWithMaxInput } from "@/components/domain/balance/amount-with-max-input";
import { BalanceHeader } from "@/components/domain/balance/balance-header";
import { ErrorAlert } from "@/components/ui/error-alert";
import { PriceWithSuggestInput } from "@/components/ui/inputs/price-with-suggest-input";
import { TextField } from "@/components/ui/inputs/text-field";
import { useComposer } from "@/contexts/composer-context-object";
import type { DispenserOptions } from "@/core/counterparty/compose";
import { isComposableAmount } from "@/core/format";
import { asDisplayUnits, toBigNumber } from '@/core/numeric';
import { useAssetDetails } from "@/hooks/useAssetDetails";
import { useTradingPair } from "@/hooks/useTradingPair";

import { t } from '@/i18n';

interface DispenserFormProps {
  formAction: (formData: FormData) => void;
  initialFormData: FormValues<DispenserOptions> | null;
  asset: string;
  /** When true, price and amount per dispense are pre-filled and read-only */
  isRefill?: boolean;
}

/**
 * Form for creating a dispenser using React 19 Actions.
 * Wrapped with memo to prevent unnecessary re-renders.
 */
export const DispenserForm = memo(function DispenserForm({
  formAction,
  initialFormData,
  asset,
  isRefill = false,
}: DispenserFormProps): ReactElement {
  // Context hooks
  const { activeAddress, activeWallet, showHelpText, state, feeRate } = useComposer();

  const [chosenAsset, setChosenAsset] = useState<string>(
    initialFormData?.asset || ""
  );
  const selectedAsset = asset || chosenAsset;
  
  // Data fetching hooks
  const { error: assetError, data: assetDetails } = useAssetDetails(selectedAsset);
  
  // Form status
  const { pending } = useFormStatus();
  
  // Local submit-validation error
  const [submitError, setSubmitError] = useState<{ message: string } | null>(null);

  // Form state
  const [escrowQuantity, setEscrowQuantity] = useState<string>(
    initialFormData?.escrow_quantity?.toString() || ""
  );
  const [mainchainRate, setMainchainRate] = useState<string>(
    initialFormData?.mainchainrate?.toString() || ""
  );
  const [giveQuantity, setGiveQuantity] = useState<string>(
    initialFormData?.give_quantity?.toString() || "1"
  );

  // Trading pair data from hook
  const { data: tradingPairData } = useTradingPair(selectedAsset, 'BTC');

  // Computed values
  const assetReady = assetDetails?.assetInfo?.asset === selectedAsset && typeof assetDetails.assetInfo.divisible === "boolean";
  const isDivisible = assetDetails?.assetInfo?.divisible ?? false;
  const assetDecimals = assetReady ? (isDivisible ? 8 : 0) : 8;
  // The escrow comes out of the same balance, so what can be escrowed is what is spendable. Falls
  // back to the confirmed figure, which is what this offered before pending was tracked.
  const availableBalance = assetDetails?.spendableBalance ?? assetDetails?.availableBalance ?? "0";
  const assetErrorMessage = assetError
    ? (assetError.message || t('dispenser_form_failed_to_load_asset_details'))
    : null;
  const hasError = Boolean(submitError || state.error || assetErrorMessage || selectedAsset === "BTC");

  // Reset form fields when initialFormData changes to null
  const prevInitialFormDataRef = useRef(initialFormData);
  useEffect(() => {
    // Only reset if initialFormData changed from non-null to null
    if (initialFormData === null && prevInitialFormDataRef.current !== null) {
      setEscrowQuantity("");
      setMainchainRate("");
      setGiveQuantity("1");
    } else if (initialFormData !== null && prevInitialFormDataRef.current !== initialFormData) {
      // Update form values when initialFormData changes (e.g., after error)
      setEscrowQuantity(initialFormData.escrow_quantity?.toString() || "");
      setMainchainRate(initialFormData.mainchainrate?.toString() || "");
      setGiveQuantity(initialFormData.give_quantity?.toString() || "");
    }
    prevInitialFormDataRef.current = initialFormData;
  }, [initialFormData, assetDetails?.assetInfo?.divisible]);

  // Handlers

  const handleFormAction = useCallback((formData: FormData) => {
    // Validate before submission
    if (!selectedAsset) {
      setSubmitError({ message: t('dispenser_form_select_an_asset_to_dispense') });
      return;
    }

    if (selectedAsset === "BTC") {
      setSubmitError({ message: t('dispenser_form_cannot_create_a_dispenser_for') });
      return;
    }

    if (!isComposableAmount(escrowQuantity, assetDecimals) || !toBigNumber(escrowQuantity).isGreaterThan(0)) {
      setSubmitError({ message: t('dispenser_form_invalid_escrow_quantity') });
      return;
    }

    if (!isComposableAmount(mainchainRate, 8) || !toBigNumber(mainchainRate).isGreaterThan(0)) {
      setSubmitError({ message: t('dispenser_form_invalid_price') });
      return;
    }

    if (!isComposableAmount(giveQuantity, assetDecimals) || !toBigNumber(giveQuantity).isGreaterThan(0)) {
      setSubmitError({ message: t('dispenser_form_invalid_give_quantity') });
      return;
    }

    const cleanEscrow = toBigNumber(escrowQuantity);
    const cleanGive = toBigNumber(giveQuantity);

    if (cleanEscrow.isLessThan(cleanGive)) {
      setSubmitError({ message: t('dispenser_form_escrow_quantity_must_be_greater') });
      return;
    }

    if (assetReady && cleanEscrow.isGreaterThan(toBigNumber(availableBalance))) {
      setSubmitError({ message: t('dispenser_form_insufficient_balance', [selectedAsset, String(availableBalance)]) });
      return;
    }
    setSubmitError(null);
    
    // Create a new FormData object to avoid modifying the original
    const processedFormData = new FormData();
    
    // Copy all fields from the original FormData
    for (const [key, value] of formData.entries()) {
      if (key !== "escrow_quantity" && key !== "mainchainrate" && key !== "give_quantity") {
        processedFormData.append(key, value);
      }
    }
    
    // Add the asset parameter
    processedFormData.append("asset", selectedAsset);

    processedFormData.append("escrow_quantity", escrowQuantity);
    processedFormData.append("mainchainrate", mainchainRate);
    processedFormData.append("give_quantity", giveQuantity);
    
    // Call the original formAction with the processed data
    formAction(processedFormData);
  }, [selectedAsset, escrowQuantity, mainchainRate, giveQuantity, assetDecimals, assetReady, availableBalance, formAction]);

  // Validation for submit button - ensure all required fields have values
  const isFormValid = escrowQuantity.trim() !== "" &&
                      mainchainRate.trim() !== "" &&
                      giveQuantity.trim() !== "" &&
                      selectedAsset.trim() !== "";

  return (
    <ComposerForm
      formAction={handleFormAction}
      submitDisabled={!isFormValid || hasError}
      header={
        selectedAsset && activeAddress && assetDetails ? (
          <BalanceHeader
            balance={{
              asset: selectedAsset,
              quantity_normalized: asDisplayUnits(assetDetails?.spendableBalance ?? availableBalance),
              asset_info: assetDetails.assetInfo ? {
                asset_longname: assetDetails.assetInfo.asset_longname,
                description: assetDetails.assetInfo.description || '',
                issuer: assetDetails.assetInfo.issuer || 'Unknown',
                divisible: assetDetails.assetInfo.divisible,
                locked: assetDetails.assetInfo.locked,
                supply: assetDetails.assetInfo.supply,
              } : {
                asset_longname: null,
                description: "",
                issuer: "",
                divisible: false,
                locked: false,
                supply: "0",
              },
            }}
            className="mt-1 mb-5"
            pendingIncoming={assetDetails.pendingIncoming}
          />
        ) : activeAddress ? (
          <AddressHeader
            address={activeAddress.address}
            walletName={activeWallet?.name ?? activeAddress.name}
            className="mt-1 mb-5"
          />
        ) : null
      }
    >
          {submitError && (
            <ErrorAlert
              message={submitError.message}
              onClose={() => setSubmitError(null)}
            />
          )}
          {assetErrorMessage && <ErrorAlert message={assetErrorMessage} />}
          {!asset && (
            <AssetSelectInput
              selectedAsset={selectedAsset}
              onChange={(next) => {
                setChosenAsset(next);
                setSubmitError(null);
              }}
              label={t('common_asset')}
              description={t('dispenser_form_select_the_asset_to_dispense')}
              showHelpText={showHelpText}
              required
            />
          )}
          <AmountWithMaxInput
            asset={selectedAsset}
            availableBalance={availableBalance}
            value={escrowQuantity}
            onChange={(next) => {
              setEscrowQuantity(next);
              setSubmitError(null);
            }}
            feeRate={feeRate}
            setError={() => {}} // No-op since Composer handles errors
            showHelpText={showHelpText}
            sourceAddress={activeAddress}
            maxAmount={availableBalance}
            label={t('common_escrow_amount')}
            name="escrow_quantity_display"
            description={isDivisible
              ? t('dispenser_form_total_amount_to_lock_in', [String(availableBalance)])
              : t('dispenser_form_total_amount_to_lock_in_2', [String(availableBalance)])}
            disabled={pending}
            autoFocus
            isDivisible={isDivisible}
          />
          <PriceWithSuggestInput
            value={mainchainRate}
            onChange={(next) => {
              setMainchainRate(next);
              setSubmitError(null);
            }}
            tradingPairData={tradingPairData}
            showHelpText={showHelpText}
            label={t('dispenser_form_price_in_bitcoin')}
            name="mainchainrate_display"
            priceDescription={isRefill ? t('dispenser_form_price_is_fixed_for_refills') : t('dispenser_form_btc_required_to_trigger_one')}
            showPairFlip={false}
            disabled={pending || isRefill}
          />
          {/* Hidden field to indicate mainchainrate is always in BTC for normalization */}
          <input type="hidden" name="mainchainrate_asset" value="BTC" />
          <TextField
            label={t('common_amount_per_dispense')}
            id="give_quantity_display"
            name="give_quantity_display"
            type="text"
            inputMode="decimal"
            value={giveQuantity}
            onChange={(e) => {
              const val = e.target.value;
              setGiveQuantity(val);
              setSubmitError(null);
            }}
            required
            placeholder={isDivisible ? "0.00000000" : "0"}
            disabled={pending || isRefill}
            showHelpText={showHelpText}
            description={isRefill
              ? t('dispenser_form_amount_per_dispense_is_fixed')
              : isDivisible
                ? t('dispenser_form_the_quantity_of_the_asset')
                : t('dispenser_form_the_quantity_of_the_asset_2')}
          />
          
    </ComposerForm>
  );
});
