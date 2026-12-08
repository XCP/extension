import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { ComposerForm } from "@/components/composer/composer-form";
import type { FormValues } from "@/components/composer/form-values";
import { AddressHeader } from "@/components/domain/address/address-header";
import { HashInput } from "@/components/ui/inputs/hash-input";
import { useComposer } from "@/contexts/composer-context-object";
import { fetchDispenserByHash } from "@/core/counterparty/api";
import type { DispenserOptions } from "@/core/counterparty/compose";
import { isFixedRateDispenser } from "@/core/counterparty/oraclePolicy";

import { t } from '@/i18n';

interface DispenserCloseByHashFormProps {
  formAction: (formData: FormData) => void;
  initialFormData: FormValues<DispenserOptions> | null;
  initialTxHash?: string;
}

export function DispenserCloseByHashForm({
  formAction,
  initialFormData,
  initialTxHash,
}: DispenserCloseByHashFormProps): ReactElement {
  const { activeAddress, activeWallet, showHelpText } = useComposer();
  const { pending } = useFormStatus();
  // Not seeded from initialFormData: DispenserOptions carries no transaction hash,
  // and open_address — the only address-shaped field on it — is the dispenser's
  // host, which the hash input rejects as "must be 64 hexadecimal characters".
  const [txHash, setTxHash] = useState<string>(initialTxHash || "");
  const [prevInitialTxHash, setPrevInitialTxHash] = useState(initialTxHash);
  if (prevInitialTxHash !== initialTxHash) {
    setPrevInitialTxHash(initialTxHash);
    if (initialTxHash) setTxHash(initialTxHash);
  }
  const [selectedDispenser, setSelectedDispenser] = useState<any | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const closingOnAnotherAddress =
    !!selectedDispenser && selectedDispenser.source !== activeAddress?.address;

  // Auto-lookup when txHash changes (including initialTxHash on mount/prop update)
  useEffect(() => {
    let cancelled = false;
    const trimmed = txHash.trim();
    const runLookup = async () => {
      if (!trimmed) {
        setSelectedDispenser(null);
        return;
      }
      setIsLoading(true);
      try {
        const dispenser = await fetchDispenserByHash(trimmed);
        if (cancelled) return;
        if (dispenser && dispenser.status === 0 && isFixedRateDispenser(dispenser)) { // STATUS_OPEN
          setSelectedDispenser(dispenser);
        } else {
          setSelectedDispenser(null);
        }
      } catch (err) {
        if (cancelled) return;
        console.error("Failed to fetch dispenser:", err);
        setSelectedDispenser(null);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    const delay = initialTxHash && trimmed === initialTxHash.trim() ? 0 : 500;
    const timeoutId = setTimeout(() => void runLookup(), delay);

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [txHash, initialTxHash]);

  return (
    <ComposerForm
      formAction={formAction}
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
        <div className="py-4 text-center">{t('close_by_hash_form_loading_dispenser_details')}</div>
      ) : (
        <>
          <HashInput
            value={txHash}
            onChange={setTxHash}
            label={t('close_by_hash_form_transaction_hash')}
            hashType="transaction"
            placeholder={t('close_by_hash_form_enter_dispenser_transaction_hash')}
            required={false}
            disabled={pending}
            showHelpText={showHelpText}
            description={t('close_by_hash_form_transaction_hash_of_the_dispenser')}
            showCopyButton={true}
          />
          {selectedDispenser && (
            <div className="mt-2 text-sm text-gray-700 p-3 bg-gray-50 rounded-md">
              <p><strong>{t('close_by_hash_form_asset')}</strong> {selectedDispenser.asset}</p>
              <p><strong>{t('close_by_hash_form_give_quantity')}</strong> {selectedDispenser.give_quantity_normalized}</p>
              <p><strong>{t('close_by_hash_form_escrow_quantity')}</strong> {selectedDispenser.escrow_quantity_normalized}</p>
              <p><strong>{t('close_by_hash_form_price')}</strong> {selectedDispenser.price_normalized}</p>
              <p><strong>{t('close_by_hash_form_source')}</strong> {selectedDispenser.source}</p>
            </div>
          )}
          <input type="hidden" name="asset" value={selectedDispenser?.asset || ""} />
          <input type="hidden" name="status" value="10" />
          {/* open_address names the address the dispenser sits on, and only belongs
              in the request when that is not the address we are signing from. Core
              packs an action address into a close only when it differs from the
              source, so sending our own address here composes a message without one
              and verification fails the close as an open-address mismatch. */}
          {closingOnAnotherAddress && (
            <input
              type="hidden"
              name="open_address"
              value={selectedDispenser?.source ?? ""}
            />
          )}
        </>
      )}
    </ComposerForm>
  );
}
