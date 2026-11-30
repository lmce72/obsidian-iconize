import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DataAdapter } from 'obsidian';
import { Platform } from 'obsidian';
import { strToU8, zipSync } from 'fflate';
import { createMobileZipReader } from './zip-range-reader';
import { ZipDirectory } from './zip-directory';
import { ZipSource } from './icon-sources';

vi.mock('obsidian', () => ({
  Platform: { isMobile: true, isDesktop: false },
  FileSystemAdapter: class {},
}));

afterEach(() => {
  vi.unstubAllGlobals();
  Platform.isMobile = true;
});

function fixture() {
  const bytes = zipSync(
    {
      'icons/heart.svg': strToU8('<svg><path d="M1 1"/></svg>'),
      padding: new Uint8Array(128 * 1024),
      'icons/star.svg': strToU8('<svg><circle r="1"/></svg>'),
    },
    { level: 0 },
  );
  const stat = { type: 'file', size: bytes.length, mtime: 1, ctime: 1 };
  const files = new Map<string, string>();
  const binaryFiles = new Map<string, ArrayBuffer>();
  const adapter = {
    stat: vi.fn(async (path: string) => {
      if (path.endsWith('.locators.json'))
        return files.has(path)
          ? { ...stat, size: files.get(path)!.length }
          : null;
      if (path.endsWith('.dirent.bin'))
        return binaryFiles.has(path)
          ? { ...stat, size: binaryFiles.get(path)!.byteLength }
          : null;
      return { ...stat };
    }),
    read: vi.fn(async (path: string) => files.get(path)),
    write: vi.fn(async (path: string, text: string) => {
      files.set(path, text);
    }),
    readBinary: vi.fn(async (path: string) => binaryFiles.get(path)),
    writeBinary: vi.fn(async (path: string, data: ArrayBuffer) => {
      binaryFiles.set(path, data);
    }),
    getResourcePath: () => 'http://localhost/_capacitor_file_/vault/icons.zip',
  } as unknown as DataAdapter;
  const fetchRange = vi.fn(async (_url: string, options: RequestInit) => {
    const range = (options.headers as Record<string, string>).Range;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(match[1]),
      end = Number(match[2]);
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  vi.stubGlobal('fetch', fetchRange);
  return { bytes, stat, adapter, fetchRange, files, binaryFiles };
}

describe('mobile ZIP range reader', () => {
  it('bounds the body when Android sends through EOF despite valid Range headers', async () => {
    const f = fixture();
    const cancelled = vi.fn();
    const bufferAll = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        const [start, end] = (
          options.headers as Record<string, string>
        ).Range.slice(6)
          .split('-')
          .map(Number);
        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(f.bytes.slice(start));
            },
            cancel: cancelled,
          }),
          {
            status: 206,
            headers: {
              'content-range': `bytes ${start}-${end}/${f.bytes.length}`,
            },
          },
        );
        response.arrayBuffer = bufferAll;
        return response;
      }),
    );
    const reader = await createMobileZipReader(f.adapter, 'icons.zip');
    expect(await reader!.read(30, 5)).toEqual(f.bytes.slice(30, 35));
    expect(bufferAll).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledTimes(2);
  });

  it('reopens a used icon via its sidecar offset without scanning the ZIP directory', async () => {
    const f = fixture();
    const first = new ZipSource(f.adapter, 'icons.zip');
    expect(await first.readEntry('icons/heart.svg')).toContain('<svg>');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    first.dispose();
    expect(f.files.has('icons.zip.locators.json')).toBe(true);
    f.fetchRange.mockClear();
    const second = new ZipSource(f.adapter, 'icons.zip');
    try {
      expect(await second.readEntry('icons/heart.svg')).toContain('<svg>');
      // 探测 + 文件头 + 文件名 + 单个压缩内容，不含中央目录。
      // Probe, local header, filename, one payload; no central directory.
      expect(f.fetchRange).toHaveBeenCalledTimes(4);
      for (const [, options] of f.fetchRange.mock.calls) {
        const [start, end] = (
          options.headers as Record<string, string>
        ).Range.slice(6)
          .split('-')
          .map(Number);
        expect(end - start + 1).toBeLessThan(100);
      }
    } finally {
      second.dispose();
    }
  });

  it('reopens an unseen icon from the persisted directory snapshot', async () => {
    const f = fixture();
    const first = new ZipSource(f.adapter, 'icons.zip');
    expect(await first.readEntry('icons/heart.svg')).toContain('<svg>');
    await (first as unknown as { snapshotWrite: Promise<void> }).snapshotWrite;
    first.dispose();
    expect(f.binaryFiles.has('icons.zip.dirent.bin')).toBe(true);
    f.fetchRange.mockClear();
    // 换一个从未读过、也没有旁路偏移的条目，只能靠快照还原目录。
    // Read an entry that was never cached, so only the snapshot can supply its offset.
    const second = new ZipSource(f.adapter, 'icons.zip');
    try {
      expect(await second.readEntry('icons/star.svg')).toContain('<svg>');
      // 快照还原不读归档：只剩 1 字节能力探测、文件头与压缩内容。
      // Restoring from the snapshot reads no archive bytes beyond the probe and the entry.
      expect(f.fetchRange.mock.calls.length).toBeLessThanOrEqual(5);
      for (const [, options] of f.fetchRange.mock.calls) {
        const [start, end] = (
          options.headers as Record<string, string>
        ).Range.slice(6)
          .split('-')
          .map(Number);
        // 只允许开头那一次 1 字节探测，不允许从 0 开始的目录扫描窗口。
        // Only the one-byte probe may start at zero; no directory window may.
        if (start === 0) expect(end).toBe(0);
      }
    } finally {
      second.dispose();
    }
  });

  it('reads a real SVG without transferring or retaining the entire archive', async () => {
    const f = fixture();
    const reader = await createMobileZipReader(f.adapter, 'icons.zip');
    expect(reader?.residentBytes).toBe(0);
    const directory = await ZipDirectory.openReader(reader!);
    expect(await directory.read('icons/heart.svg')).toContain('<svg>');
    const transferred = f.fetchRange.mock.calls.reduce((sum, [, options]) => {
      const [start, end] = (
        options.headers as Record<string, string>
      ).Range.slice(6)
        .split('-')
        .map(Number);
      return sum + end - start + 1;
    }, 0);
    expect(transferred).toBeLessThan(f.bytes.length);
  });

  it('cancels ignored Range responses without consuming their full body', async () => {
    const f = fixture();
    const cancel = vi.fn(async () => {});
    const arrayBuffer = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 200,
        headers: new Headers(),
        body: { cancel },
        arrayBuffer,
      })),
    );
    expect(await createMobileZipReader(f.adapter, 'icons.zip')).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects mismatched ranges and truncated payloads', async () => {
    const f = fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array(1), {
            status: 206,
            headers: { 'content-range': 'bytes 0-0/99' },
          }),
      ),
    );
    await expect(createMobileZipReader(f.adapter, 'icons.zip')).rejects.toThrow(
      'range response',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array(0), {
            status: 206,
            headers: { 'content-range': `bytes 0-0/${f.bytes.length}` },
          }),
      ),
    );
    await expect(createMobileZipReader(f.adapter, 'icons.zip')).rejects.toThrow(
      'Truncated',
    );
  });

  it('detects source replacement before reading another range', async () => {
    const f = fixture();
    const reader = await createMobileZipReader(f.adapter, 'icons.zip');
    f.stat.mtime++;
    await expect(reader!.read(0, 1)).rejects.toThrow('changed');
  });

  it('does not fetch remote resources, traversal paths, or desktop resources', async () => {
    const f = fixture();
    await expect(
      createMobileZipReader(f.adapter, '../icons.zip'),
    ).rejects.toThrow('inside');
    vi.spyOn(f.adapter, 'getResourcePath').mockReturnValue(
      'https://example.com/icons.zip',
    );
    expect(await createMobileZipReader(f.adapter, 'icons.zip')).toBeNull();
    Platform.isMobile = false;
    expect(await createMobileZipReader(f.adapter, 'icons.zip')).toBeNull();
    expect(f.fetchRange).not.toHaveBeenCalled();
  });
});
