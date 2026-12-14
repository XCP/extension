import {
  Combobox,
  ComboboxButton,
  ComboboxInput,
  ComboboxOption,
  ComboboxOptions,
  Label,
} from "@headlessui/react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { FaCheck, FaSpinner, FiChevronDown } from "@/components/icons";
import { useSettings } from "@/contexts/settings-context";

import { t } from '@/i18n';

interface Asset {
  asset: string;
  symbol: string;
  description: string;
  supply: number | string;
}

interface AssetSelectInputProps {
  selectedAsset: string;
  onChange: (asset: string) => void;
  label: string;
  showHelpText?: boolean;
  description?: string;
  required?: boolean;
}

function AssetOptionIcon({ asset }: { asset: string }): ReactElement {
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
 * AssetSelectInput provides a searchable dropdown for selecting Counterparty assets.
 *
 * @param props - The component props
 * @returns A ReactElement representing the asset selection input
 */
export function AssetSelectInput({
  selectedAsset,
  onChange,
  label,
  showHelpText,
  description,
  required = false,
}: AssetSelectInputProps): ReactElement {
  const [query, setQuery] = useState("");
  const [assets, setAssets] = useState<Asset[]>([]);
  const isInitialLoadRef = useRef(true);
  const [isLoading, setIsLoading] = useState(false);
  const { settings } = useSettings();

  useEffect(() => {
    let active = true;
    let timedOut = false;
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const searchAssets = async () => {
      if (query.length < 2) {
        setIsLoading(false);
        if (isInitialLoadRef.current && settings?.pinnedAssets) {
          const pinnedAssetsList = settings.pinnedAssets.map(
            (asset: string) => ({
              asset,
              symbol: asset,
              description: t('asset_asset_select_input_token', [String(asset)]),
              supply: 0,
            }),
          );
          setAssets(pinnedAssetsList);
        } else {
          setAssets([]);
        }
        return;
      }
      isInitialLoadRef.current = false;
      setIsLoading(true);
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10_000);
      try {
        const response = await fetch(
          `https://api.xcp.io/v2/assets?query=${encodeURIComponent(query)}&limit=20`,
          { signal: controller.signal },
        );
        if (!response.ok) {
          throw new Error(`Failed to fetch assets: ${response.status}`);
        }
        const data = await response.json();
        if (!active) return;
        const rows = Array.isArray(data.result) ? data.result : [];
        setAssets(
          rows.map(
            (row: {
              asset: string;
              description?: string | null;
              supply_normalized?: string | null;
            }) => ({
              asset: row.asset,
              symbol: row.asset,
              description: row.description ?? "",
              supply: row.supply_normalized ?? 0,
            }),
          ),
        );
      } catch (error) {
        if (!active) return;
        if (!timedOut && controller.signal.aborted) return;
        console.error("Failed to fetch assets:", error);
        setAssets([]);
      } finally {
        clearTimeout(timeoutId);
        if (active) setIsLoading(false);
      }
    };

    const debounceTimeout = setTimeout(() => void searchAssets(), 300);
    return () => {
      active = false;
      clearTimeout(debounceTimeout);
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [query, settings?.pinnedAssets]);

  const handleComboboxButtonClick = () => {
    if (query.length < 2 && settings?.pinnedAssets) {
      const pinnedAssetsList = settings.pinnedAssets.map((asset: string) => ({
        asset,
        symbol: asset,
        description: t('asset_asset_select_input_token', [String(asset)]),
        supply: 0,
      }));
      setAssets(pinnedAssetsList);
    }
  };

  const handleAssetChange = (asset: string | null) => {
    if (asset) {
      onChange(asset);
    }
  };

  const handleSearch = (searchQuery: string) => {
    setQuery(searchQuery);
    if (searchQuery.length < 2) {
      setIsLoading(false);
    }
  };

  return (
    <div className="relative">
      <Combobox value={selectedAsset} onChange={handleAssetChange}>
        <div className="relative">
          {/* Headless UI's Label, so it is wired to the Combobox input rather than only
              looking like a label. Still renders a <label>, which the input specs select on. */}
          <Label className="block text-sm font-medium text-gray-700">
            {label} {required && <span className="text-red-500">*</span>}
          </Label>
          <div className="relative mt-1">
            <div className="relative w-full cursor-default overflow-hidden rounded-md bg-gray-50 text-left focus:outline-none sm:text-sm">
              <div className="flex items-center">
                {selectedAsset && (
                  <div className="absolute left-3">
                    <AssetOptionIcon asset={selectedAsset} />
                  </div>
                )}
                <ComboboxInput
                  className={`uppercase w-full border border-gray-300 rounded-md bg-gray-50 py-2.5 text-sm leading-5 text-gray-900 outline-none focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-500 ${
                    selectedAsset ? "pl-10" : "pl-3"
                  } pr-10`}
                  onChange={(event) => handleSearch(event.target.value)}
                  displayValue={(asset: string) => asset}
                />
              </div>
              <ComboboxButton
                className="absolute inset-y-0 right-0 flex items-center justify-center px-1 m-1 w-11"
                onClick={handleComboboxButtonClick}
              >
                {isLoading ? (
                  <FaSpinner
                    className="size-4 text-gray-400 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <FiChevronDown
                    className="size-4 text-gray-400"
                    aria-hidden="true"
                  />
                )}
              </ComboboxButton>
            </div>
            {assets.length > 0 && (
              <ComboboxOptions className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-white py-1 text-base shadow-lg ring-1 ring-black ring-opacity-5 focus:outline-none sm:text-sm">
                {assets.map((asset) => (
                  <ComboboxOption
                    key={asset.asset}
                    value={asset.asset}
                    className={({ focus }) =>
                      `relative cursor-pointer select-none py-2.5 pl-10 pr-4 ${
                        focus ? "bg-blue-500 text-white" : "text-gray-900"
                      }`
                    }
                  >
                    {({ selected, focus }) => (
                      <>
                        <span className="absolute inset-y-0 left-0 flex items-center pl-3">
                          <AssetOptionIcon asset={asset.asset} />
                        </span>
                        <span
                          className={`block truncate ${selected ? "font-medium" : "font-normal"}`}
                        >
                          {asset.asset}
                        </span>
                        {selected && (
                          <span
                            className={`absolute inset-y-0 right-0 flex items-center pr-3 ${
                              focus ? "text-white" : "text-blue-500"
                            }`}
                          >
                            <FaCheck className="size-4" aria-hidden="true" />
                          </span>
                        )}
                      </>
                    )}
                  </ComboboxOption>
                ))}
              </ComboboxOptions>
            )}
          </div>
        </div>
      </Combobox>
      {showHelpText && (
        <p className="mt-2 text-sm text-gray-500">
          {description || t('asset_asset_select_input_search_and_select_an_asset')}
        </p>
      )}
    </div>
  );
}
