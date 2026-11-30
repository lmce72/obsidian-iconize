import { describe, expect, it } from 'vitest';
import type { App, SecretStorage } from 'obsidian';
import {
  aiSecretId,
  buildAiConfig,
  configuredSecretId,
  getAiApiKey,
  getSecretStorage,
  isSecretEncryptionAvailable,
  saveAiLocalKey,
  saveAiSecretId,
} from './ai-config';
import type { IconFolderSettings } from '@app/settings/data';

interface FakeApp {
  app: App;
  local: Map<string, unknown>;
}

/** 最小 App 替身：密钥库 + 本机存储 / Minimal App with keychain and local storage. */
function appWith(
  vaultName: string,
  storage?: Partial<SecretStorage> & {
    isEncryptionAvailable?: () => boolean;
  },
  initialLocal: Record<string, unknown> = {},
): FakeApp {
  const local = new Map<string, unknown>(Object.entries(initialLocal));
  const app = {
    vault: { getName: () => vaultName },
    secretStorage: storage,
    loadLocalStorage: (key: string): unknown =>
      local.has(key) ? local.get(key) : null,
    saveLocalStorage: (key: string, value: unknown): void => {
      if (value === null || value === undefined) local.delete(key);
      else local.set(key, value);
    },
  } as unknown as App;
  return { app, local };
}

function settings(
  overrides: Partial<IconFolderSettings> = {},
): IconFolderSettings {
  return {
    aiApiUrl: 'https://api.example/v1',
    aiModel: 'test-model',
    aiDeferredFolders: [],
    aiCatalogLimit: 1500,
    ...overrides,
  } as IconFolderSettings;
}

/** 密钥值存在的内存密钥库 / In-memory keychain. */
function keychain(
  values: Record<string, string> = {},
): SecretStorage & { values: Record<string, string>; writes: string[] } {
  const store = {
    values: { ...values },
    writes: [] as string[],
    getSecret(id: string): string | null {
      return store.values[id] ?? null;
    },
    setSecret(id: string, secret: string): void {
      store.writes.push(id);
      store.values[id] = secret;
    },
    listSecrets: (): string[] => Object.keys(store.values),
  };
  return store;
}

describe('aiSecretId', () => {
  it('is lowercase, dash-separated and stable', () => {
    const { app } = appWith('My Vault');
    const id = aiSecretId(app);
    expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(id).toBe(aiSecretId(appWith('My Vault').app));
    expect(id.startsWith('iconize-ai-my-vault-')).toBe(true);
  });

  it('keeps names that slug to the same prefix apart', () => {
    expect(aiSecretId(appWith('My Vault').app)).not.toBe(
      aiSecretId(appWith('My-Vault').app),
    );
  });

  it('falls back to a vault slug when the name has no ascii letters', () => {
    expect(aiSecretId(appWith('笔记库').app)).toMatch(
      /^iconize-ai-vault-[0-9a-f]{8}$/,
    );
  });
});

describe('getSecretStorage', () => {
  it('rejects an incomplete storage object', () => {
    expect(getSecretStorage(appWith('Vault').app)).toBeNull();
    expect(
      getSecretStorage(appWith('Vault', { getSecret: () => null }).app),
    ).toBeNull();
  });

  it('returns a complete storage object', () => {
    const storage = keychain();
    expect(getSecretStorage(appWith('Vault', storage).app)).toBe(storage);
  });
});

describe('device-local key storage', () => {
  it('uses only local storage when no keychain exists', () => {
    const { app, local } = appWith('Vault');
    saveAiLocalKey(app, ' local-key ');
    expect(getAiApiKey(app)).toBe('local-key');
    expect([...local.values()]).toEqual(['local-key']);
  });

  it('never writes the key into settings or any synced field', () => {
    const { app } = appWith('Vault');
    const values = settings();
    saveAiLocalKey(app, 'secret');
    expect(buildAiConfig(app, values)).toEqual({
      apiUrl: 'https://api.example/v1',
      model: 'test-model',
      apiKey: 'secret',
    });
    expect(values).not.toHaveProperty('aiApiKey');
    expect(values).not.toHaveProperty('aiSecretId');
  });

  it('stores the selected keychain entry id locally', () => {
    const { app, local } = appWith('Vault', keychain());
    expect(configuredSecretId(app)).toBe(aiSecretId(app));
    saveAiSecretId(app, 'my-own-entry');
    expect(configuredSecretId(app)).toBe('my-own-entry');
    expect([...local.values()]).toContain('my-own-entry');
  });

  it('clears the local fallback once a keychain entry is selected', () => {
    const { app } = appWith('Vault', keychain());
    saveAiLocalKey(app, 'local-key');
    saveAiSecretId(app, 'my-own-entry');
    expect(getAiApiKey(app)).toBe('');
  });
});

describe('getAiApiKey', () => {
  it('prefers the keychain', () => {
    const id = aiSecretId(appWith('Vault').app);
    const { app } = appWith('Vault', keychain({ [id]: 'from-keychain' }));
    saveAiLocalKey(app, 'from-local');
    expect(getAiApiKey(app)).toBe('from-keychain');
  });

  it('migrates a local key into the keychain on first read', () => {
    const storage = keychain();
    const { app } = appWith('Vault', storage);
    saveAiLocalKey(app, 'legacy-local');
    expect(getAiApiKey(app)).toBe('legacy-local');
    expect(storage.values[aiSecretId(app)]).toBe('legacy-local');
    expect(storage.writes).toEqual([aiSecretId(app)]);
    // 迁移后本机明文被清除，后续读取走密钥库。 / The local copy is removed after migration.
    expect(getAiApiKey(app)).toBe('legacy-local');
    expect(storage.writes).toHaveLength(1);
  });

  it('falls back to the local value when migration fails', () => {
    const storage = keychain();
    storage.setSecret = () => {
      throw new Error('locked');
    };
    const { app } = appWith('Vault', storage);
    saveAiLocalKey(app, 'legacy-local');
    expect(getAiApiKey(app)).toBe('legacy-local');
  });

  it('returns an empty string when nothing is stored', () => {
    expect(getAiApiKey(appWith('Vault').app)).toBe('');
  });
});

describe('buildAiConfig', () => {
  it('requires a URL, model and key', () => {
    const { app } = appWith('Vault');
    expect(buildAiConfig(app, settings())).toBeNull();
    saveAiLocalKey(app, 'key');
    expect(buildAiConfig(app, settings({ aiApiUrl: '  ' }))).toBeNull();
    expect(buildAiConfig(app, settings({ aiModel: '' }))).toBeNull();
  });
});

describe('isSecretEncryptionAvailable', () => {
  it('defaults to true without the optional probe', () => {
    expect(isSecretEncryptionAvailable(appWith('Vault', keychain()).app)).toBe(
      true,
    );
  });

  it('reports the probe result and survives a throwing probe', () => {
    const base = keychain();
    expect(
      isSecretEncryptionAvailable(
        appWith('Vault', { ...base, isEncryptionAvailable: () => false }).app,
      ),
    ).toBe(false);
    expect(
      isSecretEncryptionAvailable(
        appWith('Vault', {
          ...base,
          isEncryptionAvailable: () => {
            throw new Error('nope');
          },
        }).app,
      ),
    ).toBe(true);
  });
});
