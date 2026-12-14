/**
 * @module settings-context
 *
 * Application settings management with persistence and cross-tab sync.
 *
 * Settings include:
 * - Network configuration (mainnet/testnet)
 * - UI preferences (order type defaults, pinned assets)
 * - Security settings (auto-lock timer, connected websites)
 * - Advanced options (custom API endpoints, fee preferences)
 *
 * ## Persistence
 *
 * Settings are encrypted and stored inside the keychain.
 * On wallet lock, settings reset to defaults (encryption key is cleared).
 *
 * ## Optimistic Updates
 *
 * State updates optimistically for instant UI response, with rollback
 * on persistence failure.
 */
import {
  createContext,
  type ReactElement,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type AppSettings, DEFAULT_SETTINGS, setSettingsProvider } from "@/core/settings";
import { withStateLock } from "@/core/wallet/stateLockManager";
import { analytics } from "@/platform/fathom";
import { watchVaultSessionSignal } from "@/platform/storage/sessionSignal";
import { watchKeychainRecord } from "@/platform/storage/walletStorage";
import { getWalletServiceClient } from "@/services/walletServiceClient";

/**
 * Public API for settings management.
 */
interface SettingsContextType {
  /** Current application settings */
  settings: AppSettings;
  /** Update one or more settings (persisted to storage) */
  updateSettings: (newSettings: Partial<AppSettings>) => Promise<void>;
  /** Force reload settings from storage */
  refreshSettings: () => Promise<void>;
  /** True while loading initial settings */
  isLoading: boolean;
}

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

/** A read nobody awaits keeps the settings it had; the failure still belongs in the console. */
const logFailedRead = (error: unknown) => console.error('Failed to load settings:', error);

export function SettingsProvider({ children }: { children: ReactNode }): ReactElement {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [isLoading, setIsLoading] = useState(true);
  // Core requests run in this document too. The foreground wallet singleton is not hydrated;
  // only settings received from the background or a completed save are authoritative here.
  const persistedSettings = useRef<AppSettings>(DEFAULT_SETTINGS);
  const generation = useRef(0);
  const revision = useRef(0);
  const latestRead = useRef(0);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    setSettingsProvider(() => persistedSettings.current);
    return () => {
      mounted.current = false;
      generation.current += 1;
      persistedSettings.current = DEFAULT_SETTINGS;
      setSettingsProvider(() => DEFAULT_SETTINGS);
    };
  }, []);

  const loadSettings = useCallback(async () => {
    const startedGeneration = generation.current;
    const startedRevision = revision.current;
    const read = ++latestRead.current;
    try {
      const walletService = getWalletServiceClient();
      const storedSettings = await walletService.getSettings();
      if (!mounted.current || generation.current !== startedGeneration
        || read !== latestRead.current || revision.current !== startedRevision) return;
      persistedSettings.current = storedSettings;
      setSettings(storedSettings);
    } finally {
      if (mounted.current && generation.current === startedGeneration
        && read === latestRead.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings().catch(logFailedRead);

    // Background emits a non-secret local lifecycle signal on lock, unlock, and reset.
    // Settings live in the encrypted keychain, so lock/reset clears them to defaults immediately
    // while unlock re-reads the decrypted settings on any open surface.
    const stopWatchingSession = watchVaultSessionSignal((event) => {
      if (event === 'unlocked') {
        withStateLock('settings-lock', async () => {
          await loadSettings();
        }).catch(logFailedRead);
        return;
      }

      generation.current += 1;
      persistedSettings.current = DEFAULT_SETTINGS;
      // This synchronous reset must not wait behind a watcher read: a new unlocked refresh
      // could otherwise finish first and then be erased when that old read releases the queue.
      setSettings({ ...DEFAULT_SETTINGS });
      setIsLoading(false);
    });

    // Settings live inside the keychain record — one blob, one key derivation (#147) — so a change
    // made in any surface lands as a write to it. The popup and the side panel are separate
    // documents, each holding what it read on mount, and this is what stops one going stale while
    // the other edits. Watcher reads are serialized; generation/revision guards reject old replies.
    const stopWatching = watchKeychainRecord(() => {
      withStateLock('settings-lock', async () => {
        await loadSettings();
      }).catch(logFailedRead);
    });

    return () => {
      stopWatchingSession();
      stopWatching();
    };
  }, [loadSettings]);

  const updateSettingsHandler = useCallback(async (newSettings: Partial<AppSettings>) => {
    const startedGeneration = generation.current;
    try {
      // Optimistically update state for instant UI response
      setSettings(prev => ({ ...prev, ...newSettings }));

      // Persist to storage via background service
      const walletService = getWalletServiceClient();
      await walletService.updateSettings(newSettings);
      if (!mounted.current || generation.current !== startedGeneration) return;
      persistedSettings.current = { ...persistedSettings.current, ...newSettings };
      revision.current += 1;
      void analytics.track('settings_changed');
    } catch (error) {
      console.error('Failed to persist settings:', error);
      // On error, reload from storage to get the authoritative state.
      // This avoids race conditions with stale rollback values when
      // multiple rapid updates are attempted.
      if (mounted.current && generation.current === startedGeneration) await loadSettings();
      throw error; // Re-throw to let component handle user feedback
    }
  }, [loadSettings]);

  const refreshSettings = useCallback(async () => {
    setIsLoading(true);
    await loadSettings();
  }, [loadSettings]);

  const contextValue = useMemo(() => ({
    settings,
    updateSettings: updateSettingsHandler,
    refreshSettings,
    isLoading
  }), [settings, updateSettingsHandler, refreshSettings, isLoading]);

  return (
    <SettingsContext value={contextValue}>
      {children}
    </SettingsContext>
  );
}

/**
 * Hook to access settings context using React 19's `use`.
 * @returns {SettingsContextType} Settings context value
 * @throws {Error} If used outside SettingsProvider
 */
export function useSettings(): SettingsContextType {
  const context = use(SettingsContext);
  if (!context) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return context;
}
