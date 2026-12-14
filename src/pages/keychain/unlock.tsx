import { useEffect, useRef, useState } from "react";
import { FiHelpCircle } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/inputs/password-input";
import { useHeader } from "@/contexts/header-context";
import { useWallet } from "@/contexts/wallet-context";
import { MIN_PASSWORD_LENGTH } from "@/core/encryption/encryption";
import { t } from '@/i18n';
import { awaitsContinuation } from "@/platform/popup";
import { getDisplayVersion } from "@/platform/version";

const PATHS = {
  HELP_URL: "https://youtube.com/droplister",
} as const;

function UnlockPage() {
  const { setHeaderProps } = useHeader();
  const { unlockKeychain } = useWallet();

  const [passwordReady, setPasswordReady] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [isUnlocking, setIsUnlocking] = useState(false);

  const passwordInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setHeaderProps({
      useLogoTitle: true,
      rightButton: {
        icon: <FiHelpCircle className="size-4" aria-hidden="true" />,
        onClick: () => window.open(PATHS.HELP_URL, "_blank"),
        ariaLabel: t('common_help'),
      },
    });
  }, [setHeaderProps]);

  useEffect(() => {
    passwordInputRef.current?.focus();
  }, []);

  async function handleSubmit(e?: React.SubmitEvent<HTMLFormElement>) {
    e?.preventDefault();
    setError(undefined);

    const password = passwordInputRef.current?.value ?? "";

    if (!password) {
      setError(t('common_password_cannot_be_empty'));
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(t('common_password_must_be_at_least', [String(MIN_PASSWORD_LENGTH)]));
      return;
    }

    setIsUnlocking(true);
    let continuing = false;

    try {
      await unlockKeychain(password);
      if (passwordInputRef.current) passwordInputRef.current.value = "";
      setPasswordReady(false);
      // A request is continuing in this window: the background loads its screen here as a new
      // document. Going home first would flash the home page, so stay busy until then.
      continuing = awaitsContinuation();
      // KeychainLockedOnly owns post-unlock navigation, including the saved return location.
    } catch (err) {
      console.error("Error unlocking wallet:", err);
      // Surface rate-limit and vault-integrity diagnostics: showing "Invalid password"
      // would mislead the user into burning more attempts or thinking their password changed.
      setError(
        err instanceof Error && (
          err.message.includes("No wallet")
          || err.message.includes("Too many password attempts")
          || err.message.includes("Invalid keychain data")
          || err.message.includes("Unsupported keychain version")
          || err.message.includes("Stored keychain data is corrupted")
          || err.message.includes("Could not verify whether a keychain already exists")
        )
          ? err.message
          : t('keychain_unlock_invalid_password_please_try_again')
      );
    } finally {
      if (!continuing) setIsUnlocking(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && !isUnlocking) {
      void handleSubmit();
    }
  }

  function handlePasswordChange(e: React.ChangeEvent<HTMLInputElement>) {
    setPasswordReady(e.target.value.length >= MIN_PASSWORD_LENGTH);
  }

  return (
    <section className="flex flex-col h-full" aria-labelledby="unlock-wallet-title">
      <div className="flex-grow flex items-center justify-center p-4">
        <div className="w-full max-w-md mx-auto bg-white rounded-lg shadow-md p-6">
          <h1 id="unlock-wallet-title" className="text-3xl mb-5 flex justify-between items-center">
            <span className="font-bold">{t('common_xcp_wallet')}</span>
            <span>{getDisplayVersion()}</span>
          </h1>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <PasswordInput
              innerRef={passwordInputRef}
              name="password"
              placeholder={t('common_enter_your_password')}
              onChange={handlePasswordChange}
              onKeyDown={handleKeyDown}
              disabled={isUnlocking}
              aria-label={t('keychain_unlock_password')}
              aria-invalid={!!error}
              aria-describedby={error ? "password-error" : undefined}
            />
            {error && (
              <p id="password-error" className="text-red-500 text-sm" role="alert">
                {error}
              </p>
            )}
            <Button
              type="submit"
              fullWidth
              disabled={!passwordReady || isUnlocking}
              aria-label={isUnlocking ? t('keychain_unlock_unlocking') : t('keychain_unlock_unlock')}
            >
              {isUnlocking ? t('keychain_unlock_unlocking') : t('keychain_unlock_unlock')}
            </Button>
          </form>
        </div>
      </div>
    </section>
  );
}

export default UnlockPage;
