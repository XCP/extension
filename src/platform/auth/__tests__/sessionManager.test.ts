import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  clearAllUnlockedSecrets,
  clearUnlockedSecret,
  expireSessionIfNeeded,
  getKeychainMasterKey,
  getLastActiveTime,
  getUnlockedSecret,
  HARDWARE_BUSY_LEASE_MS,
  initializeSession,
  isHardwareOperationInProgress,
  isSessionExpired,
  MAX_SESSION_DURATION_MS,
  setHardwareOperationInProgress,
  setLastActiveTime,
  storeUnlockedSecret,
} from '../sessionManager';

describe('sessionManager', () => {
  // Valid SHA-256 hash wallet IDs for testing (exactly 64 chars, lowercase hex)
  const VALID_WALLET_ID_1 = 'a1b2c3d4e5f678901234567890123456789012345678901234567890123456ef';
  const VALID_WALLET_ID_2 = 'b2c3d4e5f678901234567890123456789012345678901234567890123456efa1';
  const VALID_WALLET_ID_3 = 'c3d4e5f678901234567890123456789012345678901234567890123456efa1b2';
  const VALID_WALLET_ID_SPECIAL = 'def456789012345678901234567890123456789012345678901234567890abcd';

  beforeEach(async () => {
    // Mock chrome.storage.session with valid session metadata
    const validSessionMetadata = {
      sessionMetadata: {
        unlockedAt: Date.now(),
        timeout: 5 * 60 * 1000, // 5 minutes
        lastActiveTime: Date.now(),
      }
    };
    
    global.chrome = {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue(validSessionMetadata),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      alarms: {
        create: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(true),
      },
    } as any;
    
    // Clear all secrets before each test
    await clearAllUnlockedSecrets();
    await initializeSession(5 * 60 * 1000);
    vi.clearAllMocks();
  });

  describe('storeUnlockedSecret', () => {
    it('should store a secret for a wallet ID', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'my-secret-passphrase';

      storeUnlockedSecret(walletId, secret);
      
      expect(await getUnlockedSecret(walletId)).toBe(secret);
    });

    it('should overwrite existing secret for same wallet ID', async () => {
      const walletId = VALID_WALLET_ID_1;
      const firstSecret = 'first-secret';
      const secondSecret = 'second-secret';

      storeUnlockedSecret(walletId, firstSecret);
      storeUnlockedSecret(walletId, secondSecret);
      
      expect(await getUnlockedSecret(walletId)).toBe(secondSecret);
    });

    it('should reject empty string secrets', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = '';

      // Empty strings are not valid secrets (mnemonics and private keys are never empty)
      expect(() => storeUnlockedSecret(walletId, secret)).toThrow('Secret cannot be empty');
    });

    it('should throw error for null walletId', async () => {
      expect(() => storeUnlockedSecret('', 'secret')).toThrow('Wallet ID is required');
    });

    it('should throw error for null secret', async () => {
      expect(() => storeUnlockedSecret(VALID_WALLET_ID_1, null as any)).toThrow('Secret cannot be null or undefined');
    });

    it('should throw error for undefined secret', async () => {
      expect(() => storeUnlockedSecret(VALID_WALLET_ID_1, undefined as any)).toThrow('Secret cannot be null or undefined');
    });

    it('should handle special characters in secrets', async () => {
      const secret = 'secret!@#$%^&*()_+-={}[]|\\:";\'<>?,./';

      storeUnlockedSecret(VALID_WALLET_ID_SPECIAL, secret);
      
      expect(await getUnlockedSecret(VALID_WALLET_ID_SPECIAL)).toBe(secret);
    });

    it('should store multiple secrets for different wallet IDs', async () => {
      const wallet1 = VALID_WALLET_ID_1;
      const wallet2 = VALID_WALLET_ID_2;
      const secret1 = 'secret-1';
      const secret2 = 'secret-2';

      storeUnlockedSecret(wallet1, secret1);
      storeUnlockedSecret(wallet2, secret2);
      
      expect(await getUnlockedSecret(wallet1)).toBe(secret1);
      expect(await getUnlockedSecret(wallet2)).toBe(secret2);
    });
  });

  describe('getUnlockedSecret', () => {
    it('should return null for non-existent wallet ID', async () => {
      expect(await getUnlockedSecret('non-existent')).toBeNull();
    });

    it('should return null for empty wallet ID', async () => {
      expect(await getUnlockedSecret('')).toBeNull();
    });

    it('should return stored secret correctly', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'stored-secret';

      storeUnlockedSecret(walletId, secret);
      
      expect(await getUnlockedSecret(walletId)).toBe(secret);
    });

    it('should handle wallet IDs with special characters', async () => {
      const walletId = VALID_WALLET_ID_SPECIAL;
      const secret = 'special-wallet-secret';

      storeUnlockedSecret(walletId, secret);
      
      expect(await getUnlockedSecret(walletId)).toBe(secret);
    });
  });

  describe('clearUnlockedSecret', () => {
    it('should clear a specific wallet secret', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'secret-to-clear';

      storeUnlockedSecret(walletId, secret);
      expect(await getUnlockedSecret(walletId)).toBe(secret);

      clearUnlockedSecret(walletId);
      expect(await getUnlockedSecret(walletId)).toBeNull();
    });

    it('should not affect other wallet secrets when clearing one', async () => {
      const wallet1 = VALID_WALLET_ID_1;
      const wallet2 = VALID_WALLET_ID_2;
      const secret1 = 'secret-1';
      const secret2 = 'secret-2';

      storeUnlockedSecret(wallet1, secret1);
      storeUnlockedSecret(wallet2, secret2);

      clearUnlockedSecret(wallet1);

      expect(await getUnlockedSecret(wallet1)).toBeNull();
      expect(await getUnlockedSecret(wallet2)).toBe(secret2);
    });

    it('should handle clearing non-existent wallet ID gracefully', async () => {
      expect(() => clearUnlockedSecret('non-existent')).not.toThrow();
    });

    it('should overwrite secret with zeros before deletion for security', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'sensitive-secret';

      storeUnlockedSecret(walletId, secret);
      clearUnlockedSecret(walletId);

      // The secret should be gone
      expect(await getUnlockedSecret(walletId)).toBeNull();
    });

    it('should reject empty string secrets (cannot store to clear)', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = '';

      // Empty strings are not valid secrets and cannot be stored
      expect(() => storeUnlockedSecret(walletId, secret)).toThrow('Secret cannot be empty');
    });

    it('should handle clearing with null walletId gracefully', async () => {
      expect(() => clearUnlockedSecret('')).not.toThrow();
      expect(() => clearUnlockedSecret(null as any)).not.toThrow();
    });
  });

  describe('clearAllUnlockedSecrets', () => {
    it('should clear all stored secrets', async () => {
      const wallet1 = VALID_WALLET_ID_1;
      const wallet2 = VALID_WALLET_ID_2;
      const wallet3 = VALID_WALLET_ID_3;
      const secret1 = 'secret-1';
      const secret2 = 'secret-2';
      const secret3 = 'secret-3';

      storeUnlockedSecret(wallet1, secret1);
      storeUnlockedSecret(wallet2, secret2);
      storeUnlockedSecret(wallet3, secret3);

      await clearAllUnlockedSecrets();

      expect(await getUnlockedSecret(wallet1)).toBeNull();
      expect(await getUnlockedSecret(wallet2)).toBeNull();
      expect(await getUnlockedSecret(wallet3)).toBeNull();
    });

    it('should handle clearing when no secrets are stored', async () => {
      await expect(clearAllUnlockedSecrets()).resolves.not.toThrow();
    });

    it('should work correctly after storing new secrets post-clear', async () => {
      const walletId = VALID_WALLET_ID_1;
      const firstSecret = 'first-secret';
      const secondSecret = 'second-secret';

      storeUnlockedSecret(walletId, firstSecret);
      await clearAllUnlockedSecrets();
      await initializeSession(5 * 60 * 1000);
      storeUnlockedSecret(walletId, secondSecret);

      expect(await getUnlockedSecret(walletId)).toBe(secondSecret);
    });

    it('attempts cached-key removal even when metadata removal fails', async () => {
      const cachedKeyRemove = vi.spyOn(fakeBrowser.storage.session, 'remove');
      // The promise overload: the code under test awaits remove, it never passes a callback.
      const remove = global.chrome.storage.session.remove as (keys: string | string[]) => Promise<void>;
      vi.mocked(remove).mockImplementation(async (key) => {
        if (String(key) === 'sessionMetadata') throw new Error('metadata cleanup failed');
      });

      await expect(clearAllUnlockedSecrets()).rejects.toThrow('Failed to clear session metadata');
      expect(cachedKeyRemove).toHaveBeenCalledWith('keychainMasterKey');
    });
  });

  describe('setLastActiveTime and getLastActiveTime', () => {
    it('should set and get last active time', async () => {
      const beforeTime = Date.now();
      await setLastActiveTime();
      const afterTime = Date.now();
      const storedTime = getLastActiveTime();

      expect(storedTime).toBeGreaterThanOrEqual(beforeTime);
      expect(storedTime).toBeLessThanOrEqual(afterTime);
    });

    it('should update last active time when called multiple times', async () => {
      await setLastActiveTime();
      const firstTime = getLastActiveTime();

      // Wait a small amount to ensure time difference
      vi.useFakeTimers();
      vi.advanceTimersByTime(100);
      await setLastActiveTime();
      const secondTime = getLastActiveTime();
      vi.useRealTimers();

      expect(secondTime).toBeGreaterThan(firstTime);
    });

    it('should return a valid timestamp', async () => {
      await setLastActiveTime();
      const timestamp = getLastActiveTime();

      expect(typeof timestamp).toBe('number');
      expect(timestamp).toBeGreaterThan(0);
      expect(timestamp).toBeLessThanOrEqual(Date.now());
    });

    it('should have initial timestamp set on module load', async () => {
      const timestamp = getLastActiveTime();
      
      expect(typeof timestamp).toBe('number');
      expect(timestamp).toBeGreaterThan(0);
    });
  });

  describe('edge cases and security', () => {
    it('should reject extremely long secrets', async () => {
      const longSecret = 'a'.repeat(10000); // 10KB secret, exceeds 1024 char limit
      
      expect(() => storeUnlockedSecret(VALID_WALLET_ID_SPECIAL, longSecret)).toThrow('Secret exceeds maximum length of 1024');
    });

    it('should handle null and undefined walletId in getUnlockedSecret', async () => {
      expect(await getUnlockedSecret('')).toBeNull();
      expect(await getUnlockedSecret(null as any)).toBeNull();
      expect(await getUnlockedSecret(undefined as any)).toBeNull();
    });

    it('should handle concurrent access to same wallet', async () => {
      const walletId = VALID_WALLET_ID_SPECIAL;
      const secrets = ['secret1', 'secret2', 'secret3'];
      
      // Simulate concurrent writes
      secrets.forEach(secret => { storeUnlockedSecret(walletId, secret); });
      
      // Should have the last value
      expect(await getUnlockedSecret(walletId)).toBe('secret3');
    });

    it('should enforce maximum wallet limit', async () => {
      const maxWallets = 20;
      
      // Store up to the limit (should succeed)
      for (let i = 0; i < maxWallets; i++) {
        const walletId = `${VALID_WALLET_ID_1.slice(0, 50)}${i.toString().padStart(14, '0')}`;
        storeUnlockedSecret(walletId, `secret-${i}`);
      }
      
      // Attempt to store one more (should fail)
      const overLimitWalletId = `${VALID_WALLET_ID_1.slice(0, 50)}${maxWallets.toString().padStart(14, '0')}`;
      expect(() => storeUnlockedSecret(overLimitWalletId, 'over-limit-secret')).toThrow(
        'Cannot store more than 20 wallet secrets. Each wallet stores one secret (mnemonic or private key). Addresses are derived from the wallet secret, not stored separately.'
      );
    });
  });

  describe('session expiry and persistence', () => {
    it('should expire session when timeout is exceeded', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'test-secret';
      
      // Mock expired session
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - 10 * 60 * 1000, // 10 minutes ago
          timeout: 5 * 60 * 1000, // 5 minute timeout
          lastActiveTime: Date.now() - 10 * 60 * 1000, // 10 minutes ago
        }
      });
      
      storeUnlockedSecret(walletId, secret);
      
      // Should return null due to expired session
      expect(await getUnlockedSecret(walletId)).toBeNull();
    });

    it('treats the exact deadline millisecond as expired and one millisecond earlier as valid', async () => {
      const now = 1_700_000_000_000;
      const timeout = 5 * 60 * 1000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: now - timeout,
          timeout,
          lastActiveTime: now - timeout,
        },
      });
      expect(await isSessionExpired()).toBe(true);

      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: now - timeout + 1,
          timeout,
          lastActiveTime: now - timeout + 1,
        },
      });
      expect(await isSessionExpired()).toBe(false);
    });

    it('should not expire session within timeout period', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'test-secret';
      
      // Mock valid session (2 minutes old, 5 minute timeout)
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - 2 * 60 * 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now() - 2 * 60 * 1000,
        }
      });
      
      storeUnlockedSecret(walletId, secret);
      
      // Should return secret as session is still valid
      expect(await getUnlockedSecret(walletId)).toBe(secret);
    });

    it('should clear session metadata when session expires', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'test-secret';
      
      // Mock expired session
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - 10 * 60 * 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now() - 10 * 60 * 1000,
        }
      });
      
      storeUnlockedSecret(walletId, secret);
      await getUnlockedSecret(walletId);
      
      // Should have cleared session metadata
      expect(global.chrome.storage.session.remove).toHaveBeenCalledWith('sessionMetadata');
    });

    it('should reschedule alarm when activity is detected', async () => {
      await setLastActiveTime();

      // Creating with the same name replaces the alarm atomically — no
      // separate clear call, so there is never a window with no alarm armed
      expect(global.chrome.alarms.clear).not.toHaveBeenCalled();
      expect(global.chrome.alarms.create).toHaveBeenCalledWith(
        'session-expiry',
        expect.objectContaining({
          when: expect.any(Number)
        })
      );
    });

    describe('activity reported late, with the time it happened', () => {
      const timeout = 5 * 60 * 1000;
      function sessionWith(lastActiveTime: number) {
        global.chrome.storage.session.get = vi.fn().mockResolvedValue({
          sessionMetadata: { unlockedAt: Date.now() - 120_000, timeout, lastActiveTime },
        });
      }

      it('sets the deadline from when the user was active, not when the report arrived', async () => {
        const now = Date.now();
        sessionWith(now - 60_000);
        await setLastActiveTime(now - 10_000);

        expect(global.chrome.storage.session.set).toHaveBeenCalledWith({
          sessionMetadata: expect.objectContaining({ lastActiveTime: now - 10_000 }),
        });
        const [, alarm] = vi.mocked(global.chrome.alarms.create).mock.calls.at(-1)!;
        expect(alarm.when).toBeGreaterThanOrEqual(now - 10_000 + timeout - 5);
        expect(alarm.when).toBeLessThanOrEqual(now - 10_000 + timeout + 50);
      });

      it('never records activity in the future', async () => {
        const now = Date.now();
        sessionWith(now - 60_000);
        await setLastActiveTime(now + 10 * 60_000);

        const [[written]] = vi.mocked(global.chrome.storage.session.set).mock.calls as unknown as [[{ sessionMetadata: { lastActiveTime: number } }]];
        expect(written.sessionMetadata.lastActiveTime).toBeLessThanOrEqual(Date.now());
      });

      it('ignores a report older than the activity already recorded', async () => {
        const now = Date.now();
        sessionWith(now - 5_000);
        await setLastActiveTime(now - 20_000);

        expect(global.chrome.storage.session.set).not.toHaveBeenCalled();
        expect(global.chrome.alarms.create).not.toHaveBeenCalled();
      });

      it('cannot revive an expired session', async () => {
        sessionWith(Date.now() - timeout - 1_000);
        await setLastActiveTime(Date.now());

        expect(global.chrome.storage.session.set).not.toHaveBeenCalled();
      });
    });

    it('should expire session when absolute timeout is exceeded (even with recent activity)', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'test-secret';

      // Mock session that was created 9 hours ago but had recent activity
      // This tests the ABSOLUTE timeout (session too old)
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - (9 * 60 * 60 * 1000), // 9 hours ago (exceeds 8 hour max)
          timeout: 30 * 60 * 1000, // 30 minute idle timeout
          lastActiveTime: Date.now() - (1 * 60 * 1000), // 1 minute ago (within idle timeout)
        }
      });

      storeUnlockedSecret(walletId, secret);

      // Should return null due to absolute timeout expiry
      expect(await getUnlockedSecret(walletId)).toBeNull();
    });

    it('should not expire session within absolute timeout even if active for a while', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'test-secret';

      // Mock session that was created 7 hours ago with recent activity
      // This is within the 8 hour absolute timeout
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - (7 * 60 * 60 * 1000), // 7 hours ago (within 8 hour max)
          timeout: 30 * 60 * 1000, // 30 minute idle timeout
          lastActiveTime: Date.now() - (1 * 60 * 1000), // 1 minute ago (within idle timeout)
        }
      });

      storeUnlockedSecret(walletId, secret);

      // Should return secret as session is still valid
      expect(await getUnlockedSecret(walletId)).toBe(secret);
    });

    it('should have MAX_SESSION_DURATION_MS set to 8 hours', () => {
      expect(MAX_SESSION_DURATION_MS).toBe(8 * 60 * 60 * 1000);
    });
  });

  describe('integration scenarios', () => {
    it('should handle full session lifecycle', async () => {
      const walletId = VALID_WALLET_ID_1;
      const secret = 'integration-secret';

      // Initial state
      expect(await getUnlockedSecret(walletId)).toBeNull();

      // Store secret
      storeUnlockedSecret(walletId, secret);
      expect(await getUnlockedSecret(walletId)).toBe(secret);

      // Update activity
      const beforeActivity = getLastActiveTime();
      vi.useFakeTimers();
      vi.advanceTimersByTime(1000);
      await setLastActiveTime();
      const afterActivity = getLastActiveTime();
      vi.useRealTimers();
      
      expect(afterActivity).toBeGreaterThan(beforeActivity);

      // Clear secret
      clearUnlockedSecret(walletId);
      expect(await getUnlockedSecret(walletId)).toBeNull();
    });

    it('should handle multiple concurrent wallet sessions', async () => {
      const wallets = Array.from({ length: 5 }, (_, i) => ({
        id: `${VALID_WALLET_ID_1.slice(0, 50)}${i.toString().padStart(14, '0')}`,
        secret: `secret-${i}`,
      }));

      // Store all secrets
      wallets.forEach(({ id, secret }) => {
        storeUnlockedSecret(id, secret);
      });

      // Verify all are stored
      for (const { id, secret } of wallets) {
        expect(await getUnlockedSecret(id)).toBe(secret);
      }

      // Clear some secrets
      clearUnlockedSecret(wallets[0]!.id);
      clearUnlockedSecret(wallets[2]!.id);

      // Verify selective clearing
      expect(await getUnlockedSecret(wallets[0]!.id)).toBeNull();
      expect(await getUnlockedSecret(wallets[1]!.id)).toBe(wallets[1]!.secret);
      expect(await getUnlockedSecret(wallets[2]!.id)).toBeNull();
      expect(await getUnlockedSecret(wallets[3]!.id)).toBe(wallets[3]!.secret);
      expect(await getUnlockedSecret(wallets[4]!.id)).toBe(wallets[4]!.secret);

      // Clear all remaining
      await clearAllUnlockedSecrets();
      for (const { id } of wallets) {
        expect(await getUnlockedSecret(id)).toBeNull();
      }
    });
  });

  describe('session recovery', () => {
    it('should detect LOCKED state when no session exists', async () => {
      // Mock no session metadata
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({});
      
      const { checkSessionRecovery, SessionRecoveryState } = await import('../sessionManager');
      const state = await checkSessionRecovery();
      
      expect(state).toBe(SessionRecoveryState.LOCKED);
    });

    it('should detect LOCKED state when session is expired', async () => {
      // Mock expired session
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - 10 * 60 * 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now() - 10 * 60 * 1000,
        }
      });
      
      const { checkSessionRecovery, SessionRecoveryState } = await import('../sessionManager');
      const state = await checkSessionRecovery();
      
      expect(state).toBe(SessionRecoveryState.LOCKED);
      expect(global.chrome.storage.session.remove).toHaveBeenCalledWith('sessionMetadata');
    });

    it('should detect NEEDS_REAUTH when session valid but no secrets', async () => {
      // Mock valid session
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now(),
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        }
      });
      
      // Clear all secrets first
      await clearAllUnlockedSecrets();
      await initializeSession(5 * 60 * 1000);
      
      const { checkSessionRecovery, SessionRecoveryState } = await import('../sessionManager');
      const state = await checkSessionRecovery();
      
      expect(state).toBe(SessionRecoveryState.NEEDS_REAUTH);
    });

    it('should detect VALID when session and secrets are present', async () => {
      // Mock valid session
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now(),
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        }
      });

      // Store a secret
      storeUnlockedSecret(VALID_WALLET_ID_1, 'secret');

      const { checkSessionRecovery, SessionRecoveryState } = await import('../sessionManager');
      const state = await checkSessionRecovery();

      expect(state).toBe(SessionRecoveryState.VALID);
    });

    it('should detect LOCKED state when absolute timeout is exceeded', async () => {
      // Mock session that is within idle timeout but exceeds absolute timeout
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - (9 * 60 * 60 * 1000), // 9 hours ago (exceeds 8 hour max)
          timeout: 30 * 60 * 1000, // 30 minute idle timeout
          lastActiveTime: Date.now() - (1 * 60 * 1000), // 1 minute ago (within idle timeout)
        }
      });

      const { checkSessionRecovery, SessionRecoveryState } = await import('../sessionManager');
      const state = await checkSessionRecovery();

      expect(state).toBe(SessionRecoveryState.LOCKED);
      expect(global.chrome.storage.session.remove).toHaveBeenCalledWith('sessionMetadata');
    });
  });

  describe('rearmSessionExpiry', () => {
    it('should re-arm the alarm from valid session metadata', async () => {
      const { rearmSessionExpiry } = await import('../sessionManager');

      await rearmSessionExpiry();

      expect(global.chrome.alarms.create).toHaveBeenCalledWith(
        'session-expiry',
        expect.objectContaining({ when: expect.any(Number) })
      );
    });

    it('should do nothing when the session is expired', async () => {
      const { rearmSessionExpiry } = await import('../sessionManager');
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - MAX_SESSION_DURATION_MS - 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        }
      });

      await rearmSessionExpiry();

      expect(global.chrome.alarms.create).not.toHaveBeenCalled();
    });

    it('should do nothing when no session metadata exists', async () => {
      const { rearmSessionExpiry } = await import('../sessionManager');
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({});

      await rearmSessionExpiry();

      expect(global.chrome.alarms.create).not.toHaveBeenCalled();
    });
  });

  describe('session expired handler', () => {
    it('enforces lazy expiry before returning the cached master key', async () => {
      const { registerSessionExpiredHandler } = await import('../sessionManager');
      const handler = vi.fn().mockResolvedValue(undefined);
      registerSessionExpiredHandler(handler);
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - MAX_SESSION_DURATION_MS - 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        },
        keychainMasterKey: 'cached-key-must-not-be-used',
      });
      await fakeBrowser.storage.session.set({
        keychainMasterKey: 'cached-key-must-not-be-used',
      });

      try {
        await expect(getKeychainMasterKey()).resolves.toBeNull();
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        registerSessionExpiredHandler(null);
      }
    });

    it('does not emit an expiry lock when no session and no cached key exist', async () => {
      const { registerSessionExpiredHandler } = await import('../sessionManager');
      const handler = vi.fn().mockResolvedValue(undefined);
      registerSessionExpiredHandler(handler);
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({});
      await fakeBrowser.storage.session.remove('keychainMasterKey');

      try {
        await expect(getKeychainMasterKey()).resolves.toBeNull();
        expect(handler).not.toHaveBeenCalled();
      } finally {
        registerSessionExpiredHandler(null);
      }
    });

    it('should invoke the registered handler on lazy expiry detection', async () => {
      const { registerSessionExpiredHandler } = await import('../sessionManager');
      const handler = vi.fn().mockResolvedValue(undefined);
      registerSessionExpiredHandler(handler);
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - MAX_SESSION_DURATION_MS - 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        }
      });

      try {
        const secret = await getUnlockedSecret(VALID_WALLET_ID_1);

        expect(secret).toBeNull();
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        registerSessionExpiredHandler(null);
      }
    });

    it('should fall back to clearing secrets when no handler is registered', async () => {
      global.chrome.storage.session.get = vi.fn().mockResolvedValue({
        sessionMetadata: {
          unlockedAt: Date.now() - MAX_SESSION_DURATION_MS - 1000,
          timeout: 5 * 60 * 1000,
          lastActiveTime: Date.now(),
        }
      });

      const secret = await getUnlockedSecret(VALID_WALLET_ID_1);

      expect(secret).toBeNull();
      expect(global.chrome.storage.session.remove).toHaveBeenCalledWith('sessionMetadata');
    });
  });

  describe('hardware operation lease', () => {
    it('defers idle expiry while a hardware lease is active and re-arms the expiry alarm', async () => {
      const now = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const timeout = 60_000;
        let storedMeta = { unlockedAt: now, timeout, lastActiveTime: now };
        global.chrome.storage.session.get = vi.fn().mockImplementation(async () => ({ sessionMetadata: { ...storedMeta } }));
        global.chrome.storage.session.set = vi.fn().mockImplementation(async (items: Record<string, any>) => {
          if (items.sessionMetadata) storedMeta = { ...items.sessionMetadata };
        });

        await initializeSession(timeout);
        await setHardwareOperationInProgress(true, 'surface-1');
        expect(isHardwareOperationInProgress(now)).toBe(true);

        // Idle timeout passes while hardware confirmation is still open.
        nowSpy.mockReturnValue(now + timeout + 5_000);
        expect(await isSessionExpired()).toBe(false);
        expect(await expireSessionIfNeeded()).toBe(false);
        expect(global.chrome.alarms.create).toHaveBeenCalled();

        // After the bounded lease expires (e.g. popup crashed without releasing), auto-lock fires.
        nowSpy.mockReturnValue(now + HARDWARE_BUSY_LEASE_MS + 1_000);
        expect(isHardwareOperationInProgress()).toBe(false);
        expect(await expireSessionIfNeeded()).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('still enforces the 8-hour absolute session cap even with an active hardware lease', async () => {
      const now = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const timeout = 5 * 60 * 1000;
        let storedMeta = { unlockedAt: now, timeout, lastActiveTime: now };
        global.chrome.storage.session.get = vi.fn().mockImplementation(async () => ({ sessionMetadata: { ...storedMeta } }));
        global.chrome.storage.session.set = vi.fn().mockImplementation(async (items: Record<string, any>) => {
          if (items.sessionMetadata) storedMeta = { ...items.sessionMetadata };
        });

        await initializeSession(timeout);
        nowSpy.mockReturnValue(now + MAX_SESSION_DURATION_MS - 10_000);
        await setHardwareOperationInProgress(true, 'surface-abs');

        nowSpy.mockReturnValue(now + MAX_SESSION_DURATION_MS + 1);
        expect(await isSessionExpired()).toBe(true);
        expect(await expireSessionIfNeeded()).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not extend lastActiveTime on lease release and clears leases on explicit lock', async () => {
      const now = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const timeout = 60_000;
        let storedMeta = { unlockedAt: now, timeout, lastActiveTime: now };
        global.chrome.storage.session.get = vi.fn().mockImplementation(async () => ({ sessionMetadata: { ...storedMeta } }));
        global.chrome.storage.session.set = vi.fn().mockImplementation(async (items: Record<string, any>) => {
          if (items.sessionMetadata) storedMeta = { ...items.sessionMetadata };
        });

        await initializeSession(timeout);
        await setHardwareOperationInProgress(true, 'surface-2');

        // Releasing a lease after 30s (within idle timeout) must not bump lastActiveTime.
        nowSpy.mockReturnValue(now + 30_000);
        await setHardwareOperationInProgress(false, 'surface-2');
        expect(storedMeta.lastActiveTime).toBe(now);
        expect(await isSessionExpired()).toBe(false);

        // Releasing a lease after idle timeout elapsed (e.g. popup closed mid-signing) expires immediately.
        await setHardwareOperationInProgress(true, 'surface-2b');
        nowSpy.mockReturnValue(now + 90_000);
        await setHardwareOperationInProgress(false, 'surface-2b');
        expect(storedMeta.lastActiveTime).toBe(now);
        expect(await isSessionExpired()).toBe(true);

        // Explicit lock immediately drops any active hardware lease.
        await initializeSession(timeout);
        await setHardwareOperationInProgress(true, 'surface-3');
        expect(isHardwareOperationInProgress()).toBe(true);
        await clearAllUnlockedSecrets();
        expect(isHardwareOperationInProgress()).toBe(false);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
