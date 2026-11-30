import { DataAdapter, FileSystemAdapter, Platform } from 'obsidian';
import type { ZipReader } from './zip-directory';
import { logger } from './logger';

export class ZipSourceChangedError extends Error {
  constructor() {
    super('ZIP source changed during reading');
    this.name = 'ZipSourceChangedError';
  }
}

/** 手机原生资源服务器支持 Range；仅取目录和目标 SVG，不把整包搬进 JS。
 * Read ranges from the mobile local-resource server instead of copying the entire archive. */
export async function createMobileZipReader(
  adapter: DataAdapter,
  vaultPath: string,
): Promise<ZipReader | null> {
  if (!Platform.isMobile || typeof adapter.getResourcePath !== 'function')
    return null;
  if (
    vaultPath.startsWith('/') ||
    vaultPath.split(/[\\/]/).some((segment) => segment === '..')
  )
    throw new Error('ZIP path must remain inside the vault');
  const url = new URL(adapter.getResourcePath(vaultPath));
  // 仅访问 Obsidian 的本地资源服务，绝不向外部站点发送资源请求。
  // Only the app's local resource server is eligible, never a remote origin.
  if (
    url.hostname !== 'localhost' ||
    !['http:', 'https:', 'capacitor:'].includes(url.protocol) ||
    !url.pathname.startsWith('/_capacitor_file_/')
  )
    return null;
  const initial = await adapter.stat(vaultPath);
  if (!initial || !Number.isSafeInteger(initial.size) || initial.size < 22)
    throw new Error('Invalid ZIP source');
  const size = initial.size;
  const read = async (
    offset: number,
    length: number,
    probe = false,
  ): Promise<Uint8Array | null> => {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > size
    )
      throw new Error('Invalid ZIP byte range');
    if (length === 0) return new Uint8Array(0);
    const current = await adapter.stat(vaultPath);
    if (current?.size !== size || current.mtime !== initial.mtime)
      throw new ZipSourceChangedError();
    const controller = new AbortController();
    // 原生资源也可能挂起；兼容没有 AbortSignal.timeout 的旧 WebView。
    // Local resources can stall too; retain support for older WebViews without timeout().
    const signal =
      typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(5000)
        : controller.signal;
    const timer =
      signal === controller.signal
        ? window.setTimeout(() => controller.abort(), 5000)
        : null;
    try {
      const end = offset + length - 1;
      const response = await fetch(url.href, {
        headers: { Range: `bytes=${offset}-${end}` },
        signal,
      });
      if (
        response.status !== 206 ||
        response.headers.get('content-range') !==
          `bytes ${offset}-${end}/${size}`
      ) {
        await response.body?.cancel();
        // 不支持 Range 时先取消整包响应，交给既有适配器回退一次。
        // Cancel an ignored probe before the existing adapter fallback reads the archive.
        if (probe && response.status === 200) return null;
        throw new Error(`Invalid ZIP range response (${response.status})`);
      }
      // 部分 Android 本地服务器只限制响应头，响应体仍发送到文件末尾。
      // Some Android local servers honor range headers but stream through EOF.
      // 收满目标范围即取消，绝不能对这个响应调用 arrayBuffer()。
      // Stop after the requested bytes; never buffer that response through arrayBuffer().
      if (!response.body) throw new Error('ZIP range stream is unavailable');
      const stream = response.body.getReader();
      const bytes = new Uint8Array(length);
      let received = 0;
      try {
        while (received < length) {
          const chunk = await stream.read();
          if (chunk.done) throw new Error('Truncated ZIP range');
          const count = Math.min(chunk.value.length, length - received);
          bytes.set(chunk.value.subarray(0, count), received);
          received += count;
        }
        return bytes;
      } finally {
        await stream.cancel();
      }
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  };
  if (!(await read(0, 1, true))) return null;
  return {
    size,
    residentBytes: 0,
    read: async (offset, length) => {
      const bytes = await read(offset, length);
      if (!bytes) throw new Error('ZIP range support disappeared');
      return bytes;
    },
  };
}

/**
 * 桌面端仅从真实 Vault 文件系统按范围读取；移动端不加载任何 Node 模块。
 * Read ranges only from a verified desktop vault; mobile never loads Node modules.
 */
export async function createDesktopZipReader(
  adapter: DataAdapter,
  vaultPath: string,
  loadDesktopModule: NodeJS.Require | null = typeof require === 'function'
    ? require
    : null,
): Promise<ZipReader | null> {
  if (!Platform.isDesktop || !(adapter instanceof FileSystemAdapter))
    return null;
  if (!loadDesktopModule) return null;
  // Electron 渲染进程的 import() 使用 Chromium 加载器，必须用宿主提供的 CJS 加载器。
  // The renderer's import() uses Chromium resolution; use the host's CJS loader after the platform guard.
  let fs: typeof import('fs');
  let path: typeof import('path');
  try {
    fs = loadDesktopModule('fs') as typeof import('fs');
    path = loadDesktopModule('path') as typeof import('path');
  } catch (error) {
    // 桌面范围读取是可选优化；宿主没有 Node 模块时仍用适配器读取。
    // Range reads are optional; retain adapter reads when host modules are unavailable.
    logger.warn(
      'Desktop ZIP modules unavailable; using the vault adapter',
      undefined,
      error,
    );
    return null;
  }
  if (
    typeof fs?.promises?.realpath !== 'function' ||
    typeof fs?.promises?.stat !== 'function' ||
    typeof fs?.promises?.open !== 'function' ||
    typeof path?.isAbsolute !== 'function' ||
    typeof path?.resolve !== 'function' ||
    typeof path?.relative !== 'function' ||
    typeof path?.sep !== 'string'
  ) {
    logger.warn('Desktop ZIP module APIs unavailable; using the vault adapter');
    return null;
  }
  if (
    path.isAbsolute(vaultPath) ||
    vaultPath.split(/[\\/]/).some((segment) => segment === '..')
  )
    throw new Error('ZIP path must remain inside the vault');
  const root = await fs.promises.realpath(adapter.getBasePath());
  const filename = await fs.promises.realpath(path.resolve(root, vaultPath));
  const relative = path.relative(root, filename);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error('ZIP path must remain inside the vault');
  const initial = await fs.promises.stat(filename);
  if (!initial.isFile()) throw new Error('ZIP source is not a regular file');
  return {
    size: initial.size,
    residentBytes: 0,
    read: async (offset, length) => {
      const handle = await fs.promises.open(filename, 'r');
      try {
        const current = await handle.stat();
        if (
          current.size !== initial.size ||
          current.mtimeMs !== initial.mtimeMs
        )
          throw new ZipSourceChangedError();
        const bytes = new Uint8Array(length);
        let total = 0;
        while (total < length) {
          const { bytesRead } = await handle.read(
            bytes,
            total,
            length - total,
            offset + total,
          );
          if (!bytesRead) throw new Error('Truncated ZIP data');
          total += bytesRead;
        }
        return bytes;
      } finally {
        await handle.close();
      }
    },
  };
}
