import { useCallback, useEffect, useRef, useState } from "react";
import { analytics } from "@/platform/fathom";

const DEFAULT_FEEDBACK_MS = 2000;
const DEFAULT_AUTO_CLEAR_MS = 30000; // 30 seconds

/**
 * Clipboard copy with visual feedback state and best-effort auto-clear.
 *
 * Uses navigator.clipboard.writeText. Automatically clears the clipboard after a timeout
 * while this extension document remains open (or immediately on in-document React unmount).
 * Note: MV3 popups terminate their JS timers when the user closes the popup, so auto-clear
 * cannot run in the background once the popup document itself is destroyed.
 *
 * @param feedbackMs - Duration to show "copied" state (default 2000ms)
 * @param autoClearMs - Duration before clearing clipboard while document is open (default 30000ms, 0 to disable)
 * @returns Object with copy function and state helpers
 *
 * @example
 * const { copy, copiedText, isCopied } = useCopyToClipboard();
 *
 * <button onClick={() => copy(address)}>
 *   {isCopied(address) ? <CheckIcon /> : <CopyIcon />}
 * </button>
 */
export function useCopyToClipboard(
  feedbackMs: number = DEFAULT_FEEDBACK_MS,
  autoClearMs: number = DEFAULT_AUTO_CLEAR_MS
) {
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cleanup timeouts on in-document unmount. A pending auto-clear fires immediately
  // while the document is still active, so navigating to another route does not leave
  // the copied value on the clipboard past the timeout.
  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      if (autoClearRef.current) {
        clearTimeout(autoClearRef.current);
        navigator.clipboard?.writeText("").catch(() => {
          // Silently fail - clipboard may not be accessible
        });
      }
    };
  }, []);

  const copy = useCallback(async (text: string): Promise<boolean> => {
    // Clear any existing timeouts
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
    }
    if (autoClearRef.current) {
      clearTimeout(autoClearRef.current);
    }

    try {
      // Chrome extension pages support the Async Clipboard API. A denied write is a failure,
      // not a reason to fall back to the deprecated document.execCommand path.
      await navigator.clipboard.writeText(text);

      setCopiedText(text);
      void analytics.track('copy_to_clipboard');
      timeoutRef.current = setTimeout(() => {
        setCopiedText(null);
      }, feedbackMs);

      // Auto-clear clipboard after timeout (security feature)
      if (autoClearMs > 0 && navigator.clipboard?.writeText) {
        autoClearRef.current = setTimeout(() => {
          navigator.clipboard.writeText("").catch(() => {
            // Silently fail - clipboard may not be accessible
          });
        }, autoClearMs);
      }

      return true;
    } catch (err) {
      console.error("Failed to copy to clipboard:", err);
      setCopiedText(null);
      return false;
    }
  }, [feedbackMs, autoClearMs]);

  const isCopied = useCallback((text: string): boolean => {
    return copiedText === text;
  }, [copiedText]);

  return {
    copy,
    copiedText,
    isCopied,
  };
}
