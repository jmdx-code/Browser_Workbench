import { createHash } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { asInt, asNullableInt, asNullableStr, asStr } from './library-store-schema.js';

export type EnrichmentCacheFieldKey =
  'zh' | 'ocr' | 'ocr_zh' | 'audio_transcript' | 'audio_zh' | 'media_neg_cache';

export type EnrichmentCachePositiveStatus = 'ok' | 'no_text';
export type EnrichmentCacheNegativeStatus = 'no_audio_track' | 'dead_link';
export type EnrichmentCacheStatus = EnrichmentCachePositiveStatus | EnrichmentCacheNegativeStatus;

export const NEGATIVE_CACHE_TTL_MS = 86_400_000;

export const LIBRARY_ENRICHMENT_CACHE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_enrichment_cache (
  cache_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  post_key TEXT NOT NULL,
  field_key TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  value_text TEXT,
  error_code TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_lec_platform_post
  ON library_enrichment_cache(platform, post_key, field_key);

CREATE INDEX IF NOT EXISTS idx_lec_expires
  ON library_enrichment_cache(expires_at_ms);
`;

export interface EnrichmentCacheEntry {
  readonly cacheKey: string;
  readonly platform: string;
  readonly postKey: string;
  readonly fieldKey: EnrichmentCacheFieldKey;
  readonly sourceHash: string;
  readonly status: EnrichmentCacheStatus;
  readonly valueText: string | null;
  readonly errorCode: string | null;
  readonly hitCount: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number | null;
}

export function computeSourceHash(sourceText: string): string {
  return createHash('sha256').update(sourceText, 'utf8').digest('hex');
}

export function computeEnrichmentCacheKey(
  platform: string,
  postKey: string,
  fieldKey: EnrichmentCacheFieldKey,
  sourceHash: string,
): string {
  return createHash('sha256')
    .update(`${platform}\0${postKey}\0${fieldKey}\0${sourceHash}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

const NON_CACHEABLE_ERROR_PATTERNS: readonly RegExp[] = [
  /VERIFICATION_REQUIRED/i,
  /LOGIN_REQUIRED/i,
  /FB_RATE_LIMITED/i,
  /CRAWL_THROTTLED/i,
  /AUTH_EXPIRED/i,
  /CHECKPOINT/i,
  /CAPTCHA/i,
  /timed[\s_-]*out|timeout/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /NETWORK_ERROR/i,
  /abort(?:ed|error)/i,
  /(?:^|[^0-9])429(?:[^0-9]|$)/,
  /(?:HTTP|ERR|STATUS)?[_\s:-]*5\d{2}(?:[^0-9]|$)/i,
  /RATE[_\s-]*LIMIT/i,
];

export function isNonNegativeCacheableError(errorText: string): boolean {
  const normalized = errorText.trim();
  if (!normalized) return false;
  return NON_CACHEABLE_ERROR_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyNegativeCacheableError(
  errorText: string,
): EnrichmentCacheNegativeStatus | null {
  const normalized = errorText.trim();
  if (!normalized) return null;
  if (isNonNegativeCacheableError(normalized)) {
    return null;
  }
  if (
    /NO_AUDIO_TRACK|NO_AUDIO_STREAM|VIDEO_HAS_NO_AUDIO|MUTE_VIDEO|\bNO_AUDIO\b|无音轨|没有音轨|静音视频/i.test(
      normalized,
    )
  ) {
    return 'no_audio_track';
  }
  if (
    /DEAD_LINK|MEDIA_EXPIRED|MEDIA_UNAVAILABLE|URL_EXPIRED|LINK_EXPIRED|HTTP[_\s:-]*404|HTTP[_\s:-]*410|STATUS[_\s:=]*404|STATUS[_\s:=]*410|媒体失效|链接失效/i.test(
      normalized,
    )
  ) {
    return 'dead_link';
  }
  return null;
}

function asFieldKey(value: unknown): EnrichmentCacheFieldKey {
  switch (value) {
    case 'zh':
    case 'ocr':
    case 'ocr_zh':
    case 'audio_transcript':
    case 'audio_zh':
    case 'media_neg_cache':
      return value;
    default:
      return 'zh';
  }
}

function asCacheStatus(value: unknown): EnrichmentCacheStatus {
  switch (value) {
    case 'ok':
    case 'no_text':
    case 'no_audio_track':
    case 'dead_link':
      return value;
    default:
      return 'ok';
  }
}

export class PostLibraryEnrichmentCacheStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.initSchema();
  }

  initSchema(): void {
    this.db.exec(LIBRARY_ENRICHMENT_CACHE_SCHEMA_SQL);
  }

  get(params: {
    readonly platform: string;
    readonly postKey: string;
    readonly fieldKey: EnrichmentCacheFieldKey;
    readonly sourceHash: string;
    readonly nowMs?: number;
  }): EnrichmentCacheEntry | null {
    const cacheKey = computeEnrichmentCacheKey(
      params.platform,
      params.postKey,
      params.fieldKey,
      params.sourceHash,
    );
    const row = this.db
      .prepare(`SELECT * FROM library_enrichment_cache WHERE cache_key = ?`)
      .get(cacheKey);
    if (!row) return null;
    const now = params.nowMs ?? Date.now();
    const expiresAtMs = asNullableInt(row['expires_at_ms']);
    if (expiresAtMs !== null && expiresAtMs <= now) {
      this.db.prepare(`DELETE FROM library_enrichment_cache WHERE cache_key = ?`).run(cacheKey);
      return null;
    }
    const nextHits = asInt(row['hit_count']) + 1;
    this.db
      .prepare(
        `UPDATE library_enrichment_cache
         SET hit_count = ?, updated_at_ms = ?
         WHERE cache_key = ?`,
      )
      .run(nextHits, now, cacheKey);
    return {
      cacheKey,
      platform: asStr(row['platform']),
      postKey: asStr(row['post_key']),
      fieldKey: asFieldKey(row['field_key']),
      sourceHash: asStr(row['source_hash']),
      status: asCacheStatus(row['status']),
      valueText: asNullableStr(row['value_text']),
      errorCode: asNullableStr(row['error_code']),
      hitCount: nextHits,
      createdAtMs: asInt(row['created_at_ms']),
      updatedAtMs: now,
      expiresAtMs,
    };
  }

  setPositive(params: {
    readonly platform: string;
    readonly postKey: string;
    readonly fieldKey: EnrichmentCacheFieldKey;
    readonly sourceHash: string;
    readonly status: EnrichmentCachePositiveStatus;
    readonly valueText: string | null;
    readonly nowMs?: number;
  }): EnrichmentCacheEntry {
    const now = params.nowMs ?? Date.now();
    const cacheKey = computeEnrichmentCacheKey(
      params.platform,
      params.postKey,
      params.fieldKey,
      params.sourceHash,
    );
    this.db
      .prepare(
        `INSERT INTO library_enrichment_cache (
          cache_key, platform, post_key, field_key, source_hash, status,
          value_text, error_code, hit_count, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, NULL)
        ON CONFLICT(cache_key) DO UPDATE SET
          status = excluded.status,
          value_text = excluded.value_text,
          error_code = NULL,
          updated_at_ms = excluded.updated_at_ms,
          expires_at_ms = NULL`,
      )
      .run(
        cacheKey,
        params.platform,
        params.postKey,
        params.fieldKey,
        params.sourceHash,
        params.status,
        params.valueText,
        now,
        now,
      );
    return {
      cacheKey,
      platform: params.platform,
      postKey: params.postKey,
      fieldKey: params.fieldKey,
      sourceHash: params.sourceHash,
      status: params.status,
      valueText: params.valueText,
      errorCode: null,
      hitCount: 0,
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: null,
    };
  }

  setNegative(params: {
    readonly platform: string;
    readonly postKey: string;
    readonly fieldKey: EnrichmentCacheFieldKey;
    readonly sourceHash: string;
    readonly status: EnrichmentCacheNegativeStatus;
    readonly errorCode?: string | null;
    readonly ttlMs?: number;
    readonly nowMs?: number;
  }): EnrichmentCacheEntry | null {
    if (params.errorCode && isNonNegativeCacheableError(params.errorCode)) {
      return null;
    }
    const now = params.nowMs ?? Date.now();
    const ttlMs =
      typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0
        ? Math.trunc(params.ttlMs)
        : NEGATIVE_CACHE_TTL_MS;
    const expiresAtMs = now + ttlMs;
    const cacheKey = computeEnrichmentCacheKey(
      params.platform,
      params.postKey,
      params.fieldKey,
      params.sourceHash,
    );
    this.db
      .prepare(
        `INSERT INTO library_enrichment_cache (
          cache_key, platform, post_key, field_key, source_hash, status,
          value_text, error_code, hit_count, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          status = excluded.status,
          value_text = NULL,
          error_code = excluded.error_code,
          updated_at_ms = excluded.updated_at_ms,
          expires_at_ms = excluded.expires_at_ms`,
      )
      .run(
        cacheKey,
        params.platform,
        params.postKey,
        params.fieldKey,
        params.sourceHash,
        params.status,
        params.errorCode ?? null,
        now,
        now,
        expiresAtMs,
      );
    return {
      cacheKey,
      platform: params.platform,
      postKey: params.postKey,
      fieldKey: params.fieldKey,
      sourceHash: params.sourceHash,
      status: params.status,
      valueText: null,
      errorCode: params.errorCode ?? null,
      hitCount: 0,
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs,
    };
  }

  clearExpired(nowMs?: number): number {
    const now = nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `DELETE FROM library_enrichment_cache WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
      )
      .run(now);
    return Number(res.changes ?? 0);
  }

  deleteByKey(cacheKey: string): void {
    this.db.prepare(`DELETE FROM library_enrichment_cache WHERE cache_key = ?`).run(cacheKey);
  }
}
