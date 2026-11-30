import type { App, SecretStorage } from 'obsidian';
import type { IconFolderSettings } from '@app/settings/data';

/** 密钥库在旧版本里不存在 / Secret storage is absent on older app versions. */
type AppWithSecrets = App & { secretStorage?: SecretStorage };
type SecretStorageWithEncryption = SecretStorage & {
  isEncryptionAvailable?: () => boolean;
};

/** 本机存储键前缀 / Prefix for device-local storage keys. */
const LOCAL_PREFIX = 'iconize:ai';

/** 稳定的 FNV-1a 哈希，仅用于区分同名清理后的库名。 / Stable FNV-1a, only to separate sanitized vault names. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * 每个库使用独立的密钥条目 / One keychain entry per vault.
 *
 * 密钥库是应用级而不是库级，所以条目名必须带上库名；否则两个库会互相覆盖密钥。
 * 条目名只允许小写字母数字和连字符，因此库名先清洗再用哈希区分。
 *
 * Secret storage is app-wide, not vault-wide, so the entry name must include the vault
 * name or two vaults would overwrite each other's key. Entry names allow only lowercase
 * alphanumerics and dashes, so the vault name is slugged and a hash keeps it unique.
 */
export function aiSecretId(app: App): string {
  const name = app.vault.getName().toLowerCase();
  const slug =
    name
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'vault';
  return `iconize-ai-${slug}-${shortHash(name)}`;
}

export function getSecretStorage(app: App): SecretStorage | null {
  const storage = (app as AppWithSecrets).secretStorage;
  return storage &&
    typeof storage.getSecret === 'function' &&
    typeof storage.setSecret === 'function'
    ? storage
    : null;
}

/** 系统密钥库是否加密；未加密时设置页需要说明。 / Whether the OS keychain encrypts entries. */
export function isSecretEncryptionAvailable(app: App): boolean {
  const storage = getSecretStorage(app) as SecretStorageWithEncryption | null;
  if (!storage?.isEncryptionAvailable) return true;
  try {
    return storage.isEncryptionAvailable();
  } catch {
    return true;
  }
}

/**
 * 本机存储键 / Device-local storage key.
 *
 * 密钥和选中的条目名都不进入 data.json：密钥库与 local storage 都是本机的，写进同步
 * 配置只会泄漏明文或让另一台设备读到不存在的条目。
 *
 * Neither the key nor the selected entry ID enters data.json: the keychain and local
 * storage are device-local. Syncing them would leak plaintext or point another device at
 * an entry that does not exist there.
 */
function localKey(app: App, suffix: 'key' | 'secret-id'): string {
  return `${LOCAL_PREFIX}:${shortHash(app.vault.getName())}:${suffix}`;
}

function readLocal(app: App, suffix: 'key' | 'secret-id'): string {
  try {
    const value = app.loadLocalStorage(localKey(app, suffix));
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function writeLocal(
  app: App,
  suffix: 'key' | 'secret-id',
  value: string | null,
): void {
  try {
    const trimmed = value?.trim() ?? '';
    app.saveLocalStorage(localKey(app, suffix), trimmed ? trimmed : null);
  } catch {
    // 本机存储不可用时保持内存里的值；下次启动可能需要重新填写。
    // When local storage is unavailable the in-memory value still works for this session.
  }
}

/** 当前选中的密钥条目；未选择时使用本库的默认条目。 / Selected entry, else the vault default. */
export function configuredSecretId(app: App): string {
  return readLocal(app, 'secret-id') || aiSecretId(app);
}

/**
 * 读取 API 密钥 / Reads the API key.
 *
 * 优先读系统密钥库。旧版本没有密钥库时读本机应用存储；首次在支持密钥库的版本上读取时，
 * 会把本机密钥迁移进密钥库并清掉本机明文。
 *
 * Prefers the OS keychain. Older apps without secret storage read device-local storage.
 * The first read on an app with a keychain migrates the local key into it and removes the
 * local plaintext.
 */
export function getAiApiKey(app: App): string {
  const storage = getSecretStorage(app);
  if (!storage) return readLocal(app, 'key');

  const secretId = configuredSecretId(app);
  try {
    const secret = storage.getSecret(secretId);
    if (secret && secret.trim()) return secret.trim();
  } catch {
    // 条目不存在或读取失败时尝试迁移本机密钥。 / Missing entry falls through to migration.
  }

  const localKeyValue = readLocal(app, 'key');
  if (!localKeyValue) return '';
  try {
    storage.setSecret(secretId, localKeyValue);
    writeLocal(app, 'key', null);
  } catch {
    // 迁移失败时仍用本机值，不让用户突然失去 AI 功能。
    // A failed migration still returns the local value, so AI does not suddenly stop.
  }
  return localKeyValue;
}

/** 保存用户选中的密钥条目名 / Persists the selected keychain entry id. */
export function saveAiSecretId(app: App, secretId: string | null): void {
  writeLocal(app, 'secret-id', secretId);
  // 密钥库成为权威后清除本机明文回退。 / The keychain is authoritative; drop the local key.
  writeLocal(app, 'key', null);
}

/** 没有密钥库时的本机密钥 / Device-local key when no keychain exists. */
export function saveAiLocalKey(app: App, key: string | null): void {
  writeLocal(app, 'key', key);
}

/** 接口配置；没有密钥或地址时返回 null，由调用方提示。 / Endpoint config, or null when incomplete. */
export interface AiEndpointConfig {
  apiUrl: string;
  model: string;
  apiKey: string;
}

export function buildAiConfig(
  app: App,
  settings: IconFolderSettings,
): AiEndpointConfig | null {
  const apiKey = getAiApiKey(app);
  const apiUrl = settings.aiApiUrl.trim();
  const model = settings.aiModel.trim();
  if (!apiKey || !apiUrl || !model) return null;
  return { apiUrl, model, apiKey };
}
