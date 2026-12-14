/**
 * Session Manager - Handles in-memory secret storage and session lifecycle
 *
 * ## Architecture Decision Records
 *
 * ### Design note: JavaScript Memory Clearing Limitation (Acceptable)
 *
 * **Context**: When clearing secrets from memory, we overwrite with zeros before deletion.
 * However, JavaScript/V8 does not guarantee that the original string data is immediately
 * overwritten in memory. The JS engine may retain copies due to:
 * - String interning and immutability
 * - Garbage collector timing
 * - JIT compiler optimizations
 * - Memory page caching
 *
 * **Decision**: Accept this limitation with best-effort clearing.
 *
 * **Rationale**:
 * - This is a universal browser limitation affecting ALL browser-based wallets
 * - MetaMask, UniSat, Xverse, and other wallets face the same constraint
 * - True secure memory handling requires native code (e.g., libsodium)
 * - The threat model assumes a compromised browser is game-over regardless
 * - Defense in depth: session timeouts, auto-lock, and encrypted storage mitigate risk
 *
 * **Alternatives Considered**:
 * - WebAssembly with linear memory: Adds complexity, still subject to browser GC
 * - Native messaging host: Requires separate install, poor UX
 * - Accept and document: Chosen approach
 *
 * ### Design note: No Automatic Key Refresh During Session (Acceptable)
 *
 * **Context**: Some systems rotate encryption keys periodically during active sessions
 * to limit the window of exposure if a key is compromised.
 *
 * **Decision**: Do not implement automatic key refresh.
 *
 * **Rationale**:
 * - MetaMask and other major wallets do not implement this either
 * - Session timeouts (1-30 min configurable) already limit exposure window
 * - Key refresh requires re-prompting for password, degrading UX
 * - The primary threat (memory extraction) isn't mitigated by rotation
 * - Complexity cost outweighs marginal security benefit
 *
 * **Alternatives Considered**:
 * - Periodic re-encryption with same password: Adds complexity, minimal benefit
 * - Derived session keys with rotation: Over-engineered for use case
 * - Accept current design: Chosen approach
 */

import type { HDKey } from '@scure/bip32';
import { exportKey, importKey } from '@/core/encryption/encryption';
import {
  assertSecretLimit,
  validateSecret,
  validateSessionMetadata,
  validateTimeout,
  validateWalletId,
} from '@/core/validation/session';
import type { HdNodeCache } from '@/core/wallet/addressDeriver';
import {
  clearCachedKeychainMasterKey,
  getCachedKeychainMasterKey,
  setCachedKeychainMasterKey,
} from '@/platform/storage/keyStorage';
import { createWriteLock } from '@/platform/storage/mutex';
import {
  clearSessionMetadata,
  getSessionMetadata,
  type SessionMetadata,
  setSessionMetadata,
} from '@/platform/storage/sessionMetadataStorage';
import { emitVaultSessionSignal } from '@/platform/storage/sessionSignal';

// In-memory store for decrypted secrets (by wallet ID).
let unlockedSecrets: Record<string, string> = {};

/**
 * HD nodes derived from an unlocked mnemonic, by wallet ID then by what the node is (the master
 * key of one seed, or one chain node). They are the secret in another form — every key below them
 * derives from them — so they live and die with it: every path that clears a wallet's secret
 * clears its nodes, and zeroes their private keys, in the same synchronous step.
 *
 * Holding them saves re-running the seed (PBKDF2, 2048 rounds for BIP-39) and the hardened steps
 * for every key a signing flow asks for; a 100-item bundle asked for hundreds.
 */
const unlockedHdNodes = new Map<string, Map<string, HDKey>>();

function clearUnlockedHdNodes(walletId: string): void {
  const nodes = unlockedHdNodes.get(walletId);
  if (!nodes) return;
  unlockedHdNodes.delete(walletId);
  nodes.forEach((node) => { node.wipePrivateData(); });
  nodes.clear();
}
let lastActiveTime: number = Date.now();

// Reads may finish after a lock or a different unlock. The generation changes synchronously,
// before storage cleanup can yield, so those reads cannot publish an old key or signature.
let sessionGeneration = 0;
let sessionInvalidated = false;
const withSessionWriteLock = createWriteLock();

/**
 * Maximum time a single hardware-wallet confirmation lease can defer idle expiry.
 * Bounded so a crashed or closed surface that never sends `inProgress=false` cannot
 * permanently disable auto-lock. Absolute session duration (`MAX_SESSION_DURATION_MS`)
 * is still enforced regardless of active hardware leases.
 */
export const HARDWARE_BUSY_LEASE_MS = 5 * 60 * 1000;
const MAX_HARDWARE_LEASES = 16;
const hardwareBusyLeases = new Map<string, number>();

function pruneExpiredHardwareLeases(now = Date.now()): void {
  for (const [leaseId, expiresAt] of hardwareBusyLeases) {
    if (expiresAt <= now) {
      hardwareBusyLeases.delete(leaseId);
    }
  }
}

export function isHardwareOperationInProgress(now = Date.now()): boolean {
  pruneExpiredHardwareLeases(now);
  return hardwareBusyLeases.size > 0;
}

function nextHardwareLeaseExpiry(now = Date.now()): number | null {
  pruneExpiredHardwareLeases(now);
  let earliest: number | null = null;
  for (const expiresAt of hardwareBusyLeases.values()) {
    if (earliest === null || expiresAt < earliest) {
      earliest = expiresAt;
    }
  }
  return earliest;
}

export function getSessionGeneration(): number {
  return sessionGeneration;
}

export function assertSessionGeneration(generation: number): void {
  if (generation !== sessionGeneration || sessionInvalidated) {
    throw new Error('Wallet session changed; please try again.');
  }
}

function sessionDeadline(metadata: SessionMetadata): number {
  return Math.min(metadata.lastActiveTime + metadata.timeout, metadata.unlockedAt + MAX_SESSION_DURATION_MS);
}

function metadataExpired(metadata: SessionMetadata, now = Date.now()): boolean {
  if (now >= metadata.unlockedAt + MAX_SESSION_DURATION_MS) {
    return true;
  }
  if (isHardwareOperationInProgress(now)) {
    return false;
  }
  return now >= metadata.lastActiveTime + metadata.timeout;
}

/**
 * Invoked when getUnlockedSecret finds the session expired, so expiry
 * performs a full lock (wallet state cleared, UI notified) rather than a
 * bare secret wipe. Registered by the wallet service.
 */
let sessionExpiredHandler: (() => Promise<void>) | null = null;
let sessionExpiredHandlerRunning = false;

export function registerSessionExpiredHandler(handler: (() => Promise<void>) | null): void {
  sessionExpiredHandler = handler;
}

async function handleExpiredSession(): Promise<void> {
  if (sessionExpiredHandler && !sessionExpiredHandlerRunning) {
    sessionExpiredHandlerRunning = true;
    try {
      await sessionExpiredHandler();
    } finally {
      sessionExpiredHandlerRunning = false;
    }
  } else {
    await clearAllUnlockedSecrets();
  }
}

/**
 * Maximum session duration (absolute timeout) regardless of activity.
 * Per OWASP Session Management Cheat Sheet: "All sessions should implement
 * an absolute timeout... closing and invalidating the session upon the
 * defined absolute period since the given session was initially created."
 *
 * 8 hours allows a full workday of use while ensuring daily re-authentication.
 */
export const MAX_SESSION_DURATION_MS = 8 * 60 * 60 * 1000; // 8 hours


/**
 * Persists session metadata after validation.
 */
async function persistSessionMetadata(metadata: SessionMetadata): Promise<void> {
  validateSessionMetadata(metadata);
  await setSessionMetadata(metadata);
}

/**
 * Checks if the current session has expired based on stored metadata.
 * Session expires if EITHER:
 * - Idle timeout exceeded (no activity within timeout period)
 * - Absolute timeout exceeded (session created too long ago)
 */
export async function isSessionExpired(): Promise<boolean> {
  const generation = sessionGeneration;
  const metadata = await getSessionMetadata();
  if (!metadata || sessionInvalidated || generation !== sessionGeneration) {
    return true; // No session = expired
  }

  return metadataExpired(metadata);
}

/**
 * Ignore delayed alarms belonging to an earlier session or an idle deadline since extended.
 *
 * A master key with no metadata at all is expired too: locking removes the metadata before the key,
 * so that is a lock that did not finish, and the key must not stay behind. Neither metadata nor a
 * key is a first run, which is merely locked.
 */
export async function expireSessionIfNeeded(): Promise<boolean> {
  const generation = sessionGeneration;
  const expiryGeneration = await withSessionWriteLock(async () => {
    const metadata = await getSessionMetadata();
    if (generation !== sessionGeneration || sessionInvalidated) return null;
    const now = Date.now();
    const expired = metadata ? metadataExpired(metadata, now) : (await getCachedKeychainMasterKey()) !== null;
    if (!expired) {
      if (metadata && isHardwareOperationInProgress(now) && now >= metadata.lastActiveTime + metadata.timeout) {
        const leaseExpiry = nextHardwareLeaseExpiry(now) ?? now + HARDWARE_BUSY_LEASE_MS;
        const nextWake = Math.min(leaseExpiry, metadata.unlockedAt + MAX_SESSION_DURATION_MS);
        await scheduleSessionExpiry(Math.max(1_000, nextWake - now));
      }
      return null;
    }
    if (generation !== sessionGeneration || sessionInvalidated) return null;
    // Invalidate while still serialized with activity. Perform full cleanup after releasing this
    // lock, since the registered wallet-lock handler also needs the session write queue.
    sessionInvalidated = true;
    return ++sessionGeneration;
  });
  if (expiryGeneration === null || expiryGeneration !== sessionGeneration) return false;
  await handleExpiredSession();
  return true;
}

/**
 * Track whether an extension surface is waiting on a hardware wallet interaction.
 * Defers idle auto-lock across all surfaces (including the background alarm) up to a bounded
 * lease TTL, while never overriding manual lock or the 8-hour absolute session cap.
 */
export async function setHardwareOperationInProgress(
  inProgress: boolean,
  leaseId = 'default',
): Promise<void> {
  const now = Date.now();
  pruneExpiredHardwareLeases(now);
  if (inProgress) {
    if (sessionInvalidated) return;
    if (!hardwareBusyLeases.has(leaseId) && hardwareBusyLeases.size >= MAX_HARDWARE_LEASES) {
      const oldest = hardwareBusyLeases.keys().next().value;
      if (oldest !== undefined) hardwareBusyLeases.delete(oldest);
    }
    hardwareBusyLeases.set(leaseId, now + HARDWARE_BUSY_LEASE_MS);
    return;
  }

  if (!hardwareBusyLeases.has(leaseId)) return;

  // Completing a hardware confirmation counts as user activity when within the absolute cap.
  // Update activity before releasing the lease so an elapsed idle deadline does not discard it.
  if (!sessionInvalidated) {
    await setLastActiveTime(now);
  }
  hardwareBusyLeases.delete(leaseId);
  await expireSessionIfNeeded();
}

/**
 * Initializes a new session when wallet is unlocked
 */
export async function initializeSession(timeout: number): Promise<void> {
  validateTimeout(timeout);
  const generation = ++sessionGeneration;
  const now = Date.now();
  lastActiveTime = now;
  await withSessionWriteLock(async () => {
    if (generation !== sessionGeneration) throw new Error('Wallet session changed; please try again.');
    await persistSessionMetadata({ unlockedAt: now, timeout, lastActiveTime: now });
    if (generation !== sessionGeneration) throw new Error('Wallet session changed; please try again.');
    sessionInvalidated = false;
  });
}

/**
 * Stores a decrypted secret for a given wallet ID.
 *
 * @param walletId - The wallet ID.
 * @param secret - The decrypted secret.
 */
export function storeUnlockedSecret(walletId: string, secret: string): void {
  // Validate inputs
  validateWalletId(walletId);
  validateSecret(secret);

  // No rate limit: only background code that has just decrypted the secret stores one, so a limit
  // here protected nothing and only failed a repeated re-selection of the active wallet.

  // Check total number of stored secrets to prevent memory exhaustion
  const currentSecretCount = Object.keys(unlockedSecrets).length;
  assertSecretLimit(currentSecretCount, walletId, unlockedSecrets);
  
  // A different secret under this ID invalidates what was derived from the old one.
  if (unlockedSecrets[walletId] !== secret) clearUnlockedHdNodes(walletId);

  // Store the secret
  unlockedSecrets[walletId] = secret;
}

/**
 * A node cache for `walletId` while `secret` is its unlocked secret.
 *
 * Every lookup re-checks, synchronously, that the session is live and that this is still the
 * wallet's stored secret. A caller that read the secret before a lock or a switch therefore
 * derives afresh and keeps nothing, rather than repopulating a cache the lock just cleared.
 */
export function unlockedHdNodeCache(walletId: string, secret: string): HdNodeCache {
  return (key, derive) => {
    const live = !sessionInvalidated && walletId in unlockedSecrets && unlockedSecrets[walletId] === secret;
    if (!live) return derive();
    const cached = unlockedHdNodes.get(walletId)?.get(key);
    if (cached) return cached;
    const node = derive();
    let nodes = unlockedHdNodes.get(walletId);
    if (!nodes) {
      nodes = new Map();
      unlockedHdNodes.set(walletId, nodes);
    }
    nodes.set(key, node);
    return node;
  };
}

/**
 * Retrieves the decrypted secret for a given wallet ID.
 * Validates session hasn't expired before returning the secret.
 *
 * @param walletId - The wallet ID.
 * @returns The decrypted secret, or null if not stored or session expired.
 */
export async function getUnlockedSecret(walletId: string): Promise<string | null> {
  const generation = sessionGeneration;
  if (!walletId) {
    return null;
  }
  
  // Validate wallet ID format
  try {
    validateWalletId(walletId);
  } catch {
    // Invalid wallet ID format, return null instead of throwing
    return null;
  }
  
  // Check if session has expired
  const expired = await isSessionExpired();
  if (generation !== sessionGeneration || sessionInvalidated) return null;
  if (expired) {
    // Session expired - perform a full lock (or at minimum clear secrets)
    await expireSessionIfNeeded();
    return null;
  }
  
  // Check if key exists to differentiate between undefined and empty string
  if (walletId in unlockedSecrets) {
    return unlockedSecrets[walletId]!;
  }
  return null;
}

/**
 * Clears the stored secret for a given wallet ID.
 * Overwrites the secret with zeros before removal for security.
 *
 * @param walletId - The wallet ID.
 */
export function clearUnlockedSecret(walletId: string): void {
  if (!walletId) {
    return;
  }

  // Before anything that can return early: nodes must never outlive the secret they came from.
  clearUnlockedHdNodes(walletId);

  // Validate wallet ID format
  try {
    validateWalletId(walletId);
  } catch {
    // Invalid wallet ID, silently return
    return;
  }
  
  if (walletId in unlockedSecrets) {
    // Best-effort memory clearing - see the memory-clearing note above for JS memory limitation details
    const secretLength = unlockedSecrets[walletId]!.length;
    if (secretLength > 0) {
      unlockedSecrets[walletId] = '0'.repeat(secretLength);
    }
    delete unlockedSecrets[walletId];
  }
}

/**
 * Clears all stored unlocked secrets and session metadata.
 */
export async function clearAllUnlockedSecrets(): Promise<void> {
  ++sessionGeneration;
  sessionInvalidated = true;
  hardwareBusyLeases.clear();
  Object.keys(unlockedSecrets).forEach((walletId) => { clearUnlockedSecret(walletId); });
  [...unlockedHdNodes.keys()].forEach(clearUnlockedHdNodes);

  // Invalidate metadata first so an expiry-aware reader cannot use a cached key even if its
  // removal fails. Attempt both removals and surface the first error only after both ran.
  await withSessionWriteLock(async () => {
    let cleanupError: unknown;
    try {
      await clearSessionMetadata();
    } catch (err) {
      cleanupError = err;
    }
    try {
      await clearCachedKeychainMasterKey();
    } catch (err) {
      cleanupError ??= err;
    }
    await emitVaultSessionSignal('locked');
    if (cleanupError) throw cleanupError;
  });
}

// ============================================================================
// Keychain Master Key Management
// ============================================================================

/**
 * Stores the keychain master key in session storage.
 * The key is exported to bytes for persistence across service worker restarts.
 *
 * @param key - The derived CryptoKey to store
 */
export async function storeKeychainMasterKey(key: CryptoKey): Promise<void> {
  const generation = sessionGeneration;
  const keyBase64 = await exportKey(key);
  await withSessionWriteLock(async () => {
    assertSessionGeneration(generation);
    await setCachedKeychainMasterKey(keyBase64);
    assertSessionGeneration(generation);
  });
}

/**
 * Retrieves the keychain master key from session storage.
 * Imports the stored bytes back to a CryptoKey.
 * Returns null if no key is cached (keychain locked).
 */
export async function getKeychainMasterKey(): Promise<CryptoKey | null> {
  const generation = sessionGeneration;
  if (sessionInvalidated) return null;
  const keyBase64 = await getCachedKeychainMasterKey();
  if (!keyBase64 || generation !== sessionGeneration || sessionInvalidated) {
    return null;
  }

  // Alarms are best effort. Enforce the deadline before importing or returning any cached key.
  // A true first run has neither metadata nor a key; it is merely locked, not an expired session,
  // and must not emit a full-lock event while wallet creation is starting.
  const expired = await isSessionExpired();
  if (generation !== sessionGeneration || sessionInvalidated) return null;
  if (expired) {
    await expireSessionIfNeeded();
    return null;
  }

  try {
    const key = await importKey(keyBase64);
    assertSessionGeneration(generation);
    return key;
  } catch {
    // Corrupted key in session - treat as locked
    return null;
  }
}

/**
 * Updates the last active time to mark user activity.
 * Also updates the persisted session metadata and reschedules the expiry alarm.
 *
 * `activityTime` is when the activity happened, for a caller that reports it late: the popup
 * batches its reports (at most one per 30 seconds) and sends the time of the last activity in the
 * batch, so the deadline is the configured idle timeout after the user really stopped, not after
 * the report arrived. It can only ever move the deadline back to a moment that has passed: a time
 * in the future is clamped to now, and one older than the recorded activity changes nothing.
 * Omitted, it is now.
 *
 * Serialized with timeout changes and lock cleanup. An activity write already in progress when
 * locking starts is followed by cleanup; a queued one is discarded by the generation check.
 */
export async function setLastActiveTime(activityTime?: number): Promise<void> {
  const generation = sessionGeneration;
  const now = Date.now();
  const at = activityTime !== undefined && Number.isFinite(activityTime) ? Math.min(activityTime, now) : now;
  lastActiveTime = Math.max(lastActiveTime, at);
  await withSessionWriteLock(async () => {
    const metadata = await getSessionMetadata();
    if (!metadata || generation !== sessionGeneration || sessionInvalidated || metadataExpired(metadata)) return;
    if (at < metadata.lastActiveTime) return; // older than what is recorded: changes nothing
    metadata.lastActiveTime = at;
    await persistSessionMetadata(metadata);
    if (generation !== sessionGeneration || sessionInvalidated) return;
    await scheduleSessionExpiry(sessionDeadline(metadata) - Date.now());
  });
}

/** Apply an idle-timeout setting without extending the absolute lifetime of this session. */
export async function updateSessionTimeout(timeout: number): Promise<void> {
  validateTimeout(timeout);
  const generation = sessionGeneration;
  await withSessionWriteLock(async () => {
    const metadata = await getSessionMetadata();
    assertSessionGeneration(generation);
    if (!metadata || metadataExpired(metadata)) throw new Error('Wallet session expired');
    metadata.timeout = timeout;
    await persistSessionMetadata(metadata);
    assertSessionGeneration(generation);
    await scheduleSessionExpiry(Math.max(0, sessionDeadline(metadata) - Date.now()));
  });
}

/**
 * Session expiry alarm name - single source of truth (the background's onAlarm listener imports it).
 */
export const SESSION_EXPIRY_ALARM = 'session-expiry';

/**
 * Schedules (or reschedules) the session expiry alarm.
 * This is the ONLY place that should create/clear this alarm.
 *
 * @param timeout - Time in milliseconds until session expires
 */
export async function scheduleSessionExpiry(timeout: number): Promise<void> {
  // Check if chrome.alarms is available
  if (!chrome?.alarms) {
    return; // Silently skip if alarms not available (e.g., in tests)
  }

  // Creating an alarm with an existing name replaces it atomically — no
  // separate clear step, so there is no window with no alarm armed.
  await chrome.alarms.create(SESSION_EXPIRY_ALARM, {
    when: Date.now() + timeout
  });
}

/**
 * Re-arms the session expiry alarm from persisted metadata after a service
 * worker restart. Covers alarms lost to extension updates or a crash between
 * scheduling calls; a no-op when no valid session exists.
 */
export async function rearmSessionExpiry(): Promise<void> {
  const generation = sessionGeneration;
  await withSessionWriteLock(async () => {
    const metadata = await getSessionMetadata();
    if (!metadata || generation !== sessionGeneration || sessionInvalidated || metadataExpired(metadata)) return;
    await scheduleSessionExpiry(Math.max(0, sessionDeadline(metadata) - Date.now()));
  });
}

/**
 * Clears the session expiry alarm (e.g., when locking all wallets).
 * This is the ONLY place that should clear this alarm.
 */
export async function clearSessionExpiry(): Promise<void> {
  if (!chrome?.alarms) {
    return;
  }
  await chrome.alarms.clear(SESSION_EXPIRY_ALARM);
}

/**
 * Retrieves the last active time.
 *
 * @returns The timestamp of the last activity.
 */
export function getLastActiveTime(): number {
  return lastActiveTime;
}

/**
 * Session recovery states after service worker restart
 */
export enum SessionRecoveryState {
  LOCKED = 'LOCKED',               // No session or expired
  NEEDS_REAUTH = 'NEEDS_REAUTH',   // Valid session but secrets lost
  VALID = 'VALID'                  // Session valid and secrets present
}

/**
 * Checks session state on service worker startup.
 * Determines if session is still valid and if re-authentication is needed.
 */
export async function checkSessionRecovery(): Promise<SessionRecoveryState> {
  const generation = sessionGeneration;
  const metadata = await getSessionMetadata();

  // No session metadata = locked
  if (!metadata || generation !== sessionGeneration || sessionInvalidated) {
    return SessionRecoveryState.LOCKED;
  }

  if (metadataExpired(metadata)) {
    await clearAllUnlockedSecrets();
    return SessionRecoveryState.LOCKED;
  }

  // Session valid, check if we have secrets
  const hasSecrets = Object.keys(unlockedSecrets).length > 0;

  if (hasSecrets) {
    // Everything is fine
    return SessionRecoveryState.VALID;
  } else {
    // In-memory secrets lost to a service worker restart. By design this
    // does not force re-authentication: the master key survives in session
    // storage and refreshWallets() re-decrypts silently (see the Security
    // Trade-off note in walletManager.ts).
    return SessionRecoveryState.NEEDS_REAUTH;
  }
}
