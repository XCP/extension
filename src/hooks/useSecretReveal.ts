import { useCallback, useEffect, useRef, useState } from "react";
import { MIN_PASSWORD_LENGTH } from "@/core/encryption/encryption";
import { t } from "@/i18n";

const DEFAULT_AUTO_HIDE_MS = 60_000;

interface UseSecretRevealOptions {
  /** The wallet whose secret is being revealed; absent means the route was malformed. */
  walletId: string | undefined;
  /**
   * Retrieves and stores the secret. The password is checked in the background by the same call
   * that returns the secret, never here. Resolve true once the secret is stored, false when the
   * password was wrong. Throw to report any other failure: the thrown message is what the user
   * sees, so throw the message you want shown rather than letting an internal one escape.
   * Supplied by the caller so this hook stays free of context.
   */
  reveal: (password: string) => Promise<boolean>;
  /**
   * Called whenever a revealed secret is automatically hidden (tab hidden, window blurred,
   * timeout elapsed, or unmount) so the page can clear the secret string from state.
   */
  onHide?: () => void;
  /** Maximum time a revealed secret stays on screen before hiding (default 60s, 0 to disable). */
  autoHideMs?: number;
}

interface SecretReveal {
  /** True once reveal has resolved true; the caller swaps the form for the secret. */
  isRevealed: boolean;
  /** True while the password check and secret retrieval are in flight. */
  isPending: boolean;
  submissionError: string;
  /** For errors the page discovers outside the form, e.g. an unusable wallet. */
  setSubmissionError: (message: string) => void;
  clearError: () => void;
  hideSecret: () => void;
  passwordInputRef: React.RefObject<HTMLInputElement | null>;
  formAction: (formData: FormData) => Promise<void>;
}

/**
 * The password gate in front of a revealed secret.
 *
 * The passphrase and private key screens ask the same question in the same order —
 * is there a wallet, is there a password, is it long enough, does it verify — and
 * only then differ in what they reveal. Keeping that sequence in one place is what
 * stops the two screens from drifting into checking different things. Whether the
 * password is right is decided in the background, by the call that returns the secret.
 *
 * Once revealed, the secret is automatically hidden when the document becomes hidden,
 * the window loses focus, or `autoHideMs` elapses (critical for persistent side panels).
 */
export function useSecretReveal({
  walletId,
  reveal,
  onHide,
  autoHideMs = DEFAULT_AUTO_HIDE_MS,
}: UseSecretRevealOptions): SecretReveal {
  const [isRevealed, setIsRevealed] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [submissionError, setSubmissionError] = useState("");
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef(false);
  const wasPendingRef = useRef(false);
  const onHideRef = useRef(onHide);
  useEffect(() => {
    onHideRef.current = onHide;
  }, [onHide]);

  const hideSecret = useCallback(() => {
    setIsRevealed(false);
    onHideRef.current?.();
  }, []);

  useEffect(() => {
    if (!isRevealed) {
      passwordInputRef.current?.focus();
    }
  }, [isRevealed]);

  // Restore focus once the input is re-enabled after an unsuccessful submission.
  useEffect(() => {
    if (wasPendingRef.current && !isPending && !isRevealed) {
      passwordInputRef.current?.focus();
    }
    wasPendingRef.current = isPending;
  }, [isPending, isRevealed]);

  useEffect(() => {
    if (!isRevealed) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hideSecret();
      }
    };
    const handleBlur = () => {
      hideSecret();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleBlur);
    const timer = autoHideMs > 0 ? setTimeout(hideSecret, autoHideMs) : null;

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleBlur);
      if (timer !== null) clearTimeout(timer);
    };
  }, [isRevealed, autoHideMs, hideSecret]);

  useEffect(() => {
    return () => {
      onHideRef.current?.();
    };
  }, []);

  async function formAction(formData: FormData): Promise<void> {
    if (pendingRef.current) return;
    setSubmissionError("");

    const password = formData.get("password") as string;
    if (!walletId) {
      setSubmissionError(t('secret_reveal_invalid_wallet'));
      return;
    }
    if (!password) {
      setSubmissionError(t('common_password_is_required'));
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setSubmissionError(t('common_password_must_be_at_least', [String(MIN_PASSWORD_LENGTH)]));
      return;
    }

    pendingRef.current = true;
    setIsPending(true);
    let lostFocusDuringReveal = false;
    const markLostFocus = () => {
      lostFocusDuringReveal = true;
    };
    window.addEventListener("blur", markLostFocus);
    try {
      let revealed = false;
      try {
        revealed = await reveal(password);
      } catch (err) {
        // A failed reveal is never a revealed secret, whatever failed.
        if (passwordInputRef.current) passwordInputRef.current.value = "";
        setSubmissionError(
          err instanceof Error ? err.message : t('secret_reveal_failed')
        );
        return;
      }
      if (!revealed) {
        if (passwordInputRef.current) passwordInputRef.current.value = "";
        setSubmissionError(t('secret_reveal_incorrect_password'));
        return;
      }
      if (lostFocusDuringReveal || document.visibilityState === "hidden") {
        if (passwordInputRef.current) passwordInputRef.current.value = "";
        onHideRef.current?.();
        return;
      }
      setIsRevealed(true);
    } finally {
      window.removeEventListener("blur", markLostFocus);
      pendingRef.current = false;
      setIsPending(false);
    }
  }

  return {
    isRevealed,
    isPending,
    submissionError,
    setSubmissionError,
    clearError: () => setSubmissionError(""),
    hideSecret,
    passwordInputRef,
    formAction,
  };
}
