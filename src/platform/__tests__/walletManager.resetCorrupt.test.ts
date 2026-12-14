import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { readKeychainStorageStatus } from '@/platform/storage/walletStorage';
import { WalletManager } from '@/platform/walletManager';

// The keychain key under NODE_ENV=test (see walletStorage.ts).
const KEY = 'keychainRecord_test';

const validRecord = {
  version: 1,
  kdf: { iterations: 600000 },
  salt: 'c2FsdA==',
  encryptedKeychain: 'ZW5jcnlwdGVk',
};

describe('WalletManager.resetCorruptKeychain', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fakeBrowser.reset();
  });

  it('erases a stored record that fails validation', async () => {
    await fakeBrowser.storage.local.set({ [KEY]: { broken: true } });

    await new WalletManager().resetCorruptKeychain();

    expect(await readKeychainStorageStatus()).toEqual({ state: 'absent' });
  });

  it('refuses to erase a record that is not corrupt, which only the password can reset', async () => {
    await fakeBrowser.storage.local.set({ [KEY]: validRecord });

    await expect(new WalletManager().resetCorruptKeychain()).rejects.toThrow(/not corrupt/);

    expect(await readKeychainStorageStatus()).toEqual({ state: 'present', record: validRecord });
  });

  it('refuses when storage could not be read, since the vault there may be sound', async () => {
    await fakeBrowser.storage.local.set({ [KEY]: validRecord });
    vi.spyOn(fakeBrowser.storage.local, 'get').mockRejectedValueOnce(new Error('disk io'));

    await expect(new WalletManager().resetCorruptKeychain()).rejects.toThrow(/not corrupt/);

    expect(await readKeychainStorageStatus()).toEqual({ state: 'present', record: validRecord });
  });

  it('refuses when there is no record at all', async () => {
    await expect(new WalletManager().resetCorruptKeychain()).rejects.toThrow(/not corrupt/);
  });
});
