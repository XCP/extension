import {
  Field,
  Label,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
} from "@headlessui/react";
import { useActionState, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { FiX } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ErrorAlert } from "@/components/ui/error-alert";
import { CheckboxInput } from "@/components/ui/inputs/checkbox-input";
import { PasswordInput } from "@/components/ui/inputs/password-input";
import { useHeader } from "@/contexts/header-context";
import { useWallet } from "@/contexts/wallet-context";
import { AddressFormat, DEFAULT_ADDRESS_FORMAT } from "@/core/bitcoin/addressFormat";
import { isPasswordRateLimitError, MIN_PASSWORD_LENGTH } from "@/core/encryption/encryption";
import { validatePrivateKeyFormat } from "@/core/validation/privateKey";
import { t } from '@/i18n';
import { analytics } from "@/platform/fathom";
import { clearImportedKeyFromClipboard, hasImportClipboardAccess, requestImportClipboardAccess } from "@/platform/importClipboard";

const PATHS = {
  BACK: "/keychain/wallets/add",
  SUCCESS: "/index",
} as const;

function ImportPrivateKeyPage() {
  const navigate = useNavigate();
  const { setHeaderProps } = useHeader();
  const { createPrivateKeyWallet, verifyPassword } = useWallet();

  const [addressFormat, setAddressFormat] = useState<AddressFormat>(DEFAULT_ADDRESS_FORMAT);
  const [privateKeyReady, setPrivateKeyReady] = useState(false);
  const [isConfirmed, setIsConfirmed] = useState(false);
  const [passwordReady, setPasswordReady] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);

  const [clearClipboard, setClearClipboard] = useState(false);
  const [clipboardAccessPending, setClipboardAccessPending] = useState(true);
  const [clipboardPermissionDenied, setClipboardPermissionDenied] = useState(false);
  const [importedWithClipboardWarning, setImportedWithClipboardWarning] = useState(false);

  const privateKeyInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const addressTypes = [
    { value: AddressFormat.P2PKH, label: t('setup_import_private_key_legacy'), hint: "1..." },
    { value: AddressFormat.P2SH_P2WPKH, label: t('setup_import_private_key_nested_segwit'), hint: "3..." },
    { value: AddressFormat.P2WPKH, label: t('setup_import_private_key_native_segwit'), hint: t('setup_import_private_key_bc1q') },
    { value: AddressFormat.P2TR, label: t('setup_import_private_key_taproot'), hint: t('setup_import_private_key_bc1p') },
  ] as const;

  const [state, formAction, isPending] = useActionState(
    async (_prevState: { error: string | null }, formData: FormData) => {
      const privateKey = formData.get("private-key") as string;
      const password = formData.get("password") as string;

      if (!privateKey) {
        return { error: t('setup_import_private_key_private_key_is_required') };
      }

      const validation = validatePrivateKeyFormat(privateKey);
      if (!validation.isValid) {
        return { error: validation.error || t('setup_import_private_key_invalid_private_key_format') };
      }

      if (!isConfirmed) {
        return { error: t('setup_import_private_key_please_confirm_you_have_backed') };
      }

      if (!password) {
        return { error: t('common_password_is_required') };
      }

      try {
        const isValid = await verifyPassword(password);
        if (!isValid) {
          return { error: t('common_password_does_not_match') };
        }
      } catch (err) {
        return {
          error: isPasswordRateLimitError(err)
            ? err.message
            : t('common_password_verification_failed'),
        };
      }

      try {
        await createPrivateKeyWallet(privateKey.trim(), password, undefined, addressFormat);
      } catch (error) {
        let errorMessage = t('setup_import_private_key_failed_to_import_private_key');
        if (error instanceof Error) {
          errorMessage +=
            error.message.includes("Invalid private key")
              ? t('setup_import_private_key_the_private_key_format_is')
              : error.message.includes("already exists")
                ? t('setup_import_private_key_this_private_key_has_already')
                : error.message;
        } else {
          errorMessage += t('setup_import_private_key_please_check_your_input_and');
        }
        return { error: errorMessage };
      }

      // Import is complete. Clipboard errors must not invite another import attempt.
      if (privateKeyInputRef.current) privateKeyInputRef.current.value = '';
      if (passwordInputRef.current) passwordInputRef.current.value = '';
      formData.delete('private-key');
      formData.delete('password');
      void analytics.track('private_key_imported');
      if (clearClipboard && await clearImportedKeyFromClipboard(privateKey) === 'unavailable') {
        setImportedWithClipboardWarning(true);
      } else {
        void navigate(PATHS.SUCCESS);
      }
      return { error: null };
    },
    { error: null }
  );

  const canSubmit = isConfirmed && passwordReady && !isPending && !clipboardAccessPending;

  useEffect(() => {
    if (state.error) setErrorDismissed(false);
  }, [state.error]);

  useEffect(() => {
    setHeaderProps({
      title: t('setup_import_private_key_import_key'),
      onBack: () => void navigate(PATHS.BACK),
      rightButton: {
        icon: <FiX className="size-4" aria-hidden="true" />,
        onClick: () => void navigate(PATHS.SUCCESS),
        ariaLabel: t('common_close'),
      },
    });
  }, [setHeaderProps, navigate]);

  useEffect(() => {
    privateKeyInputRef.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    void hasImportClipboardAccess().then(granted => {
      if (active) {
        setClearClipboard(granted);
        setClipboardAccessPending(false);
      }
    });
    return () => { active = false; };
  }, []);

  async function handleClipboardChange(checked: boolean) {
    setClipboardPermissionDenied(false);
    if (!checked) {
      setClearClipboard(false);
      return;
    }
    // Request before any await: optional permission prompts require a user gesture.
    const request = requestImportClipboardAccess();
    setClipboardAccessPending(true);
    const granted = await request;
    setClearClipboard(granted);
    setClipboardPermissionDenied(!granted);
    setClipboardAccessPending(false);
  }

  function handlePrivateKeyChange(e: React.ChangeEvent<HTMLInputElement>) {
    setPrivateKeyReady(e.target.value.trim().length > 0);
  }

  function handleCheckboxChange(checked: boolean) {
    setIsConfirmed(checked);
    if (checked) {
      setTimeout(() => passwordInputRef.current?.focus(), 50);
    }
  }

  function handlePasswordChange(e: React.ChangeEvent<HTMLInputElement>) {
    setPasswordReady(e.target.value.length >= MIN_PASSWORD_LENGTH);
  }

  if (importedWithClipboardWarning) {
    return (
      <section className="flex-grow p-4 space-y-4">
        <p role="status">{t('setup_import_private_key_clipboard_warning')}</p>
        <Button fullWidth onClick={() => void navigate(PATHS.SUCCESS)}>{t('common_continue')}</Button>
      </section>
    );
  }

  return (
    <section className="flex-grow overflow-y-auto p-4" aria-labelledby="import-private-key-title">
      <div className="w-full max-w-md mx-auto bg-white rounded-lg shadow-md p-6">
        {state.error && !errorDismissed && (
          <ErrorAlert message={state.error} onClose={() => setErrorDismissed(true)} />
        )}
        <h2 id="import-private-key-title" className="text-2xl font-bold mb-2">{t('common_import_private_key')}</h2>
        <p className="mb-5" id="import-instructions">{t('setup_import_private_key_enter_your_private_key_to')}</p>
        <form
          action={formAction}
          className="space-y-4"
          aria-describedby="import-instructions"
          onSubmit={(e) => { if (!canSubmit) e.preventDefault(); }}
        >
          <div className="bg-gray-100 rounded-lg pt-2 pb-4 p-2 space-y-4">
            <Field>
              <Label className="block text-sm font-medium text-gray-700">
                
                {t('common_address_type')} <span className="text-red-500">*</span>
              </Label>
              <div className="mt-1 relative">
                <input type="hidden" name="address-type" value={addressFormat} />
                <Listbox value={addressFormat} onChange={setAddressFormat} disabled={isPending}>
                  <ListboxButton className="w-full p-2.5 text-left rounded-md border border-gray-200 bg-white outline-none focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-500 cursor-pointer disabled:cursor-not-allowed">
                    {({ value }) => {
                      const selected = addressTypes.find((type) => type.value === value);
                      return (
                        <div className="flex justify-between items-center">
                          <span>{selected?.label}</span>
                          <span className="text-gray-500 font-mono text-sm">{selected?.hint}</span>
                        </div>
                      );
                    }}
                  </ListboxButton>
                  <ListboxOptions className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-md shadow-lg max-h-60 overflow-auto">
                    {addressTypes.map((type) => (
                      <ListboxOption
                        key={type.value}
                        value={type.value}
                        className={({ focus, selected }) =>
                          `p-2.5 cursor-pointer select-none ${focus ? "bg-blue-500 text-white" : "text-gray-900"} ${selected ? "font-medium" : ""}`
                        }
                      >
                        {({ selected, focus }) => (
                          <div className="flex justify-between items-center">
                            <span className={selected ? "font-medium" : ""}>{type.label}</span>
                            <span className={`font-mono text-sm ${focus ? "text-blue-100" : "text-gray-500"}`}>{type.hint}</span>
                          </div>
                        )}
                      </ListboxOption>
                    ))}
                  </ListboxOptions>
                </Listbox>
              </div>
            </Field>

            <Field>
              <Label className="block text-sm font-medium text-gray-700">
                
                {t('common_private_key')} <span className="text-red-500">*</span>
              </Label>
              <div className="mt-1">
                <PasswordInput
                  innerRef={privateKeyInputRef}
                  name="private-key"
                  placeholder={t('setup_import_private_key_enter_your_private_key')}
                  disabled={isPending}
                  onChange={handlePrivateKeyChange}
                />
              </div>
            </Field>
          </div>
          <CheckboxInput
            name="confirmed"
            label={t('setup_import_private_key_i_have_backed_up_this')}
            disabled={isPending || !privateKeyReady}
            checked={isConfirmed}
            onChange={handleCheckboxChange}
          />
          <CheckboxInput
            name="clear-clipboard"
            label={t('setup_import_private_key_clear_clipboard')}
            disabled={isPending || clipboardAccessPending}
            checked={clearClipboard}
            onChange={(checked) => void handleClipboardChange(checked)}
          />
          {clipboardPermissionDenied && (
            <p role="status" className="text-sm text-gray-600">{t('setup_import_private_key_clipboard_permission_denied')}</p>
          )}
          {isConfirmed && (
            <>
              <PasswordInput
                innerRef={passwordInputRef}
                name="password"
                placeholder={t('common_confirm_your_password')}
                disabled={isPending}
                onChange={handlePasswordChange}
              />
              <Button
                type="submit"
                fullWidth
                disabled={!canSubmit}
              >
                {isPending ? t('common_importing') : t('common_continue')}
              </Button>
            </>
          )}
        </form>
      </div>
      {!isConfirmed && (
        <Button
          variant="youtube"
          href="https://youtu.be/FxJKsmdtU-8"
        >
          {t('setup_import_private_key_watch_tutorial_how_to_import')}
        </Button>
      )}
    </section>
  );
}

export default ImportPrivateKeyPage;
