import { createHash } from 'node:crypto';
import {
  DEFAULT_PLUGIN_SETTINGS,
  PluginSettingsPatchSchema,
  ProviderIdSchema,
  type CacheKind,
  type CacheStats,
  type HistoryEntry,
  type PluginHostSdk,
  type PluginSettings,
  type PluginSqliteDatabase,
  type ProviderId,
} from './types.js';

export interface CacheLookupParams {
  readonly kind: CacheKind;
  readonly contentHash: string;
  readonly targetLang: string;
  readonly provider: ProviderId;
}

export interface CachePutParams extends CacheLookupParams {
  readonly sourceLang: string;
  readonly sourcePreview: string;
  readonly ocrText: string;
  readonly translatedText: string;
  readonly detectedLang: string;
}

export interface CacheRecord {
  readonly cacheKey: string;
  readonly kind: CacheKind;
  readonly contentHash: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly provider: ProviderId;
  readonly sourcePreview: string;
  readonly ocrText: string;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeCacheKey(params: CacheLookupParams): string {
  return sha256Hex(`${params.kind}:${params.contentHash}:${params.targetLang}:${params.provider}`);
}

function toHistoryEntry(row: Record<string, unknown>): HistoryEntry {
  const kind = row.kind === 'translate' ? 'translate' : 'ocr';
  const parsedProvider = ProviderIdSchema.safeParse(row.provider);
  const provider: ProviderId = parsedProvider.success ? parsedProvider.data : 'google-translate';
  return {
    cacheKey: String(row.cache_key ?? ''),
    kind,
    contentHash: String(row.content_hash ?? ''),
    sourceLang: String(row.source_lang ?? 'auto'),
    targetLang: String(row.target_lang ?? 'zh-CN'),
    provider,
    sourcePreview: String(row.source_preview ?? ''),
    ocrText: String(row.ocr_text ?? ''),
    translatedText: String(row.translated_text ?? ''),
    detectedLang: String(row.detected_lang ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function truncatePreview(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

export class OcrCacheStore {
  private readonly db: PluginSqliteDatabase;

  constructor(host: Pick<PluginHostSdk, 'storage'>) {
    this.db = host.storage.openSqlite('plugin.sqlite');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ocr_translate_cache (
        cache_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('ocr', 'translate')),
        content_hash TEXT NOT NULL,
        source_lang TEXT NOT NULL,
        target_lang TEXT NOT NULL,
        provider TEXT NOT NULL,
        source_preview TEXT NOT NULL DEFAULT '',
        ocr_text TEXT NOT NULL DEFAULT '',
        translated_text TEXT NOT NULL DEFAULT '',
        detected_lang TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ocr_cache_created
        ON ocr_translate_cache (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ocr_cache_kind_created
        ON ocr_translate_cache (kind, created_at DESC);
      CREATE TABLE IF NOT EXISTS plugin_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  get(params: CacheLookupParams): CacheRecord | null {
    const key = computeCacheKey(params);
    const row = this.db
      .prepare(
        `SELECT cache_key, kind, content_hash, source_lang, target_lang, provider,
                source_preview, ocr_text, translated_text, detected_lang, created_at, updated_at
           FROM ocr_translate_cache
          WHERE cache_key = ?`,
      )
      .get(key);
    if (!row) return null;
    return toHistoryEntry(row);
  }

  put(params: CachePutParams): CacheRecord {
    const cacheKey = computeCacheKey(params);
    const now = Date.now();
    const existing = this.get(params);
    const createdAt = existing?.createdAt ?? now;
    const preview = truncatePreview(params.sourcePreview);
    this.db
      .prepare(
        `INSERT INTO ocr_translate_cache (
          cache_key, kind, content_hash, source_lang, target_lang, provider,
          source_preview, ocr_text, translated_text, detected_lang, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          source_lang = excluded.source_lang,
          source_preview = excluded.source_preview,
          ocr_text = excluded.ocr_text,
          translated_text = excluded.translated_text,
          detected_lang = excluded.detected_lang,
          updated_at = excluded.updated_at`,
      )
      .run(
        cacheKey,
        params.kind,
        params.contentHash,
        params.sourceLang,
        params.targetLang,
        params.provider,
        preview,
        params.ocrText,
        params.translatedText,
        params.detectedLang,
        createdAt,
        now,
      );
    return {
      cacheKey,
      kind: params.kind,
      contentHash: params.contentHash,
      sourceLang: params.sourceLang,
      targetLang: params.targetLang,
      provider: params.provider,
      sourcePreview: preview,
      ocrText: params.ocrText,
      translatedText: params.translatedText,
      detectedLang: params.detectedLang,
      createdAt,
      updatedAt: now,
    };
  }

  listHistory(options?: { kind?: CacheKind; limit?: number; offset?: number }): HistoryEntry[] {
    const limit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
    const rows = options?.kind
      ? this.db
          .prepare(
            `SELECT cache_key, kind, content_hash, source_lang, target_lang, provider,
                    source_preview, ocr_text, translated_text, detected_lang, created_at, updated_at
               FROM ocr_translate_cache
              WHERE kind = ?
              ORDER BY updated_at DESC
              LIMIT ? OFFSET ?`,
          )
          .all(options.kind, limit, offset)
      : this.db
          .prepare(
            `SELECT cache_key, kind, content_hash, source_lang, target_lang, provider,
                    source_preview, ocr_text, translated_text, detected_lang, created_at, updated_at
               FROM ocr_translate_cache
              ORDER BY updated_at DESC
              LIMIT ? OFFSET ?`,
          )
          .all(limit, offset);
    return rows.map(toHistoryEntry);
  }

  clearCache(kind?: CacheKind): number {
    if (kind) {
      const res = this.db.prepare('DELETE FROM ocr_translate_cache WHERE kind = ?').run(kind);
      return Number(res.changes);
    }
    const res = this.db.prepare('DELETE FROM ocr_translate_cache').run();
    return Number(res.changes);
  }

  stats(): CacheStats {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total_entries,
          COALESCE(SUM(CASE WHEN kind = 'ocr' THEN 1 ELSE 0 END), 0) AS ocr_entries,
          COALESCE(SUM(CASE WHEN kind = 'translate' THEN 1 ELSE 0 END), 0) AS translate_entries,
          MAX(updated_at) AS last_updated_at
         FROM ocr_translate_cache`,
      )
      .get();
    return {
      totalEntries: Number(row?.total_entries ?? 0),
      ocrEntries: Number(row?.ocr_entries ?? 0),
      translateEntries: Number(row?.translate_entries ?? 0),
      lastUpdatedAt:
        row?.last_updated_at !== null && row?.last_updated_at !== undefined
          ? Number(row.last_updated_at)
          : null,
    };
  }

  getSettings(): PluginSettings {
    const row = this.db
      .prepare('SELECT value FROM plugin_settings WHERE key = ?')
      .get('default_settings');
    if (!row || typeof row.value !== 'string') {
      return { ...DEFAULT_PLUGIN_SETTINGS };
    }
    try {
      const parsed = PluginSettingsPatchSchema.safeParse(JSON.parse(row.value) as unknown);
      if (!parsed.success) return { ...DEFAULT_PLUGIN_SETTINGS };
      return {
        provider: parsed.data.provider ?? DEFAULT_PLUGIN_SETTINGS.provider,
        sourceLang: parsed.data.sourceLang ?? DEFAULT_PLUGIN_SETTINGS.sourceLang,
        targetLang: parsed.data.targetLang ?? DEFAULT_PLUGIN_SETTINGS.targetLang,
        profileId:
          parsed.data.profileId !== undefined
            ? parsed.data.profileId
            : DEFAULT_PLUGIN_SETTINGS.profileId,
      };
    } catch {
      return { ...DEFAULT_PLUGIN_SETTINGS };
    }
  }

  saveSettings(patch: unknown): PluginSettings {
    const parsed = PluginSettingsPatchSchema.parse(patch);
    const current = this.getSettings();
    const next: PluginSettings = {
      provider: parsed.provider ?? current.provider,
      sourceLang: parsed.sourceLang ?? current.sourceLang,
      targetLang: parsed.targetLang ?? current.targetLang,
      profileId:
        parsed.profileId !== undefined
          ? parsed.profileId && parsed.profileId.trim()
            ? parsed.profileId.trim()
            : null
          : current.profileId,
    };
    this.db
      .prepare(
        `INSERT INTO plugin_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('default_settings', JSON.stringify(next));
    return next;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Ignore already-closed SQLite handle on teardown
    }
  }
}
