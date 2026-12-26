import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { buildCollectionAssetId } from './library-collections-schema.js';
import { asInt, asStr } from './library-store-schema.js';

const MAX_COLLECTION_ASSET_BYTES = 5 * 1024 * 1024; // 5 MiB hard cap

export interface ValidatedImageInfo {
  readonly mimeType: string;
  readonly ext: string;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(buf: Uint8Array, start: number, len: number): number {
  let crc = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i += 1) {
    const b = buf[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ b) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUint32BE(buf: Uint8Array, off: number): number {
  return (
    (((buf[off] ?? 0) << 24) |
      ((buf[off + 1] ?? 0) << 16) |
      ((buf[off + 2] ?? 0) << 8) |
      (buf[off + 3] ?? 0)) >>>
    0
  );
}

function readUint32LE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] ?? 0) |
      ((buf[off + 1] ?? 0) << 8) |
      ((buf[off + 2] ?? 0) << 16) |
      ((buf[off + 3] ?? 0) << 24)) >>>
    0
  );
}

function readUint16BE(buf: Uint8Array, off: number): number {
  return ((buf[off] ?? 0) << 8) | (buf[off + 1] ?? 0);
}

function readUint16LE(buf: Uint8Array, off: number): number {
  return (buf[off] ?? 0) | ((buf[off + 1] ?? 0) << 8);
}

function validatePngStructure(buf: Uint8Array): boolean {
  // Minimum PNG: 8B signature + 25B IHDR + 12B IDAT + 12B IEND = 57 bytes
  if (buf.byteLength < 57) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  let pos = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (pos + 12 <= buf.byteLength) {
    const chunkLen = readUint32BE(buf, pos);
    const type0 = buf[pos + 4] ?? 0;
    const type1 = buf[pos + 5] ?? 0;
    const type2 = buf[pos + 6] ?? 0;
    const type3 = buf[pos + 7] ?? 0;
    const typeStr = String.fromCharCode(type0, type1, type2, type3);
    const dataStart = pos + 8;
    const crcPos = dataStart + chunkLen;
    if (crcPos + 4 > buf.byteLength) return false;

    if (!sawIhdr) {
      if (typeStr !== 'IHDR' || chunkLen !== 13) return false;
      const width = readUint32BE(buf, dataStart);
      const height = readUint32BE(buf, dataStart + 4);
      if (width < 1 || height < 1 || width > 32768 || height > 32768) return false;
      const expectedCrc = readUint32BE(buf, crcPos);
      if (crc32Bytes(buf, pos + 4, 4 + chunkLen) !== expectedCrc) return false;
      sawIhdr = true;
    } else if (typeStr === 'IDAT') {
      sawIdat = true;
    } else if (typeStr === 'IEND') {
      if (chunkLen !== 0) return false;
      const expectedCrc = readUint32BE(buf, crcPos);
      if (crc32Bytes(buf, pos + 4, 4) !== expectedCrc) return false;
      sawIend = true;
      break;
    }
    pos = crcPos + 4;
  }
  return sawIhdr && sawIdat && sawIend;
}

function validateJpegStructure(buf: Uint8Array): boolean {
  if (buf.byteLength < 24) return false;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let pos = 2;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  while (pos + 1 < buf.byteLength) {
    if (buf[pos] !== 0xff) return false;
    while (pos < buf.byteLength && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.byteLength) return false;
    const marker = buf[pos] ?? 0;
    pos += 1;
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
      continue;
    }
    if (pos + 2 > buf.byteLength) return false;
    const segLen = readUint16BE(buf, pos);
    if (segLen < 2 || pos + segLen > buf.byteLength) return false;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen < 7) return false;
      const height = readUint16BE(buf, pos + 3);
      const width = readUint16BE(buf, pos + 5);
      if (width < 1 || height < 1) return false;
      sawSof = true;
    }
    if (marker === 0xda) {
      sawSos = true;
      // Scan entropy-coded data until EOI (FF D9)
      pos += segLen;
      while (pos + 1 < buf.byteLength) {
        if (buf[pos] === 0xff && buf[pos + 1] === 0xd9) {
          sawEoi = true;
          break;
        }
        pos += 1;
      }
      break;
    }
    pos += segLen;
  }
  return sawSof && sawSos && sawEoi;
}

function validateGifStructure(buf: Uint8Array): boolean {
  if (buf.byteLength < 14) return false;
  const hdr = String.fromCharCode(
    buf[0] ?? 0,
    buf[1] ?? 0,
    buf[2] ?? 0,
    buf[3] ?? 0,
    buf[4] ?? 0,
    buf[5] ?? 0,
  );
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return false;
  const width = readUint16LE(buf, 6);
  const height = readUint16LE(buf, 8);
  if (width < 1 || height < 1) return false;
  return buf[buf.byteLength - 1] === 0x3b;
}

function validateWebpStructure(buf: Uint8Array): boolean {
  if (buf.byteLength < 20) return false;
  const riff = String.fromCharCode(buf[0] ?? 0, buf[1] ?? 0, buf[2] ?? 0, buf[3] ?? 0);
  const webp = String.fromCharCode(buf[8] ?? 0, buf[9] ?? 0, buf[10] ?? 0, buf[11] ?? 0);
  if (riff !== 'RIFF' || webp !== 'WEBP') return false;
  const riffSize = readUint32LE(buf, 4);
  if (riffSize < 12 || riffSize + 8 > buf.byteLength) return false;
  const chunkTag = String.fromCharCode(buf[12] ?? 0, buf[13] ?? 0, buf[14] ?? 0, buf[15] ?? 0);
  if (chunkTag !== 'VP8 ' && chunkTag !== 'VP8L' && chunkTag !== 'VP8X') return false;
  const chunkSize = readUint32LE(buf, 16);
  if (chunkSize < 4 || 20 + chunkSize > riffSize + 8) return false;
  return true;
}

export function detectCollectionImageMagic(buf: Uint8Array): ValidatedImageInfo | null {
  if (buf.byteLength < 14 || buf.byteLength > MAX_COLLECTION_ASSET_BYTES) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return validatePngStructure(buf) ? { mimeType: 'image/png', ext: 'png' } : null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return validateJpegStructure(buf) ? { mimeType: 'image/jpeg', ext: 'jpg' } : null;
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return validateGifStructure(buf) ? { mimeType: 'image/gif', ext: 'gif' } : null;
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return validateWebpStructure(buf) ? { mimeType: 'image/webp', ext: 'webp' } : null;
  }
  return null;
}

export interface StoredCollectionAssetRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly sha256: string;
  readonly ext: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly relPath: string;
}

export interface CollectionAssetFileOps {
  readonly writeAtomic?: (destPath: string, bytes: Uint8Array) => Promise<void>;
}

/**
 * Stores user-authorized independent image copies under `<dataDir>/collection-assets/<accountScope>/`,
 * strictly separate from `<dataDir>/thumb-cache/` so thumbnail LRU eviction NEVER removes saved copies.
 *
 * CRITICAL INVARIANTS (R2-B & C08):
 * - NEVER performs remote network downloads or scans arbitrary host files.
 * - Validates actual image magic bytes and 5 MiB cap before atomic disk write.
 * - Deduplicates by (accountScope, sha256) and reference-counts deletions so removing one item
 *   never deletes a shared file still referenced by another collection item.
 */
export class CollectionAssetStore {
  private readonly assetsRoot: string;
  private readonly assetLocks = new Map<string, Promise<void>>();
  private readonly heldLockKeys = new AsyncLocalStorage<ReadonlySet<string>>();

  constructor(
    private readonly db: PluginSqliteDatabase,
    dataDir: string,
    private readonly fileOps?: CollectionAssetFileOps,
  ) {
    this.assetsRoot = path.join(dataDir, 'collection-assets');
  }

  /**
   * Re-entrant per-(accountScope, assetId) async mutex.
   * Serializes file write, reuse, DB commit, failure cleanup, and last-reference GC
   * across concurrent operations on the SAME image without global queuing across different images
   * and without holding a SQLite write transaction across file I/O.
   */
  async withAssetLock<T>(accountScope: string, assetId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${accountScope}::${assetId}`;
    const held = this.heldLockKeys.getStore();
    if (held?.has(key)) {
      return fn();
    }
    const prev = this.assetLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.assetLocks.set(key, tail);
    await prev.catch(() => {});
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    try {
      return await this.heldLockKeys.run(nextHeld, fn);
    } finally {
      release();
      if (this.assetLocks.get(key) === tail) {
        this.assetLocks.delete(key);
      }
    }
  }

  computeAssetIdForBytes(accountScope: string, bytes: Uint8Array): string {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return buildCollectionAssetId(accountScope, sha256);
  }

  private resolveSafeAbsPath(relPath: string): string | null {
    const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('..') || path.isAbsolute(cleaned)) return null;
    const abs = path.resolve(this.assetsRoot, cleaned);
    const rootResolved = path.resolve(this.assetsRoot);
    if (!abs.startsWith(rootResolved + path.sep) && abs !== rootResolved) return null;
    return abs;
  }

  async storeVerifiedBytes(
    accountScope: string,
    bytes: Uint8Array,
  ): Promise<
    | { readonly ok: true; readonly asset: StoredCollectionAssetRecord }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    if (bytes.byteLength > MAX_COLLECTION_ASSET_BYTES) {
      return {
        ok: false,
        code: 'ASSET_TOO_LARGE',
        error: '图片超过 5 MB 上限，无法保存本机副本（已保留来源引用）',
      };
    }
    const magic = detectCollectionImageMagic(bytes);
    if (!magic) {
      return {
        ok: false,
        code: 'ASSET_INVALID_IMAGE',
        error: '图片内容损坏或非受支持格式（仅支持 PNG/JPEG/WebP/GIF），已保留来源引用',
      };
    }
    const assetId = this.computeAssetIdForBytes(accountScope, bytes);
    return this.withAssetLock(accountScope, assetId, () =>
      this.storeVerifiedBytesLocked(accountScope, bytes),
    );
  }

  async storeVerifiedBytesLocked(
    accountScope: string,
    bytes: Uint8Array,
  ): Promise<
    | { readonly ok: true; readonly asset: StoredCollectionAssetRecord }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    if (bytes.byteLength > MAX_COLLECTION_ASSET_BYTES) {
      return {
        ok: false,
        code: 'ASSET_TOO_LARGE',
        error: '图片超过 5 MB 上限，无法保存本机副本（已保留来源引用）',
      };
    }
    const magic = detectCollectionImageMagic(bytes);
    if (!magic) {
      return {
        ok: false,
        code: 'ASSET_INVALID_IMAGE',
        error: '图片内容损坏或非受支持格式（仅支持 PNG/JPEG/WebP/GIF），已保留来源引用',
      };
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const assetId = buildCollectionAssetId(accountScope, sha256);
    const safeScope = accountScope.replace(/[^a-zA-Z0-9_-]/g, '_');
    const relPath = `${safeScope}/${sha256.slice(0, 32)}.${magic.ext}`;
    const absPath = this.resolveSafeAbsPath(relPath);
    if (!absPath) {
      return { ok: false, code: 'ASSET_PATH_INVALID', error: '本地副本路径校验失败' };
    }

    const existing = this.getAssetRecord(accountScope, assetId);
    if (existing && this.isAssetFilePresent(existing.relPath)) {
      return { ok: true, asset: existing };
    }

    try {
      await mkdir(path.dirname(absPath), { recursive: true });
      if (this.fileOps?.writeAtomic) {
        await this.fileOps.writeAtomic(absPath, bytes);
      } else {
        const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
        try {
          await writeFile(tmpPath, bytes);
          await rename(tmpPath, absPath);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
      }
    } catch (err) {
      return {
        ok: false,
        code: 'ASSET_WRITE_FAILED',
        error: `本机副本落盘失败（已保留来源引用）：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library_collection_assets (
           id, account_scope, sha256, ext, mime_type, byte_size, rel_path, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_scope, sha256) DO UPDATE SET
           ext = excluded.ext,
           mime_type = excluded.mime_type,
           byte_size = excluded.byte_size,
           rel_path = excluded.rel_path`,
      )
      .run(
        assetId,
        accountScope,
        sha256,
        magic.ext,
        magic.mimeType,
        bytes.byteLength,
        relPath,
        now,
      );

    return {
      ok: true,
      asset: {
        id: assetId,
        accountScope,
        sha256,
        ext: magic.ext,
        mimeType: magic.mimeType,
        byteSize: bytes.byteLength,
        relPath,
      },
    };
  }

  getAssetRecord(accountScope: string, assetId: string): StoredCollectionAssetRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM library_collection_assets WHERE id = ? AND account_scope = ?`)
      .get(assetId, accountScope);
    if (!row) return null;
    return {
      id: asStr(row.id),
      accountScope: asStr(row.account_scope),
      sha256: asStr(row.sha256),
      ext: asStr(row.ext),
      mimeType: asStr(row.mime_type),
      byteSize: asInt(row.byte_size, 0),
      relPath: asStr(row.rel_path),
    };
  }

  isAssetFilePresent(relPath: string): boolean {
    const abs = this.resolveSafeAbsPath(relPath);
    return abs ? existsSync(abs) : false;
  }

  async readAssetBytes(
    accountScope: string,
    assetId: string,
  ): Promise<{
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly etag: string;
  } | null> {
    const rec = this.getAssetRecord(accountScope, assetId);
    if (!rec) return null;
    const abs = this.resolveSafeAbsPath(rec.relPath);
    if (!abs) return null;
    try {
      const buf = await readFile(abs);
      if (buf.byteLength < 12 || buf.byteLength > MAX_COLLECTION_ASSET_BYTES) return null;
      return {
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        mimeType: rec.mimeType,
        etag: `"casset-${rec.sha256.slice(0, 16)}-${buf.byteLength}"`,
      };
    } catch {
      return null;
    }
  }

  /**
   * Deletes an asset DB row and file ONLY when zero collection items in this account still reference it.
   */
  async gcAssetIfUnused(accountScope: string, assetId: string | null): Promise<boolean> {
    if (!assetId) return false;
    return this.withAssetLock(accountScope, assetId, () =>
      this.gcAssetIfUnusedLocked(accountScope, assetId),
    );
  }

  async gcAssetIfUnusedLocked(accountScope: string, assetId: string | null): Promise<boolean> {
    if (!assetId) return false;
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM library_collection_items
         WHERE account_scope = ? AND asset_id = ?`,
      )
      .get(accountScope, assetId);
    if (asInt(countRow?.cnt, 0) > 0) return false;

    const rec = this.getAssetRecord(accountScope, assetId);
    if (!rec) return false;
    this.db
      .prepare(`DELETE FROM library_collection_assets WHERE id = ? AND account_scope = ?`)
      .run(assetId, accountScope);
    const abs = this.resolveSafeAbsPath(rec.relPath);
    if (abs) {
      await unlink(abs).catch(() => {});
    }
    return true;
  }

  getTotalAssetBytes(accountScope: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(byte_size), 0) AS total_bytes
         FROM library_collection_assets
         WHERE account_scope = ?`,
      )
      .get(accountScope);
    return asInt(row?.total_bytes, 0);
  }
}
