import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';

const MAX_THUMB_BYTES = 5 * 1024 * 1024; // 5 MiB hard cap per image
const MAX_REDIRECTS = 3;
const MAX_UPSTREAM_CONCURRENCY = 6;
const MAX_DISK_CACHE_BYTES = 300 * 1024 * 1024; // 300 MiB disk LRU
const FETCH_TIMEOUT_MS = 12_000;

interface DetectedImageType {
  readonly mimeType: string;
  readonly ext: string;
}

function detectImageMagic(buf: Uint8Array): DetectedImageType | null {
  if (buf.byteLength < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mimeType: 'image/gif', ext: 'gif' };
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
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

export function normalizeThumbRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Normalize Google Drive file share URLs to direct image thumbnail endpoints
  const driveFileMatch =
    /^https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/i.exec(trimmed) ??
    /^https:\/\/drive\.google\.com\/open\?id=([A-Za-z0-9_-]{10,})/i.exec(trimmed);
  if (driveFileMatch?.[1]) {
    return `https://lh3.googleusercontent.com/d/${encodeURIComponent(driveFileMatch[1])}=w640`;
  }

  const safe = parseSafeRemoteHttpUrl(trimmed);
  return safe ? safe.toString() : null;
}

export interface ThumbProxyResult {
  readonly ok: true;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
  readonly fromCache: boolean;
}

export interface ThumbProxyMiss {
  readonly ok: false;
  readonly status: number;
  readonly reason: string;
}

export class LibraryThumbProxy {
  private readonly cacheDir: string;
  private readonly inFlight = new Map<string, Promise<ThumbProxyResult | ThumbProxyMiss>>();
  private activeUpstream = 0;
  private readonly waiters: Array<() => void> = [];
  private lastEvictCheckMs = 0;

  constructor(
    dataDir: string,
    private readonly metrics: LibraryRequestMetricsTracker,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.cacheDir = path.join(dataDir, 'thumb-cache');
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeUpstream < MAX_UPSTREAM_CONCURRENCY) {
      this.activeUpstream += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.activeUpstream += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeUpstream = Math.max(0, this.activeUpstream - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async fetchByTrustedUrl(
    accountScope: string,
    rawUrl: string,
  ): Promise<ThumbProxyResult | ThumbProxyMiss> {
    const normalized = normalizeThumbRemoteUrl(rawUrl);
    if (!normalized) {
      return { ok: false, status: 400, reason: 'THUMB_URL_REJECTED' };
    }

    const cacheKey = createHash('sha256')
      .update(`${accountScope}:${normalized}`)
      .digest('hex')
      .slice(0, 32);

    const cached = await this.readDiskCache(cacheKey);
    if (cached) {
      this.metrics.record('thumb_cache', cacheKey.slice(0, 8), 0, true);
      return cached;
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) return pending;

    const promise = this.fetchUpstreamAndStore(cacheKey, normalized).finally(() => {
      this.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, promise);
    return promise;
  }

  /**
   * Local-cache-only lookup for Reading Phase 2 visual collections.
   * NEVER triggers an upstream network fetch or records an upstream request.
   */
  async readCachedOnly(accountScope: string, rawUrl: string): Promise<ThumbProxyResult | null> {
    const normalized = normalizeThumbRemoteUrl(rawUrl);
    if (!normalized) return null;
    const cacheKey = createHash('sha256')
      .update(`${accountScope}:${normalized}`)
      .digest('hex')
      .slice(0, 32);
    return await this.readDiskCache(cacheKey);
  }

  private async readDiskCache(cacheKey: string): Promise<ThumbProxyResult | null> {
    const exts: ReadonlyArray<readonly [string, string]> = [
      ['jpg', 'image/jpeg'],
      ['png', 'image/png'],
      ['webp', 'image/webp'],
      ['gif', 'image/gif'],
    ];
    for (const [ext, contentType] of exts) {
      const filePath = path.join(this.cacheDir, `${cacheKey}.${ext}`);
      try {
        const bytes = await readFile(filePath);
        if (bytes.byteLength >= 12 && bytes.byteLength <= MAX_THUMB_BYTES) {
          return {
            ok: true,
            bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            contentType,
            etag: `"${cacheKey}-${bytes.byteLength}"`,
            fromCache: true,
          };
        }
      } catch {
        // cache miss for this extension
      }
    }
    return null;
  }

  private async fetchUpstreamAndStore(
    cacheKey: string,
    initialUrl: string,
  ): Promise<ThumbProxyResult | ThumbProxyMiss> {
    await this.acquireSlot();
    const t0 = performance.now();
    try {
      let currentUrl = initialUrl;
      let resp: Response | null = null;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const validated = parseSafeRemoteHttpUrl(currentUrl);
        if (!validated) {
          this.metrics.record(
            'thumb_upstream',
            cacheKey.slice(0, 8),
            performance.now() - t0,
            false,
            'SSRF_BLOCKED',
          );
          return { ok: false, status: 403, reason: 'SSRF_BLOCKED' };
        }
        resp = await this.fetchImpl(validated.toString(), {
          redirect: 'manual',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: {
            accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5',
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
          },
        });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location')?.trim();
          await resp.body?.cancel().catch(() => {});
          if (!loc || hop === MAX_REDIRECTS) {
            this.metrics.record(
              'thumb_upstream',
              cacheKey.slice(0, 8),
              performance.now() - t0,
              false,
              'REDIRECT_LIMIT',
            );
            return { ok: false, status: 502, reason: 'REDIRECT_LIMIT' };
          }
          currentUrl = new URL(loc, validated).toString();
          continue;
        }
        break;
      }

      if (!resp || !resp.ok) {
        await resp?.body?.cancel().catch(() => {});
        const st = resp?.status ?? 502;
        this.metrics.record(
          'thumb_upstream',
          cacheKey.slice(0, 8),
          performance.now() - t0,
          false,
          `HTTP_${st}`,
        );
        return { ok: false, status: st === 404 ? 404 : 502, reason: `UPSTREAM_HTTP_${st}` };
      }

      const contentLen = Number(resp.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLen) && contentLen > MAX_THUMB_BYTES) {
        await resp.body?.cancel().catch(() => {});
        this.metrics.record(
          'thumb_upstream',
          cacheKey.slice(0, 8),
          performance.now() - t0,
          false,
          'TOO_LARGE',
        );
        return { ok: false, status: 413, reason: 'THUMB_TOO_LARGE' };
      }

      let bytes: Uint8Array;
      if (resp.body) {
        const reader = resp.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > MAX_THUMB_BYTES) {
              await reader.cancel().catch(() => {});
              this.metrics.record(
                'thumb_upstream',
                cacheKey.slice(0, 8),
                performance.now() - t0,
                false,
                'TOO_LARGE',
              );
              return { ok: false, status: 413, reason: 'THUMB_TOO_LARGE' };
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        bytes = merged;
      } else {
        const arr = await resp.arrayBuffer();
        if (arr.byteLength > MAX_THUMB_BYTES) {
          this.metrics.record(
            'thumb_upstream',
            cacheKey.slice(0, 8),
            performance.now() - t0,
            false,
            'TOO_LARGE',
          );
          return { ok: false, status: 413, reason: 'THUMB_TOO_LARGE' };
        }
        bytes = new Uint8Array(arr);
      }

      const magic = detectImageMagic(bytes);
      if (!magic) {
        this.metrics.record(
          'thumb_upstream',
          cacheKey.slice(0, 8),
          performance.now() - t0,
          false,
          'NOT_IMAGE',
        );
        return { ok: false, status: 415, reason: 'NOT_AN_IMAGE' };
      }

      await mkdir(this.cacheDir, { recursive: true });
      const filePath = path.join(this.cacheDir, `${cacheKey}.${magic.ext}`);
      await writeFile(filePath, bytes).catch(() => {});
      void this.maybeEvictDiskCache();

      this.metrics.record('thumb_upstream', cacheKey.slice(0, 8), performance.now() - t0, true);
      return {
        ok: true,
        bytes,
        contentType: magic.mimeType,
        etag: `"${cacheKey}-${bytes.byteLength}"`,
        fromCache: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.metrics.record(
        'thumb_upstream',
        cacheKey.slice(0, 8),
        performance.now() - t0,
        false,
        msg.slice(0, 60),
      );
      return { ok: false, status: 502, reason: 'THUMB_FETCH_FAILED' };
    } finally {
      this.releaseSlot();
    }
  }

  private async maybeEvictDiskCache(): Promise<void> {
    const now = Date.now();
    if (now - this.lastEvictCheckMs < 60_000) return;
    this.lastEvictCheckMs = now;
    try {
      const names = await readdir(this.cacheDir);
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      for (const name of names) {
        const full = path.join(this.cacheDir, name);
        const st = await stat(full).catch(() => null);
        if (!st || !st.isFile()) continue;
        totalBytes += st.size;
        entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      }
      if (totalBytes <= MAX_DISK_CACHE_BYTES) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const target = Math.floor(MAX_DISK_CACHE_BYTES * 0.8);
      for (const item of entries) {
        if (totalBytes <= target) break;
        await unlink(item.path).catch(() => {});
        totalBytes -= item.size;
      }
    } catch {
      // non-fatal background cleanup
    }
  }
}
