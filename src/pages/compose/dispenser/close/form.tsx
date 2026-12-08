import {
  Description,
  Field,
  Label,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
} from "@headlessui/react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";
import { useFormStatus } from "react-dom";
import { ComposerForm } from "@/components/composer/composer-form";
import type { FormValues } from "@/components/composer/form-values";
import { AddressHeader } from "@/components/domain/address/address-header";
import { FaCheck, FaCopy, FiChevronDown } from "@/components/icons";
import { useComposer } from "@/contexts/composer-context-object";
import type { DispenserOptions } from "@/core/counterparty/compose";
import { useAddressDispensers } from "@/hooks/useAddressDispensers";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";

import { t } from '@/i18n';

interface DispenserCloseFormProps {
  formAction: (formData: FormData) => void;
  initialFormData: FormValues<DispenserOptions> | null;
  initialAsset?: string;
}

function DispenserAssetIcon({ asset }: { asset: string }): ReactElement {
  return (
    <img
      src={`https://cdn.xcp.io/img/icon/${encodeURIComponent(asset)}`}
      alt={t('close_form_icon', [String(asset)])}
      className="size-5 rounded-full"
      onError={(e) => {
        (e.target as HTMLImageElement).style.display = "none";
      }}
    />
  );
}

/**
 * Form for closing dispensers using React 19 Actions.
 */
export function DispenserCloseForm({
  formAction,
  initialFormData,
  initialAsset,
}: DispenserCloseFormProps): ReactElement {
  // Context hooks
  const { activeAddress, activeWallet, showHelpText } = useComposer();

  // Form status
  const { pending } = useFormStatus();
  const { copy, isCopied } = useCopyToClipboard();

  // Form state
  const [selectedTxHash, setSelectedTxHash] = useState<string | null>(null);
  const address = activeAddress?.address;
  const asset = initialAsset || initialFormData?.asset || "";
  const page = useAddressDispensers(address, asset);
  const dispensers = page.data;
  const isLoading = page.isLoading;
  const relevantDispensers = useMemo(
    () => (asset ? dispensers.filter((d) => d.asset === asset) : dispensers),
    [dispensers, asset],
  );
  const selectedDispenser = relevantDispensers.find(
    (d) => d.tx_hash === selectedTxHash,
  );

  // Arriving from a dispenser card narrows the list to one; select it so the
  // asset is submitted without the user re-picking what they already picked.
  useEffect(() => {
    const only = relevantDispensers.length === 1 ? relevantDispensers[0] : null;
    if (only) setSelectedTxHash(only.tx_hash);
  }, [relevantDispensers]);

  return (
    <ComposerForm
      formAction={formAction}
      submitDisabled={isLoading || !selectedDispenser}
      header={
        activeAddress && (
          <AddressHeader
            address={activeAddress.address}
            walletName={activeWallet?.name ?? ""}
            className="mt-1 mb-5"
          />
        )
      }
    >
      {isLoading ? (
        <div className="py-4 text-center">{t('common_loading_dispensers')}</div>
      ) : (
        <Field>
          <Label className="block text-sm font-medium text-gray-700">
            
            {t('common_dispenser')} <span className="text-red-500">*</span>
          </Label>
          {relevantDispensers.length === 0 ? (
            <div className="relative w-full mt-1 cursor-not-allowed rounded-lg bg-gray-100 py-2.5 pl-3 pr-10 text-left border border-gray-300 text-gray-500 sm:text-sm">
              <span className="block truncate">
                {page.error ? t('dispenser_list_unavailable') : asset ? t('close_form_no_open_dispensers_found_for', [String(asset)]) : t('close_form_no_open_dispensers_found_for_2')}
              </span>
              <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2">
                <FiChevronDown
                  className="size-4 text-gray-400"
                  aria-hidden="true"
                />
              </span>
            </div>
          ) : (
            <>
              <Listbox
                value={selectedTxHash}
                onChange={setSelectedTxHash}
                disabled={pending}
              >
                <div className="relative mt-1">
                  <ListboxButton className="relative w-full cursor-pointer rounded-lg bg-gray-50 py-2.5 pl-3 pr-10 text-left border border-gray-200 outline-none focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-500 text-base disabled:bg-gray-100 disabled:cursor-not-allowed">
                    <div className="flex items-center">
                      {selectedDispenser?.asset && (
                        <DispenserAssetIcon asset={selectedDispenser.asset} />
                      )}
                      <span
                        className={`block truncate ${selectedDispenser ? "ml-2" : ""}`}
                      >
                        {selectedDispenser
                          ? selectedDispenser.asset
                          : t('close_form_select_a_dispenser')}
                      </span>
                    </div>
                    <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2">
                      <FiChevronDown
                        className="size-4 text-gray-400"
                        aria-hidden="true"
                      />
                    </span>
                  </ListboxButton>
                  <ListboxOptions onScroll={event => {
                    const list = event.currentTarget;
                    if (list.scrollHeight - list.scrollTop - list.clientHeight < 100) page.loadMore();
                  }} className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-white py-1 text-base shadow-lg ring-1 ring-black ring-opacity-5 focus:outline-none sm:text-sm">
                    {relevantDispensers.map((dispenser) => (
                      <ListboxOption
                        key={dispenser.tx_hash}
                        value={dispenser.tx_hash}
                        className={({ focus }) =>
                          `relative cursor-pointer select-none py-2.5 pl-10 pr-4 ${focus ? "bg-blue-500 text-white" : "text-gray-900"}`
                        }
                      >
                        {({ selected, focus }) => (
                          <>
                            <div className="flex items-center">
                              <span className="absolute inset-y-0 left-0 flex items-center pl-3">
                                <DispenserAssetIcon asset={dispenser.asset} />
                              </span>
                              <span
                                className={`ml-2 block truncate ${selected ? "font-medium" : "font-normal"}`}
                              >
                                {dispenser.asset}
                              </span>
                            </div>
                            {selected && (
                              <span
                                className={`absolute inset-y-0 right-0 flex items-center pr-3 ${focus ? "text-white" : "text-blue-500"}`}
                              >
                                <FaCheck
                                  className="size-4"
                                  aria-hidden="true"
                                />
                              </span>
                            )}
                          </>
                        )}
                      </ListboxOption>
                    ))}
                    {page.isFetchingMore && <div role="presentation" className="py-2 text-center text-gray-500">{t('pagination_loading_more')}</div>}
                  </ListboxOptions>
                </div>
              </Listbox>
              {/* The asset is what identifies the dispenser to close, so it has
                  to come from the selection, not from the route. */}
              <input
                type="hidden"
                name="asset"
                value={selectedDispenser?.asset ?? ""}
              />
              <input type="hidden" name="status" value="10" />
              {selectedDispenser && (
                <div className="mt-3 text-sm p-3 bg-gray-50 rounded-md border border-gray-200 space-y-2">
                  <div className="flex justify-between">
                    <span className="text-gray-500">{t('close_form_remaining')}</span>
                    <span className="font-medium text-gray-900">
                      {selectedDispenser.give_remaining_normalized}{" "}
                      {selectedDispenser.asset}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">{t('common_price')}</span>
                    <span className="font-medium text-gray-900">
                      {selectedDispenser.satoshirate_normalized} BTC
                    </span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500">{t('common_tx_hash')}</span>
                    <button
                      type="button"
                      onClick={() => void copy(selectedDispenser.tx_hash)}
                      className="flex items-center gap-1.5 font-mono text-xs text-gray-600 hover:text-gray-900"
                    >
                      {selectedDispenser.tx_hash.substring(0, 8)}…
                      {selectedDispenser.tx_hash.slice(-6)}
                      {isCopied(selectedDispenser.tx_hash) ? (
                        <FaCheck className="size-3 text-green-500" />
                      ) : (
                        <FaCopy className="size-3" />
                      )}
                    </button>
                  </div>
                  <input
                    type="hidden"
                    name="give_remaining_normalized"
                    value={selectedDispenser.give_remaining_normalized}
                  />
                </div>
              )}
              {showHelpText && (
                <Description className="mt-2 text-sm text-gray-500">
                  {t('close_form_select_the_dispenser_you_want')}
                </Description>
              )}
            </>
          )}
        </Field>
      )}
      <div className="py-2 text-center text-sm">
        {page.error ? (
          <div role="alert">
            <p>{t('dispenser_more_failed')}</p>
            <button type="button" onClick={page.retry} className="text-blue-600 underline" disabled={pending}>{t('common_retry')}</button>
          </div>
        ) : page.isFetchingMore ? t('pagination_loading_more') : page.hasMore ? (
          <button type="button" onClick={page.loadMore} className="text-blue-600 underline" disabled={pending || isLoading}>{t('dispenser_load_more')}</button>
        ) : null}
      </div>
    </ComposerForm>
  );
}
