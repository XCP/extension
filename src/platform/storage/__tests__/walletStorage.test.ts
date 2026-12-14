import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { KeychainRecord } from '@/types/wallet';
import {
  assertNoKeychainRecord,
  deleteKeychain,
  getKeychainRecord,
  keychainExists,
  readKeychainStorageStatus,
  saveKeychainRecord,
} from '../walletStorage';

describe('walletStorage.ts', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  const createTestKeychainRecord = (): KeychainRecord => ({
    version: 1,
    kdf: { iterations: 600000 },
    salt: 'dGVzdC1zYWx0', // base64 "test-salt"
    encryptedKeychain: 'encrypted-keychain-data',
  });

  describe('getKeychainRecord', () => {
    it('should return null when no keychain exists', async () => {
      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('should return keychain record when it exists', async () => {
      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);

      const result = await getKeychainRecord();
      expect(result).toEqual(record);
    });

    it('should return null for invalid/corrupted data', async () => {
      // Manually set invalid data in storage
      await fakeBrowser.storage.local.set({
        keychainRecord: { invalid: 'data' },
      });

      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('accepts valid Argon2id keychain records and rejects weakened Argon2id parameters', async () => {
      const validRecord: KeychainRecord = {
        version: 1,
        kdf: { algorithm: 'argon2id', m: 32_768, t: 2, p: 1 },
        salt: 'dGVzdC1zYWx0',
        encryptedKeychain: 'encrypted-keychain-data',
      };
      await saveKeychainRecord(validRecord);
      expect(await getKeychainRecord()).toEqual(validRecord);

      await fakeBrowser.storage.local.set({
        keychainRecord_test: {
          ...validRecord,
          kdf: { algorithm: 'argon2id', m: 1024, t: 1, p: 1 },
        },
      });
      expect(await getKeychainRecord()).toBeNull();
    });
  });

  describe('assertNoKeychainRecord', () => {
    it('allows creation only when storage proves the keychain is absent', async () => {
      await expect(assertNoKeychainRecord()).resolves.toBeUndefined();
    });

    it('refuses to treat an existing keychain as first-run storage', async () => {
      await saveKeychainRecord(createTestKeychainRecord());

      await expect(assertNoKeychainRecord()).rejects.toThrow('already exists');
    });

    it('refuses to treat corrupted or unreadable storage as absent', async () => {
      await fakeBrowser.storage.local.set({ keychainRecord_test: { broken: true } });
      await expect(assertNoKeychainRecord()).rejects.toThrow('corrupted');

      const getSpy = vi.spyOn(fakeBrowser.storage.local, 'get').mockRejectedValueOnce(new Error('disk io'));
      try {
        await expect(assertNoKeychainRecord()).rejects.toThrow('Could not verify');
      } finally {
        getSpy.mockRestore();
      }
    });
  });

  describe('readKeychainStorageStatus', () => {
    it('distinguishes absent, present, corrupt, and unreadable storage states', async () => {
      expect(await readKeychainStorageStatus()).toEqual({ state: 'absent' });

      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);
      expect(await readKeychainStorageStatus()).toEqual({ state: 'present', record });

      await fakeBrowser.storage.local.set({ keychainRecord_test: { version: 'bad' } });
      expect(await readKeychainStorageStatus()).toEqual({ state: 'corrupt' });

      const getSpy = vi.spyOn(fakeBrowser.storage.local, 'get').mockRejectedValueOnce(new Error('storage fault'));
      try {
        expect(await readKeychainStorageStatus()).toEqual({ state: 'unreadable' });
      } finally {
        getSpy.mockRestore();
      }
    });
  });

  describe('saveKeychainRecord', () => {
    it('should save keychain record to storage', async () => {
      const record = createTestKeychainRecord();

      await saveKeychainRecord(record);

      const result = await getKeychainRecord();
      expect(result).toEqual(record);
    });

    it('should overwrite existing keychain record', async () => {
      const record1 = createTestKeychainRecord();
      const record2: KeychainRecord = {
        version: 1,
        kdf: { iterations: 700000 },
        salt: 'bmV3LXNhbHQ=', // "new-salt"
        encryptedKeychain: 'new-encrypted-data',
      };

      await saveKeychainRecord(record1);
      await saveKeychainRecord(record2);

      const result = await getKeychainRecord();
      expect(result).toEqual(record2);
    });
  });

  describe('keychainExists', () => {
    it('should return false when no keychain exists', async () => {
      const result = await keychainExists();
      expect(result).toBe(false);
    });

    it('should return true when keychain exists', async () => {
      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);

      const result = await keychainExists();
      expect(result).toBe(true);
    });

    it('should return false after keychain is deleted', async () => {
      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);
      expect(await keychainExists()).toBe(true);

      await deleteKeychain();

      expect(await keychainExists()).toBe(false);
    });
  });

  describe('deleteKeychain', () => {
    it('should delete existing keychain', async () => {
      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);
      expect(await getKeychainRecord()).not.toBeNull();

      await deleteKeychain();

      expect(await getKeychainRecord()).toBeNull();
    });

    it('should not throw when deleting non-existent keychain', async () => {
      await expect(deleteKeychain()).resolves.not.toThrow();
    });
  });

  describe('KeychainRecord validation', () => {
    it('should validate version field', async () => {
      // Missing version
      await fakeBrowser.storage.local.set({
        keychainRecord: {
          kdf: { iterations: 600000 },
          salt: 'test',
          encryptedKeychain: 'data',
        },
      });

      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('should validate salt field', async () => {
      // Missing salt
      await fakeBrowser.storage.local.set({
        keychainRecord: {
          version: 1,
          kdf: { iterations: 600000 },
          encryptedKeychain: 'data',
        },
      });

      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('should validate encryptedKeychain field', async () => {
      // Missing encryptedKeychain
      await fakeBrowser.storage.local.set({
        keychainRecord: {
          version: 1,
          kdf: { iterations: 600000 },
          salt: 'test',
        },
      });

      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('should validate kdf.iterations field', async () => {
      // Missing kdf.iterations
      await fakeBrowser.storage.local.set({
        keychainRecord: {
          version: 1,
          kdf: {},
          salt: 'test',
          encryptedKeychain: 'data',
        },
      });

      const result = await getKeychainRecord();
      expect(result).toBeNull();
    });

    it('should accept valid keychain record', async () => {
      const record = createTestKeychainRecord();
      await saveKeychainRecord(record);

      const result = await getKeychainRecord();
      expect(result).toEqual(record);
      expect(result?.version).toBe(1);
      expect(result?.kdf).toEqual({ iterations: 600000 });
      expect(result?.salt).toBe('dGVzdC1zYWx0');
      expect(result?.encryptedKeychain).toBe('encrypted-keychain-data');
    });
  });
});
