/**
 * Mirrors the background wallet service. Storage changes refresh other surfaces; withStateLock
 * serializes refreshes with lock events so stale reads cannot restore unlocked state.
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
  useState
} from "react";
import { type AddressFormat, DEFAULT_ADDRESS_FORMAT } from '@/core/bitcoin/addressFormat';
import type { TaprootRevealToSign } from "@/core/bitcoin/taprootRevealSigner";
import { setSourcePubkeyProvider } from '@/core/counterparty/sourcePubkeyProvider';
import { withStateLock } from "@/core/wallet/stateLockManager";
import { setKnownZeldOutpointSource } from '@/core/zeld/protection';
import { watchVaultSessionSignal } from "@/platform/storage/sessionSignal";
import { readKeychainStorageStatus, watchKeychainRecord } from "@/platform/storage/walletStorage";
import { getWalletServiceClient } from "@/services/walletServiceClient";
import type { Address, RevealSecretRequest, SignTransactionOptions, Wallet } from "@/types/wallet";

/**
 * Authentication state enum.
 */
enum AuthState {
  Onboarding = "ONBOARDING_NEEDED",
  Locked = "LOCKED",
  Unlocked = "UNLOCKED",
}

/**
 * Efficient comparison functions to replace JSON.stringify
 */
const addressesEqual = (a: Address[], b: Address[]): boolean => {
  if (a.length !== b.length) return false;
  return a.every((addr, i) => 
    addr.address === b[i]?.address && 
    addr.name === b[i]?.name &&
    addr.path === b[i]?.path &&
    addr.pubKey === b[i]?.pubKey
  );
};

const walletsEqualArray = (a: Wallet[], b: Wallet[]): boolean => {
  if (a.length !== b.length) return false;
  return a.every((wallet, i) => {
    const other = b[i];
    if (!other) return false;
    return (
      wallet.id === other.id &&
      wallet.name === other.name &&
      wallet.type === other.type &&
      wallet.addressFormat === other.addressFormat &&
      wallet.addressCount === other.addressCount &&
      addressesEqual(wallet.addresses, other.addresses)
    );
  });
};

/**
 * Internal wallet context state.
 * Tracks authentication status, wallet list, and active selections.
 */
interface WalletState {
  /** Current authentication state (onboarding, locked, or unlocked) */
  authState: AuthState;
  /** Whether a keychain exists in storage (determines onboarding vs locked) */
  keychainExists: boolean;
  /** Set when persisted keychain storage is corrupted or unreadable (blocks misleading onboarding) */
  keychainStorageError: 'corrupt' | 'unreadable' | null;
  /** All wallets in the extension (only populated when unlocked) */
  wallets: Wallet[];
  /** Currently selected wallet, or null if none selected */
  activeWallet: Wallet | null;
  /** Currently selected address within the active wallet */
  activeAddress: Address | null;
  /** Whether the keychain is currently locked */
  keychainLocked: boolean;
  /** True while initial wallet data is loading from storage */
  isLoading: boolean;
  /** True while a hardware wallet operation is in progress (disables idle timer) */
  hardwareOperationInProgress: boolean;
}

/**
 * Public API for wallet management.
 * All methods that modify state will trigger a re-render.
 */
interface WalletContextType {
  // ─── State ─────────────────────────────────────────────────────────────────
  /** Current authentication state */
  authState: AuthState;
  /** Whether a keychain exists in storage */
  keychainExists: boolean;
  /** Set when persisted keychain storage is corrupted or unreadable */
  keychainStorageError: 'corrupt' | 'unreadable' | null;
  /** All wallets in the extension */
  wallets: Wallet[];
  /** Currently active wallet */
  activeWallet: Wallet | null;
  /** Currently active address */
  activeAddress: Address | null;
  /** Whether the keychain is locked */
  keychainLocked: boolean;
  /** True while loading initial state */
  isLoading: boolean;
  /** True while a hardware wallet operation is in progress */
  hardwareOperationInProgress: boolean;
  /** Set the hardware operation in progress flag (pauses idle timer) */
  setHardwareOperationInProgress: (inProgress: boolean) => void;
  /** Re-read wallet and storage state from the background */
  refreshWalletState: () => Promise<void>;

  // ─── Authentication ────────────────────────────────────────────────────────
  /** Unlock the keychain with password */
  unlockKeychain: (password: string) => Promise<void>;
  /** Decrypt, derive, and make a specific wallet active */
  selectWallet: (walletId: string) => Promise<void>;
  /** Lock the keychain and clear sensitive data from memory */
  lockKeychain: () => Promise<void>;
  /** Ask the background to expire the session only if its authoritative deadline has passed */
  expireSessionIfNeeded: () => Promise<boolean>;
  /** Verify password without unlocking */
  verifyPassword: (password: string) => Promise<boolean>;
  /** Update the master password for all wallets */
  updatePassword: (currentPassword: string, newPassword: string) => Promise<void>;

  // ─── Wallet Selection ──────────────────────────────────────────────────────
  /** Set the active address within the current wallet */
  setActiveAddress: (address: Address | null) => Promise<void>;
  /** Update last activity timestamp (for auto-lock); `activityTime` is when it happened, if earlier */
  setLastActiveTime: (activityTime?: number) => Promise<void>;
  /** Check if keychain is currently locked */
  isKeychainLocked: () => Promise<boolean>;

  // ─── Wallet Creation ───────────────────────────────────────────────────────
  /** Create wallet from mnemonic and unlock it */
  createMnemonicWallet: (
    mnemonic: string,
    password: string,
    name?: string,
    addressFormat?: AddressFormat
  ) => Promise<Wallet>;
  /** Create wallet from private key and unlock it */
  createPrivateKeyWallet: (
    privateKey: string,
    password: string,
    name?: string,
    addressFormat?: AddressFormat
  ) => Promise<Wallet>;
  /** Import a test/watch-only address (dev mode only) */
  importTestAddress: (address: string, name?: string) => Promise<Wallet>;
  /** Create a hardware wallet using BIP-44 account discovery */
  createHardwareWalletWithDiscovery: (
    deviceType: 'trezor' | 'ledger',
    name?: string,
    usePassphrase?: boolean
  ) => Promise<Wallet>;

  // ─── Wallet Management ─────────────────────────────────────────────────────
  /** Derive a new address in the wallet */
  addAddress: (walletId: string) => Promise<Address>;
  /** Look for a funded Rare Pepe Wallet UTXO address paired with an address index, and keep it */
  addUtxoAddress: (walletId: string, index: number) => Promise<Address | null>;
  /** Stop listing a kept UTXO address */
  removeUtxoAddress: (walletId: string, path: string) => Promise<void>;
  /** Best-effort lookup for UTXO addresses, run where an address first enters the wallet */
  sweepUtxoAddresses: (walletId: string, indexes?: number[]) => Promise<Address[]>;
  /** Change wallet's address format (P2PKH, P2WPKH, P2TR, etc.) */
  updateWalletAddressFormat: (walletId: string, newType: AddressFormat) => Promise<void>;
  /** Preview the address a format generates at a derivation index (default 0) */
  getPreviewAddressForFormat: (walletId: string, addressFormat: AddressFormat, addressIndex?: number) => Promise<string>;
  /** Check whether an address belongs to any wallet in the keychain */
  isAddressInAnyWallet: (address: string) => Promise<boolean>;
  /** Remove a wallet from the extension */
  removeWallet: (walletId: string) => Promise<void>;
  /** Reset all wallets (factory reset) */
  resetKeychain: (password: string) => Promise<void>;
  /** Erase stored wallet data that failed validation, then re-read storage */
  resetCorruptKeychain: () => Promise<void>;

  // ─── Secrets (require unlock and the password) ─────────────────────────────
  /**
   * A recovery phrase or WIF private key. The background checks the password before decrypting
   * anything; null means it was wrong.
   */
  revealSecret: (request: RevealSecretRequest) => Promise<string | null>;

  // ─── Transactions ──────────────────────────────────────────────────────────
  /**
   * Sign a raw transaction hex.
   * For hardware wallets, options.psbtHex is required along with inputValues and lockScripts
   * to complete the PSBT with witnessUtxo data.
   */
  signTransaction: (
    rawTxHex: string,
    sourceAddress: string,
    options?: SignTransactionOptions
  ) => Promise<string>;
  /**
   * Sign a Taproot-encoded compose: the commit, then its reveal with the source key. Both or
   * neither: a lock or identity change in between stops both.
   */
  signCommitAndReveal: (
    rawTxHex: string,
    sourceAddress: string,
    reveal: TaprootRevealToSign,
    options?: Omit<SignTransactionOptions, 'zeldHuntSeconds'>
  ) => Promise<{ signedTxHex: string; signedRevealHex: string }>;
  /** Broadcast a signed transaction to the network */
  broadcastTransaction: (signedTxHex: string) => Promise<{ txid: string; fees?: number }>;
}

export type WalletActionsType = Omit<WalletContextType, keyof WalletState>;

const WalletContext = createContext<WalletContextType | undefined>(undefined);
const WalletActionsContext = createContext<WalletActionsType | undefined>(undefined);

/**
 * Wraps an async function with state refresh and proper locking.
 * This ensures operations are serialized and state is consistent.
 */
const withRefresh = <T extends (...args: any[]) => Promise<any>>(
  fn: T,
  refresh: () => Promise<void>,
  lockKey: string = 'wallet-operation'
) => async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> => {
  return withStateLock(lockKey, async () => {
    const result = await fn(...args);
    await refresh();
    return result;
  });
};

export function WalletProvider({ children }: { children: ReactNode }): ReactElement {
  // Read once: every callback, the mount effect's subscriptions and the context value depend on
  // this, so a new identity per render would re-subscribe and refresh on every render.
  const [walletService] = useState(getWalletServiceClient);
  const [walletState, setWalletState] = useState<WalletState>({
    authState: AuthState.Onboarding,
    keychainExists: false,
    keychainStorageError: null,
    wallets: [],
    activeWallet: null,
    activeAddress: null,
    keychainLocked: true,
    isLoading: true,
    hardwareOperationInProgress: false,
  });

  // Use ref to access current state without adding to dependency array
  // This prevents stale closure issues and infinite re-renders
  const walletStateRef = useRef(walletState);
  useLayoutEffect(() => {
    walletStateRef.current = walletState;
  }, [walletState]);

  // Track lock state version to prevent stale updates from overriding lock events.
  //
  // This looks redundant and is not. `refreshWalletState` and the lock handler both take the
  // 'wallet-refresh' lock, so they cannot normally interleave — but `stateLockManager` force-
  // releases a lock after 30s while its holder is still running. A refresh that decrypts a wallet
  // and derives addresses can reach that, and then a lock event runs *concurrently* with a refresh
  // that is about to write an unlocked state. The version check below is what discards it.
  //
  // Removing either this or the force-release without the other reintroduces that fail-open.
  const lockStateVersionRef = useRef(0);
  const hardwareLeaseIdRef = useRef<string | null>(null);
  const hardwareBusyRef = useRef(false);

  const getHardwareLeaseId = useCallback((): string => {
    if (!hardwareLeaseIdRef.current) {
      const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      hardwareLeaseIdRef.current = `surface-${suffix}`;
    }
    return hardwareLeaseIdRef.current;
  }, []);

  const refreshWalletState = useCallback(async () => {
    // Use proper locking instead of simple ref check
    return withStateLock('wallet-refresh', async () => {
      // Capture lock version at start to detect if lock event happens during refresh
      const startLockVersion = lockStateVersionRef.current;

      try {
        if (process.env.NODE_ENV === 'development') {
          console.log('[WalletContext] Starting state refresh, version:', startLockVersion);
        }

        await walletService.refreshWallets();
        const allWallets = await walletService.getWallets();

        // Use ref to get current state without triggering re-renders
        const currentState = walletStateRef.current;
        const newState: WalletState = { ...currentState };

        // Check persisted keychain status without collapsing corrupt/unreadable into absent.
        const storageStatus = await readKeychainStorageStatus();
        newState.keychainExists = storageStatus.state === 'present';
        newState.keychainStorageError =
          storageStatus.state === 'corrupt' || storageStatus.state === 'unreadable'
            ? storageStatus.state
            : null;

        const effectiveWallets = newState.keychainExists ? allWallets : [];
        const walletsEqual = walletsEqualArray(newState.wallets, effectiveWallets);
        let activeChanged = false;
        let addressChanged = false;
        let lockChanged = false;

        // Determine auth state: keychainExists → then unlock status
        const isUnlocked = newState.keychainExists && await walletService.isKeychainUnlocked();
        const targetAuthState = !newState.keychainExists
          ? AuthState.Onboarding
          : isUnlocked ? AuthState.Unlocked : AuthState.Locked;

        if (process.env.NODE_ENV === 'development' && newState.authState !== targetAuthState) {
          console.log('[WalletContext] Transition:', newState.authState, '->', targetAuthState);
        }

        newState.authState = targetAuthState;
        newState.keychainLocked = !isUnlocked;
        lockChanged = currentState.keychainLocked !== newState.keychainLocked;
        if (!walletsEqual) newState.wallets = effectiveWallets;

        // Process active wallet/address only when unlocked with wallets available
        if (isUnlocked && allWallets.length > 0) {
          let active = await walletService.getActiveWallet();
          if (!active) {
            // No active wallet - select the first one (this decrypts and derives addresses)
            await walletService.selectWallet(allWallets[0]!.id);
            active = await walletService.getActiveWallet();
          }
          // Safety check - if still no active wallet, skip wallet/address processing
          if (!active) {
            newState.activeWallet = null;
            newState.activeAddress = null;
          } else {
            if (
              (activeChanged = newState.activeWallet?.id !== active.id) ||
              (newState.activeWallet &&
                active &&
                !addressesEqual(newState.activeWallet.addresses, active.addresses))
            ) {
              newState.activeWallet = active;
            }

            const lastActiveAddress = await walletService.getLastActiveAddress();
            const newActiveAddress =
              lastActiveAddress && active.addresses.some((addr) => addr.address === lastActiveAddress)
                ? active.addresses.find((addr) => addr.address === lastActiveAddress) || active.addresses[0]!
                : active.addresses[0] || null;
            addressChanged = newState.activeAddress?.address !== newActiveAddress?.address;
            if (addressChanged) newState.activeAddress = newActiveAddress;
          }
        } else {
          newState.activeWallet = null;
          newState.activeAddress = null;
        }

        newState.isLoading = false;

        // Check if lock version changed during refresh (lock event happened)
        // If so, don't apply potentially stale unlock state
        if (lockStateVersionRef.current !== startLockVersion) {
          if (process.env.NODE_ENV === 'development') {
            console.log('[WalletContext] Discarding stale refresh - lock event occurred');
          }
          // Only update non-lock-related state
          setWalletState((prev) => ({
            ...prev,
            wallets: newState.wallets,
            isLoading: false,
          }));
          return;
        }

        const authStateChanged = currentState.authState !== newState.authState;
        const storageErrorChanged = currentState.keychainStorageError !== newState.keychainStorageError;
        if (
          !walletsEqual || activeChanged || addressChanged || lockChanged || authStateChanged
          || storageErrorChanged || currentState.isLoading
        ) {
          if (process.env.NODE_ENV === 'development') {
            console.log('[WalletContext] State update:', {
              walletsChanged: !walletsEqual,
              activeChanged,
              addressChanged,
              lockChanged,
              authStateChanged,
              firstLoad: currentState.isLoading,
            });
          }
          setWalletState(newState);
        }
      } catch (error) {
        console.error("Error refreshing wallet state:", error);
        setWalletState((prev) => ({ ...prev, isLoading: false }));
      }
    });
  }, [walletService]); // Removed walletState - using ref instead to prevent stale closures

  // Give the compose layer a way to look up an address's public key. Compose needs it as the
  // recovery key when a message overflows into bare-multisig encoding, and core cannot find one
  // for a never-spent address (see core/counterparty/sourcePubkey.ts). Registered over the loaded
  // wallets rather than just the active address: some flows compose from an address that is not
  // the active one, and the lookup is a scan of state already in memory.
  useEffect(() => {
    setSourcePubkeyProvider((address: string) => {
      for (const wallet of walletStateRef.current.wallets) {
        for (const walletAddress of wallet.addresses) {
          if (walletAddress.address === address) return walletAddress.pubKey || null;
        }
      }
      return null;
    });
    // An indexer outage during compose falls back to the wallet's own ZELD record, as reviews do.
    setKnownZeldOutpointSource((address: string) => getWalletServiceClient().getKnownZeldOutpoints(address));
    return () => {
      setSourcePubkeyProvider(null);
      setKnownZeldOutpointSource(null);
    };
    // walletStateRef is read at call time, so the provider needs registering once, not per change.
  }, []);

  useEffect(() => {
    // Initial load with retry for cold-start race condition
    const loadWithRetry = async () => {
      await new Promise(r => setTimeout(r, 100));
      await refreshWalletState();

      // If no wallets found, retry once after longer delay
      // Handles background service worker cold-start in development
      const currentWallets = walletStateRef.current.wallets;
      if (currentWallets.length === 0) {
        if (process.env.NODE_ENV === 'development') {
          console.log('[WalletContext] No wallets on first load, retrying...');
        }
        await new Promise(r => setTimeout(r, 400));
        await refreshWalletState();
      }
    };
    loadWithRetry().catch((error: unknown) => {
      console.error('[WalletContext] Initial wallet load failed:', error);
    });

    // A lock, unlock, or reset made anywhere (this surface, another surface, or background expiry)
    // writes a non-secret local lifecycle signal watched by every open popup and side panel.
    // Lock/reset transitions MUST use the same lock key as refreshWalletState so they cannot race.
    const showLocked = () => {
      // Increment version to invalidate any concurrent refresh
      lockStateVersionRef.current++;
      hardwareBusyRef.current = false;
      // Update state to trigger navigation
      setWalletState((prev) => ({
        ...prev,
        authState: AuthState.Locked,
        keychainLocked: true,
        activeWallet: null,
        activeAddress: null,
        hardwareOperationInProgress: false,
      }));
    };
    const stopWatchingSession = watchVaultSessionSignal((event) => {
      if (event === 'unlocked') {
        // Always queue a refresh (even if state currently looks unlocked) so an unlock
        // arriving right after a queued lock still converges on the authoritative unlocked state.
        refreshWalletState().catch((error: unknown) => {
          console.error('[WalletContext] Refresh after unlock failed:', error);
        });
        return;
      }

      // Treat `local:` lifecycle signals as hints: lock UI state immediately (fail-closed)
      // and, for `reset`, re-verify storage via `refreshWalletState()` so a spoofed local
      // signal can never route a surface to Onboarding while a keychain record still exists.
      withStateLock('wallet-refresh', async () => {
        if (process.env.NODE_ENV === 'development') {
          console.log('[WalletContext] Vault session signal:', event);
        }
        showLocked();
      })
        .catch((error: unknown) => {
          // The lock queue rejects waiters when a refresh holds it past its timeout. The keychain is
          // locked/reset regardless, so the screen must say so; the version bump makes the stuck refresh
          // discard its unlocked view when it finally lands.
          console.error('[WalletContext] Session transition could not take the state lock:', error);
          showLocked();
        })
        .finally(() => {
          if (event === 'reset') {
            refreshWalletState().catch((error: unknown) => {
              console.error('[WalletContext] Refresh after reset signal failed:', error);
            });
          }
        });
    });

    // Wallets and their addresses live in the keychain record, so adding a wallet or deriving an
    // address in one surface lands as a write here. The popup and the side panel are separate
    // documents and people run both, so without this the one merely open keeps the list it read on
    // mount — and the address-types screen keeps offering a format the other surface already
    // changed.
    //
    // Refreshing is expensive (it can decrypt and re-derive), and this fires for any keychain
    // write, including a settings-only one. It is bounded rather than free: withStateLock
    // serializes it against the refresh already in flight, and a locked keychain is skipped because
    // there is nothing to re-read and the lock path handles that transition itself.
    const stopWatchingKeychain = watchKeychainRecord(() => {
      if (walletStateRef.current.keychainLocked) return;
      refreshWalletState().catch((error: unknown) => {
        console.error('[WalletContext] Refresh after a keychain change failed:', error);
      });
    });

    return () => {
      stopWatchingSession();
      stopWatchingKeychain();
    };
  }, [refreshWalletState, walletService]); // Removed walletState.authState to prevent re-runs

  // Connected sites hear about an active-address change from the background (walletService),
  // which decides it from the same state that answers them; nothing here emits provider events.
  const withIdentityRefresh = useCallback(
    async <T,>(lockKey: string, operation: () => Promise<T>): Promise<T> => {
      return withStateLock(lockKey, async () => {
        const result = await operation();

        await refreshWalletState();
        const activeAddress = await walletService.getActiveAddress();
        const nextAddress = activeAddress?.address;
        if (
          nextAddress &&
          nextAddress !== await walletService.getLastActiveAddress()
        ) {
          await walletService.setLastActiveAddress(nextAddress);
        }

        return result;
      });
    },
    [refreshWalletState, walletService]
  );

  const setActiveAddress = useCallback(
    async (address: Address | null) => {
      return withStateLock('wallet-set-address', async () => {
        setWalletState((prev) => ({ ...prev, activeAddress: address }));
        if (address) await walletService.setLastActiveAddress(address.address);
      });
    },
    [walletService]
  );

  const setLastActiveTime = useCallback(async (activityTime?: number) => {
    await walletService.setLastActiveTime(activityTime);
  }, [walletService]);

  const setHardwareOperationInProgress = useCallback((inProgress: boolean) => {
    hardwareBusyRef.current = inProgress;
    setWalletState((prev) => ({ ...prev, hardwareOperationInProgress: inProgress }));
    const leaseId = getHardwareLeaseId();
    walletService.setHardwareOperationInProgress?.(inProgress, leaseId).catch((error: unknown) => {
      console.error('[WalletContext] Failed to update hardware operation state:', error);
    });
  }, [walletService, getHardwareLeaseId]);

  useEffect(() => {
    const releaseHardwareLease = () => {
      if (!hardwareBusyRef.current || !hardwareLeaseIdRef.current) return;
      hardwareBusyRef.current = false;
      walletService.setHardwareOperationInProgress?.(false, hardwareLeaseIdRef.current).catch(() => {});
    };
    window.addEventListener('pagehide', releaseHardwareLease);
    return () => {
      window.removeEventListener('pagehide', releaseHardwareLease);
      releaseHardwareLease();
    };
  }, [walletService]);

  const expireSessionIfNeeded = useCallback(async () => {
    return walletService.expireSessionIfNeeded();
  }, [walletService]);

  const isKeychainLocked = useCallback(async () => {
    return !(await walletService.isKeychainUnlocked());
  }, [walletService]);

  const actions = useMemo<WalletActionsType>(() => ({
    setHardwareOperationInProgress,
    refreshWalletState,
    unlockKeychain: withRefresh(walletService.unlockKeychain, async () => {
      await refreshWalletState();
      setWalletState((prev) => ({ ...prev, authState: AuthState.Unlocked }));
    }, 'wallet-unlock-keychain'),
    selectWallet: (walletId) => withIdentityRefresh(
      'wallet-load',
      () => walletService.selectWallet(walletId)
    ),
    lockKeychain: async () => {
      return withStateLock('wallet-lock', async () => {
        // Immediately set state to locked to trigger navigation
        setWalletState((prev) => ({
          ...prev,
          authState: AuthState.Locked,
          keychainLocked: true,
          activeWallet: null,
          activeAddress: null,
        }));

        // Then actually lock in the background
        await walletService.lockKeychain();
      });
    },
    expireSessionIfNeeded,
    setActiveAddress,
    addAddress: withRefresh(walletService.addAddress, refreshWalletState),
    addUtxoAddress: withRefresh(walletService.addUtxoAddress, refreshWalletState),
    removeUtxoAddress: withRefresh(walletService.removeUtxoAddress, refreshWalletState),
    sweepUtxoAddresses: withRefresh(walletService.sweepUtxoAddresses, refreshWalletState),
    updatePassword: withRefresh(walletService.updatePassword, refreshWalletState),
    createMnemonicWallet: async (mnemonic, password, name, addressFormat) => {
      const wallet = await withIdentityRefresh(
        'wallet-create-mnemonic',
        () => walletService.createMnemonicWallet(
          mnemonic,
          password,
          name,
          addressFormat ?? DEFAULT_ADDRESS_FORMAT
        )
      );
      setWalletState((prev) => ({ ...prev, authState: AuthState.Unlocked }));
      return wallet;
    },
    createPrivateKeyWallet: async (privateKey, password, name, addressFormat) => {
      const wallet = await withIdentityRefresh(
        'wallet-create-private-key',
        () => walletService.createPrivateKeyWallet(
          privateKey,
          password,
          name,
          addressFormat ?? DEFAULT_ADDRESS_FORMAT
        )
      );
      setWalletState((prev) => ({ ...prev, authState: AuthState.Unlocked }));
      return wallet;
    },
    importTestAddress: async (address, name) => {
      const wallet = await withIdentityRefresh(
        'wallet-import-test-address',
        () => walletService.importTestAddress(address, name)
      );
      setWalletState((prev) => ({ ...prev, authState: AuthState.Unlocked }));
      return wallet;
    },
    createHardwareWalletWithDiscovery: (deviceType, name, usePassphrase) => withIdentityRefresh(
      'wallet-create-hardware',
      () => walletService.createHardwareWalletWithDiscovery(deviceType, name, usePassphrase)
    ),
    resetKeychain: async (password) => {
      await walletService.resetKeychain(password);
      setWalletState({
        authState: AuthState.Onboarding,
        keychainExists: false,
        keychainStorageError: null,
        wallets: [],
        activeWallet: null,
        activeAddress: null,
        keychainLocked: true,
        isLoading: false,
        hardwareOperationInProgress: false,
      });
    },
    resetCorruptKeychain: async () => {
      await walletService.resetCorruptKeychain();
      // Storage decides where the surface goes next (onboarding once the record is gone).
      await refreshWalletState();
    },
    revealSecret: walletService.revealSecret,
    setLastActiveTime,
    verifyPassword: walletService.verifyPassword,
    updateWalletAddressFormat: (walletId, newType) => withIdentityRefresh(
      'wallet-update-address-format',
      () => walletService.updateWalletAddressFormat(walletId, newType)
    ),
    getPreviewAddressForFormat: walletService.getPreviewAddressForFormat,
    isAddressInAnyWallet: walletService.isAddressInAnyWallet,
    removeWallet: (walletId) => withIdentityRefresh(
      'wallet-remove',
      () => walletService.removeWallet(walletId)
    ),
    signTransaction: walletService.signTransaction,
    signCommitAndReveal: walletService.signCommitAndReveal,
    // Wrapped rather than passed through: the spent-UTXO cache is per-context, and compose runs
    // HERE, in the popup. Recording only in the background (where the broadcast executes) left
    // this context's copy empty, so quick back-to-back transactions re-picked just-spent inputs.
    broadcastTransaction: async (signedTxHex: string) => {
      const result = await walletService.broadcastTransaction(signedTxHex);
      // Loaded here, like pendingChange below, because recording parses the transaction and the
      // parser (@scure/btc-signer) is not needed to open the popup. Compose has already loaded it
      // by the time anything is broadcast, so this resolves from the module cache; a failed load
      // only skips the record, as it does for pending change.
      const spentUtxoCache = await import('@/core/bitcoin/spentUtxoCache').catch(() => null);
      spentUtxoCache?.recordSpentInputsFromRawTx(signedTxHex);
      // The symmetric half: our own change becomes spendable immediately, so an address whose
      // only UTXO was just consumed can chain without waiting for the indexer. pendingChange
      // owns the safety judgment about which outputs qualify. Loaded here, after a broadcast,
      // because its transaction parser is not needed to open the popup; awaited so the change is
      // recorded before the caller composes again. A failed chunk load only skips the shortcut.
      const pendingChange = await import('@/core/counterparty/pendingChange').catch(() => null);
      pendingChange?.recordOwnChangeFromRawTx(
        signedTxHex,
        walletStateRef.current.wallets.flatMap((wallet) => wallet.addresses.map((a) => a.address))
      );
      return result;
    },
    isKeychainLocked,
  }), [
    walletService,
    refreshWalletState,
    setActiveAddress,
    withIdentityRefresh,
    setLastActiveTime,
    setHardwareOperationInProgress,
    expireSessionIfNeeded,
    isKeychainLocked,
  ]);

  const value = useMemo<WalletContextType>(() => ({
    ...walletState,
    ...actions,
  }), [walletState, actions]);

  return (
    <WalletActionsContext value={actions}>
      <WalletContext value={value}>{children}</WalletContext>
    </WalletActionsContext>
  );
}

/**
 * Hook to access wallet context using React 19's `use`.
 * @returns {WalletContextType} Wallet context value
 * @throws {Error} If used outside WalletProvider
 */
export function useWallet(): WalletContextType {
  const context = use(WalletContext);
  if (!context) throw new Error("useWallet must be used within a WalletProvider");
  return context;
}

/**
 * Hook to access stable wallet actions without subscribing to wallet state updates.
 */
export function useWalletActions(): WalletActionsType {
  const context = use(WalletActionsContext);
  if (!context) throw new Error("useWalletActions must be used within a WalletProvider");
  return context;
}
