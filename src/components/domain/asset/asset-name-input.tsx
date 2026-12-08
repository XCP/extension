import { Description, Field, Input, Label } from "@headlessui/react";
import { type Ref, useEffect, useRef, useState } from "react";
import { FiRefreshCw } from "@/components/icons";
import { useWallet } from "@/contexts/wallet-context";
import { fetchAssetDetails } from "@/core/counterparty/api";
import { CounterpartyApiError } from "@/core/errors";
import { generateRandomNumericAsset, validateAssetName } from "@/core/validation/asset";

import { t } from '@/i18n';

/**
 * The asset, or null when the node says there is none. The API answers an unknown asset with
 * HTTP 404; any other failure (offline, timeout, 5xx, rate limit) is rethrown, because it says
 * nothing about whether the name is taken.
 */
async function fetchAssetOrNull(name: string) {
  try {
    return await fetchAssetDetails(name);
  } catch (error) {
    if (error instanceof CounterpartyApiError && error.statusCode === 404) return null;
    throw error;
  }
}

interface AssetNameInputProps {
  value: string;
  onChange: (value: string) => void;
  onValidationChange?: (isValid: boolean, error?: string) => void;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  showHelpText?: boolean;
  className?: string;
  name?: string;
  label?: string;
  helpText?: string;
  isSubasset?: boolean;
  parentAsset?: string;
  autoFocus?: boolean;
  /** Show button to generate random numeric asset name (only for non-subassets) */
  showRandomNumeric?: boolean;
  ref?: Ref<HTMLInputElement>;
}


export function AssetNameInput({
  value,
  onChange,
  onValidationChange,
  placeholder,
  required = true,
  disabled = false,
  showHelpText = false,
  className = "",
  name = "asset",
  label = t('common_asset_name'),
  helpText,
  isSubasset = false,
  parentAsset = "",
  autoFocus = false,
  showRandomNumeric = false,
  ref,
}: AssetNameInputProps) {
    const { activeAddress } = useWallet();
    const [isChecking, setIsChecking] = useState(false);
    const [availabilityError, setAvailabilityError] = useState<string | undefined>();
    const [isValid, setIsValid] = useState(false);
    const [trackedEmpty, setTrackedEmpty] = useState(!value);
    if (!value && !trackedEmpty) {
      setTrackedEmpty(true);
      setAvailabilityError(undefined);
      setIsChecking(false);
      setIsValid(false);
    } else if (value && trackedEmpty) {
      setTrackedEmpty(false);
    }
    const debounceTimeout = useRef<NodeJS.Timeout | undefined>(undefined);
    const inputRef = useRef<HTMLInputElement>(null);

    // Auto-focus on mount if requested
    useEffect(() => {
      if (autoFocus && inputRef.current) {
        inputRef.current.focus();
      }
    }, [autoFocus]);

    // Check asset availability when value changes (debounced)
    useEffect(() => {
      // Clear any existing timeout
      if (debounceTimeout.current) {
        clearTimeout(debounceTimeout.current);
      }

      if (!value) {
        return;
      }

      // A check answers after its debounce and a network read. Once the value (or anything else
      // this effect reads) has changed, its answer is about a name no longer in the field, and it
      // must not report on the current one.
      let cancelled = false;

      // Set up new debounced check
      const check = async () => {
        // Only check availability if the format is valid
        const validation = validateAssetName(value, isSubasset);
        if (!validation.isValid) {
          setAvailabilityError(undefined);
          setIsChecking(false);
          setIsValid(false);
          return;
        }

        setIsChecking(true);
        try {
          // For subassets, check parent asset ownership and status
          if (isSubasset && value.includes('.')) {
            const [parentName] = value.split('.');

            // Check if parent asset exists and get its details
            const parentAssetInfo = await fetchAssetOrNull(parentName!);
            if (cancelled) return;
            if (!parentAssetInfo || !parentAssetInfo.asset) {
              setAvailabilityError(t('asset_asset_name_input_parent_asset_does_not_exist'));
              setIsValid(false);
              if (onValidationChange) {
                onValidationChange(false, t('asset_asset_name_input_parent_asset_does_not_exist'));
              }
              return;
            }

            // Ownership follows `owner`, not `issuer`. Core writes `issuer` once, at first issuance,
            // and every ASSET_TRANSFER moves `owner` alone; core's own `issuance.validate` accepts a
            // subasset from whoever holds the parent now. Checking `issuer` marked every subasset
            // name red for the address that received the parent. Never-transferred assets, and
            // older API responses without `owner`, still resolve through `issuer`.
            const parentOwner = parentAssetInfo.owner ?? parentAssetInfo.issuer;
            if (activeAddress && parentOwner !== activeAddress.address) {
              setAvailabilityError(t('asset_asset_name_input_you_don_t_own_the'));
              setIsValid(false);
              if (onValidationChange) {
                onValidationChange(false, t('asset_asset_name_input_you_don_t_own_the'));
              }
              return;
            }

            // Note: Locked parent assets CAN issue subassets, so we don't check for locked status
          }

          // Check if asset already exists
          const assetInfo = await fetchAssetOrNull(value);
          if (cancelled) return;
          // If we get asset info back, it exists
          if (assetInfo && assetInfo.asset) {
            setAvailabilityError(t('asset_asset_name_input_asset_name_already_taken'));
            setIsValid(false);
            if (onValidationChange) {
              onValidationChange(false, t('asset_asset_name_input_asset_name_already_taken'));
            }
          } else {
            setAvailabilityError(undefined);
            setIsValid(true);
            if (onValidationChange) {
              onValidationChange(true);
            }
          }
        } catch (_error) {
          // Not a "no such asset" answer (those come back as null above): the node could not be
          // asked, so nothing is known about the name, and it must not be called available.
          if (cancelled) return;
          setAvailabilityError(t('asset_asset_name_input_availability_check_failed'));
          setIsValid(false);
          if (onValidationChange) {
            onValidationChange(false, t('asset_asset_name_input_availability_check_failed'));
          }
        } finally {
          if (!cancelled) setIsChecking(false);
        }
      };
      debounceTimeout.current = setTimeout(() => void check(), 500); // 500ms debounce

      // Cleanup function
      return () => {
        cancelled = true;
        if (debounceTimeout.current) {
          clearTimeout(debounceTimeout.current);
        }
      };
    }, [value, isSubasset, onValidationChange, activeAddress]);

    // A new name has not been checked yet: until its check answers, the previous name's
    // "available" must not stand for it, here or in the parent's submit gate.
    const withdrawAvailability = () => {
      setIsValid(false);
      onValidationChange?.(false);
    };

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      let newValue = e.target.value;

      // If we have a frozen parent asset prefix, ensure it's preserved
      if (parentAsset && isSubasset) {
        const prefix = `${parentAsset}.`;
        if (!newValue.startsWith(prefix)) {
          // If they've deleted part of the prefix, restore it
          if (newValue.length < prefix.length) {
            newValue = prefix;
          } else {
            // They might be trying to type the parent name, skip it
            const withoutPrefix = newValue.replace(new RegExp(`^${parentAsset}\\.?`), '');
            newValue = prefix + withoutPrefix;
          }
        }
      }

      // Smart casing: uppercase parent asset, preserve case for subasset
      if (newValue.includes('.')) {
        const dotIndex = newValue.indexOf('.');
        const parentPart = newValue.substring(0, dotIndex).toUpperCase();
        const childPart = newValue.substring(dotIndex);
        newValue = parentPart + childPart;
      } else if (!isSubasset) {
        // No dot and not a subasset, uppercase everything (regular asset)
        newValue = newValue.toUpperCase();
      }

      onChange(newValue);
      if (newValue !== value) withdrawAvailability();

      // Immediate format validation
      if (onValidationChange) {
        const validation = validateAssetName(newValue, isSubasset);
        if (!validation.isValid) {
          onValidationChange(false, validation.error);
        }
      }
    };

    // Handle keyboard navigation when frozen parent is present
    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (parentAsset && isSubasset) {
        const prefix = `${parentAsset}.`;
        const target = e.currentTarget;
        const selectionStart = target.selectionStart || 0;

        // Prevent backspace/delete from removing the prefix
        if ((e.key === 'Backspace' || e.key === 'Delete') && selectionStart <= prefix.length) {
          if (value === prefix) {
            e.preventDefault();
          } else if (selectionStart < prefix.length) {
            e.preventDefault();
            // Move cursor to after the dot
            target.setSelectionRange(prefix.length, prefix.length);
          }
        }

        // Prevent left arrow from going into the prefix
        if (e.key === 'ArrowLeft' && selectionStart <= prefix.length) {
          e.preventDefault();
          target.setSelectionRange(prefix.length, prefix.length);
        }

        // On Home key, go to start of editable part
        if (e.key === 'Home') {
          e.preventDefault();
          target.setSelectionRange(prefix.length, prefix.length);
        }
      }
    };

    // Validate the current value
    const validation = validateAssetName(value, isSubasset);
    const hasError = value && (!validation.isValid || !!availabilityError);
    const errorMessage = availabilityError || validation.error;
    const showGreenBorder = value && isValid && !hasError && !isChecking;

    // Determine placeholder based on context
    const defaultPlaceholder = isSubasset
      ? (parentAsset ? `${parentAsset}.subasset` : "PARENT.subasset")
      : t('asset_asset_name_input_enter_an_asset_name');

    // Determine help text - user-friendly messages
    let displayText = "";
    if (errorMessage) {
      displayText = errorMessage;
    } else if (!value) {
      displayText = isSubasset ? t('asset_asset_name_input_enter_a_subasset_name') : t('asset_asset_name_input_enter_an_asset_name');
    } else if (isChecking) {
      displayText = t('asset_asset_name_input_checking_availability');
    } else if (showGreenBorder) {
      displayText = t('asset_asset_name_input_asset_name_is_available');
    } else if (helpText) {
      displayText = helpText;
    }

    const handleRandomNumeric = () => {
      const randomAsset = generateRandomNumericAsset();
      onChange(randomAsset);
      withdrawAvailability();
      inputRef.current?.focus();
    };

    return (
      <Field>
        <div className="flex items-center justify-between">
          <Label htmlFor={name} className="text-sm font-medium text-gray-700">
            {label} {required && <span className="text-red-500">*</span>}
          </Label>
          {showRandomNumeric && !isSubasset && (
            <button
              type="button"
              onClick={handleRandomNumeric}
              disabled={disabled}
              aria-label={t('asset_asset_name_input_generate_random_numeric_asset_name')}
              className="text-xs text-blue-600 hover:text-blue-800 disabled:text-gray-400 cursor-pointer font-mono flex items-center gap-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              <FiRefreshCw className="size-2" aria-hidden="true" />
              A123
            </button>
          )}
        </div>
        <div className="relative">
          <Input
            ref={(el: HTMLInputElement | null) => {
              inputRef.current = el;
              if (ref) {
                if (typeof ref === 'function') {
                  ref(el);
                } else {
                  ref.current = el;
                }
              }
            }}
            id={name}
            type="text"
            name={name}
            value={value}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            required={required}
            placeholder={placeholder || defaultPlaceholder}
            disabled={disabled}
            className={`mt-1 block w-full p-2.5 rounded-md border bg-gray-50 outline-none focus-visible:ring-2 ${
              hasError
                ? "border-red-500 focus:border-red-500 focus-visible:ring-red-500"
                : showGreenBorder
                  ? "border-green-500 focus:border-green-500 focus-visible:ring-green-500"
                  : "border-gray-300 focus:border-blue-500 focus-visible:ring-blue-500"
            } ${className}`}
          />
          {isChecking && (
            <div className="absolute right-2 top-1/2 -translate-y-1/2">
              <div className="animate-spin size-4 border-2 border-gray-500 border-t-transparent rounded-full"></div>
            </div>
          )}
        </div>
        {showHelpText && displayText && (
          <Description className={`mt-1 text-sm ${
            hasError ? 'text-red-600' : showGreenBorder ? 'text-green-600' : 'text-gray-500'
          }`}>
            {displayText}
          </Description>
        )}
      </Field>
    );
}