import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { ZipDirectory, type ZipReader } from './zip-directory';

// 目录快照的合同：字节布局、失效判断与只读访问。
// Contract for the persisted directory snapshot: layout, invalidation and reads.

function fixture(): { bytes: Uint8Array; reader: ZipReader } {
  const bytes = zipSync(
    {
      'icons/heart.svg': strToU8('<svg><path d="M1 1"/></svg>'),
      'icons/star.svg': strToU8('<svg><circle r="1"/></svg>'),
      'icons/plain.txt': strToU8('not an icon'),
      'nested/deep/moon.svg': strToU8('<svg><path d="M2 2"/></svg>'),
    },
    { level: 0 },
  );
  const reader: ZipReader = {
    size: bytes.length,
    read: (offset, length) =>
      Promise.resolve(bytes.subarray(offset, offset + length)),
  };
  return { bytes, reader };
}

describe('ZIP directory snapshot', () => {
  it('restores every entry without touching the archive', async () => {
    const { bytes, reader } = fixture();
    const scanned = await ZipDirectory.open(bytes, true);
    const snapshot = scanned.snapshotBytes(bytes.length, 1234);
    expect(snapshot).not.toBeNull();
    let reads = 0;
    const spy: ZipReader = {
      size: reader.size,
      read: (offset, length) => {
        reads++;
        return reader.read(offset, length);
      },
    };
    const restored = ZipDirectory.fromSnapshot(
      snapshot!,
      spy,
      bytes.length,
      1234,
    );
    expect(restored).not.toBeNull();
    expect(restored!.entryCount).toBe(scanned.entryCount);
    expect(reads).toBe(0);
    expect(await restored!.read('icons/heart.svg')).toContain('<svg>');
    expect(await restored!.read('nested/deep/moon.svg')).toContain('<svg>');
    expect(await restored!.read('icons/plain.txt')).toBe('not an icon');
    expect(await restored!.read('icons/missing.svg')).toBeNull();
  });

  it('rejects a snapshot of a different archive version', async () => {
    const { bytes, reader } = fixture();
    const scanned = await ZipDirectory.open(bytes, true);
    const snapshot = scanned.snapshotBytes(bytes.length, 1234)!;
    expect(
      ZipDirectory.fromSnapshot(snapshot, reader, bytes.length, 999),
    ).toBeNull();
    expect(
      ZipDirectory.fromSnapshot(snapshot, reader, bytes.length + 1, 1234),
    ).toBeNull();
  });

  it('rejects truncated, foreign and inconsistent snapshots', async () => {
    const { bytes, reader } = fixture();
    const snapshot = (await ZipDirectory.open(bytes, true)).snapshotBytes(
      bytes.length,
      1,
    )!;
    expect(
      ZipDirectory.fromSnapshot(
        snapshot.subarray(0, 40),
        reader,
        bytes.length,
        1,
      ),
    ).toBeNull();
    const foreign = snapshot.slice();
    foreign[0] ^= 0xff;
    expect(
      ZipDirectory.fromSnapshot(foreign, reader, bytes.length, 1),
    ).toBeNull();
    // 追加字节同样视为损坏：长度必须与头部完全一致。
    // Trailing bytes are corruption too: the length must match the header exactly.
    const padded = new Uint8Array(snapshot.length + 4);
    padded.set(snapshot);
    expect(
      ZipDirectory.fromSnapshot(padded, reader, bytes.length, 1),
    ).toBeNull();
    // 页表容量被篡改为非 2 的幂时拒绝。 / Reject a bucket count that is not a power of two.
    const badBuckets = snapshot.slice();
    new DataView(badBuckets.buffer).setUint32(12, 3, true);
    expect(
      ZipDirectory.fromSnapshot(badBuckets, reader, bytes.length, 1),
    ).toBeNull();
  });

  it('keeps offsets and checksums identical to the scanned directory', async () => {
    const { bytes, reader } = fixture();
    const scanned = await ZipDirectory.open(bytes, true);
    const located: unknown[] = [];
    await scanned.read('icons/star.svg', undefined, (location) =>
      located.push(location),
    );
    const restored = ZipDirectory.fromSnapshot(
      scanned.snapshotBytes(bytes.length, 7)!,
      reader,
      bytes.length,
      7,
    )!;
    const fromSnapshot: unknown[] = [];
    await restored.read('icons/star.svg', undefined, (location) =>
      fromSnapshot.push(location),
    );
    expect(fromSnapshot).toEqual(located);
  });
});
