import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  READER_SCHEMA_VERSION,
  normalizeSavedFilterQuery,
  type LibraryFollowCoverage,
  type LibraryMatchFieldKey,
  type LibraryReadingLightboxAnchor,
  type LibraryReadingSessionRecord,
  type LibrarySavedFilterQuery,
  type LibrarySavedFilterRecord,
} from '../shared/library-reading-shared.js';
import { asInt, asStr } from './library-store-schema.js';

export const LIBRARY_READER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_followed_pages (
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  canonical_page_key TEXT NOT NULL DEFAULT '',
  page_name_snapshot TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, directory_id, page_id)
);
CREATE INDEX IF NOT EXISTS idx_library_followed_pages_dir
  ON library_followed_pages(account_scope, directory_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_saved_filters (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  query_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_library_saved_filters_name
  ON library_saved_filters(account_scope, directory_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_library_saved_filters_dir
  ON library_saved_filters(account_scope, directory_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_reading_sessions (
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  session_json TEXT NOT NULL,
  client_updated_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, directory_id)
);
`;

export type ReaderStoreErrorCode =
  | 'PRESET_NAME_REQUIRED'
  | 'PRESET_NAME_EXISTS'
  | 'PRESET_NOT_FOUND'
  | 'BATCH_VIEW_NOT_SAVEABLE'
  | 'PAGE_NOT_FOUND';

export class ReaderStoreError extends Error {
  readonly code: ReaderStoreErrorCode;
  readonly httpStatus: number;

  constructor(code: ReaderStoreErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = 'ReaderStoreError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function normalizePresetNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseLightboxAnchor(raw: unknown): LibraryReadingLightboxAnchor | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const postRowId = typeof r.postRowId === 'string' ? r.postRowId.trim() : '';
  if (!postRowId) return null;
  const validFields: readonly LibraryMatchFieldKey[] = [
    'content_zh',
    'content_orig',
    'audio_zh',
    'ocr_zh',
    'page_name',
    'post_id',
    'sheet_row',
  ];
  const fieldKey =
    typeof r.fieldKey === 'string' && (validFields as readonly string[]).includes(r.fieldKey)
      ? (r.fieldKey as LibraryMatchFieldKey)
      : null;
  const matchIndex =
    typeof r.matchIndex === 'number' && Number.isFinite(r.matchIndex) && r.matchIndex >= 0
      ? Math.trunc(r.matchIndex)
      : 0;
  return { postRowId, fieldKey, matchIndex };
}

export class PostLibraryReaderStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(LIBRARY_READER_SCHEMA_SQL);
    this.db
      .prepare(
        `INSERT INTO library_meta (key, val) VALUES ('reader_schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      )
      .run(String(READER_SCHEMA_VERSION));
  }

  getReaderSchemaVersion(): number {
    const row = this.db
      .prepare(`SELECT val FROM library_meta WHERE key = 'reader_schema_version'`)
      .get();
    const parsed = Number.parseInt(asStr(row?.val, '1'), 10);
    return Number.isFinite(parsed) ? parsed : READER_SCHEMA_VERSION;
  }

  listFollowedPageIds(accountScope: string, directoryId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT page_id
         FROM library_followed_pages
         WHERE account_scope = ? AND directory_id = ?
         ORDER BY created_at_ms DESC`,
      )
      .all(accountScope, directoryId);
    return rows.map((r) => asStr(r.page_id)).filter(Boolean);
  }

  getFollowCoverage(accountScope: string, directoryId: string): LibraryFollowCoverage {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS followed_total,
           SUM(CASE WHEN pg.sub_indexed_state = 'indexed' THEN 1 ELSE 0 END) AS followed_indexed,
           SUM(CASE WHEN pg.id IS NOT NULL AND pg.sub_indexed_state != 'indexed' AND length(trim(pg.sub_sheet_spreadsheet_id)) > 0 THEN 1 ELSE 0 END) AS followed_unindexed,
           SUM(CASE WHEN pg.id IS NULL OR length(trim(pg.sub_sheet_spreadsheet_id)) = 0 THEN 1 ELSE 0 END) AS followed_unlinked
         FROM library_followed_pages fp
         LEFT JOIN library_pages pg
           ON pg.id = fp.page_id
          AND pg.account_scope = fp.account_scope
          AND pg.directory_id = fp.directory_id
         WHERE fp.account_scope = ? AND fp.directory_id = ?`,
      )
      .get(accountScope, directoryId);
    if (!row) return EMPTY_FOLLOW_COVERAGE;
    return {
      followedTotal: asInt(row.followed_total, 0),
      followedIndexed: asInt(row.followed_indexed, 0),
      followedUnindexed: asInt(row.followed_unindexed, 0),
      followedUnlinked: asInt(row.followed_unlinked, 0),
    };
  }

  setPageFollow(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly pageId: string;
    readonly followed: boolean;
  }): {
    readonly pageId: string;
    readonly followed: boolean;
    readonly followedPageIds: readonly string[];
    readonly coverage: LibraryFollowCoverage;
  } {
    const { accountScope, directoryId, pageId, followed } = params;
    if (followed) {
      const pageRow = this.db
        .prepare(
          `SELECT id, canonical_page_key, page_name, page_name_zh
           FROM library_pages
           WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .get(pageId, accountScope, directoryId);
      if (!pageRow) {
        throw new ReaderStoreError('PAGE_NOT_FOUND', '当前目录中未找到指定专页', 404);
      }
      const snapshotName =
        asStr(pageRow.page_name) || asStr(pageRow.page_name_zh) || asStr(pageRow.id);
      this.db
        .prepare(
          `INSERT INTO library_followed_pages (
             account_scope, directory_id, page_id, canonical_page_key, page_name_snapshot, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_scope, directory_id, page_id) DO UPDATE SET
             canonical_page_key = excluded.canonical_page_key,
             page_name_snapshot = excluded.page_name_snapshot`,
        )
        .run(
          accountScope,
          directoryId,
          pageId,
          asStr(pageRow.canonical_page_key),
          snapshotName,
          Date.now(),
        );
    } else {
      this.db
        .prepare(
          `DELETE FROM library_followed_pages
           WHERE account_scope = ? AND directory_id = ? AND page_id = ?`,
        )
        .run(accountScope, directoryId, pageId);
    }
    return {
      pageId,
      followed,
      followedPageIds: this.listFollowedPageIds(accountScope, directoryId),
      coverage: this.getFollowCoverage(accountScope, directoryId),
    };
  }

  private getExistingPageIdSet(accountScope: string, directoryId: string): Set<string> {
    const rows = this.db
      .prepare(`SELECT id FROM library_pages WHERE account_scope = ? AND directory_id = ?`)
      .all(accountScope, directoryId);
    return new Set(rows.map((r) => asStr(r.id)).filter(Boolean));
  }

  private mapSavedFilterRow(
    row: Record<string, unknown>,
    existingPageIds: ReadonlySet<string>,
  ): LibrarySavedFilterRecord {
    const schemaVersion = asInt(row.schema_version, 1);
    const unsupportedSchema = schemaVersion !== READER_SCHEMA_VERSION;
    let parsedRaw: Partial<LibrarySavedFilterQuery> = {};
    try {
      const json = JSON.parse(asStr(row.query_json, '{}')) as unknown;
      if (json && typeof json === 'object') {
        parsedRaw = json as Partial<LibrarySavedFilterQuery>;
      }
    } catch {
      parsedRaw = {};
    }
    const query = normalizeSavedFilterQuery(parsedRaw);
    const invalidPageIds: string[] = [];
    if (query.scope === 'page' && query.pageId && !existingPageIds.has(query.pageId)) {
      invalidPageIds.push(query.pageId);
    }
    for (const pid of query.pageIds) {
      if (!existingPageIds.has(pid)) {
        invalidPageIds.push(pid);
      }
    }
    return {
      id: asStr(row.id),
      accountScope: asStr(row.account_scope),
      directoryId: asStr(row.directory_id),
      schemaVersion,
      name: asStr(row.name),
      query,
      createdAtMs: asInt(row.created_at_ms, 0),
      updatedAtMs: asInt(row.updated_at_ms, 0),
      invalidPageIds,
      unsupportedSchema,
    };
  }

  listSavedFilters(accountScope: string, directoryId: string): LibrarySavedFilterRecord[] {
    const existingPages = this.getExistingPageIdSet(accountScope, directoryId);
    const rows = this.db
      .prepare(
        `SELECT * FROM library_saved_filters
         WHERE account_scope = ? AND directory_id = ?
         ORDER BY updated_at_ms DESC, created_at_ms DESC`,
      )
      .all(accountScope, directoryId);
    return rows.map((r) => this.mapSavedFilterRow(r, existingPages));
  }

  saveFilterPreset(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly name: string;
    readonly query: Partial<LibrarySavedFilterQuery>;
    readonly overwrite?: boolean;
    readonly batchId?: string | null;
    readonly backfillBatchId?: string | null;
  }): { readonly preset: LibrarySavedFilterRecord; readonly overwritten: boolean } {
    if (params.batchId?.trim() || params.backfillBatchId?.trim()) {
      throw new ReaderStoreError(
        'BATCH_VIEW_NOT_SAVEABLE',
        '批次专属视图（本次新增 / 本次回填）不支持直接保存为常用筛选，请返回普通视图后再保存',
        400,
      );
    }
    const cleanName = params.name.trim();
    if (!cleanName) {
      throw new ReaderStoreError('PRESET_NAME_REQUIRED', '请输入筛选名称', 400);
    }
    const normName = normalizePresetNameKey(cleanName);
    const normalizedQuery = normalizeSavedFilterQuery(params.query);
    const now = Date.now();
    const existing = this.db
      .prepare(
        `SELECT id, created_at_ms FROM library_saved_filters
         WHERE account_scope = ? AND directory_id = ? AND normalized_name = ?`,
      )
      .get(params.accountScope, params.directoryId, normName);

    if (existing && !params.overwrite) {
      throw new ReaderStoreError(
        'PRESET_NAME_EXISTS',
        `已存在同名筛选「${cleanName}」，请更换名称或明确选择覆盖`,
        409,
      );
    }

    const existingPages = this.getExistingPageIdSet(params.accountScope, params.directoryId);
    if (existing) {
      const id = asStr(existing.id);
      this.db
        .prepare(
          `UPDATE library_saved_filters
           SET schema_version = ?, name = ?, query_json = ?, updated_at_ms = ?
           WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .run(
          READER_SCHEMA_VERSION,
          cleanName,
          JSON.stringify(normalizedQuery),
          now,
          id,
          params.accountScope,
          params.directoryId,
        );
      const updated = this.db
        .prepare(
          `SELECT * FROM library_saved_filters
           WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .get(id, params.accountScope, params.directoryId);
      if (!updated) {
        throw new ReaderStoreError('PRESET_NOT_FOUND', '保存后未找到该筛选记录', 404);
      }
      return {
        preset: this.mapSavedFilterRow(updated, existingPages),
        overwritten: true,
      };
    }

    const id = `flt_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO library_saved_filters (
           id, account_scope, directory_id, schema_version, name, normalized_name,
           query_json, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.accountScope,
        params.directoryId,
        READER_SCHEMA_VERSION,
        cleanName,
        normName,
        JSON.stringify(normalizedQuery),
        now,
        now,
      );
    const created = this.db
      .prepare(
        `SELECT * FROM library_saved_filters
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(id, params.accountScope, params.directoryId);
    if (!created) {
      throw new ReaderStoreError('PRESET_NOT_FOUND', '创建筛选记录失败', 500);
    }
    return {
      preset: this.mapSavedFilterRow(created, existingPages),
      overwritten: false,
    };
  }

  updateSavedFilterPreset(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly id: string;
    readonly name?: string;
    readonly query?: Partial<LibrarySavedFilterQuery>;
    readonly batchId?: string | null;
    readonly backfillBatchId?: string | null;
  }): LibrarySavedFilterRecord {
    if (params.batchId?.trim() || params.backfillBatchId?.trim()) {
      throw new ReaderStoreError(
        'BATCH_VIEW_NOT_SAVEABLE',
        '批次专属视图（本次新增 / 本次回填）不支持保存到常用筛选',
        400,
      );
    }
    const existing = this.db
      .prepare(
        `SELECT * FROM library_saved_filters
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(params.id, params.accountScope, params.directoryId);
    if (!existing) {
      throw new ReaderStoreError('PRESET_NOT_FOUND', '未找到指定常用筛选', 404);
    }

    const nextName = params.name !== undefined ? params.name.trim() : asStr(existing.name);
    if (!nextName) {
      throw new ReaderStoreError('PRESET_NAME_REQUIRED', '请输入有效的筛选名称', 400);
    }
    const nextNorm = normalizePresetNameKey(nextName);
    const collision = this.db
      .prepare(
        `SELECT id FROM library_saved_filters
         WHERE account_scope = ? AND directory_id = ? AND normalized_name = ? AND id != ?`,
      )
      .get(params.accountScope, params.directoryId, nextNorm, params.id);
    if (collision) {
      throw new ReaderStoreError(
        'PRESET_NAME_EXISTS',
        `已存在同名筛选「${nextName}」，不能静默覆盖其他预设`,
        409,
      );
    }

    const nextQueryJson =
      params.query !== undefined
        ? JSON.stringify(normalizeSavedFilterQuery(params.query))
        : asStr(existing.query_json, '{}');
    const nextSchemaVersion =
      params.query !== undefined ? READER_SCHEMA_VERSION : asInt(existing.schema_version, 1);

    this.db
      .prepare(
        `UPDATE library_saved_filters
         SET schema_version = ?, name = ?, normalized_name = ?, query_json = ?, updated_at_ms = ?
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .run(
        nextSchemaVersion,
        nextName,
        nextNorm,
        nextQueryJson,
        Date.now(),
        params.id,
        params.accountScope,
        params.directoryId,
      );
    const updated = this.db
      .prepare(
        `SELECT * FROM library_saved_filters
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(params.id, params.accountScope, params.directoryId);
    if (!updated) {
      throw new ReaderStoreError('PRESET_NOT_FOUND', '更新后未找到常用筛选', 404);
    }
    return this.mapSavedFilterRow(
      updated,
      this.getExistingPageIdSet(params.accountScope, params.directoryId),
    );
  }

  deleteSavedFilterPreset(accountScope: string, directoryId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM library_saved_filters
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .run(id, accountScope, directoryId);
    return Number(res.changes ?? 0) > 0;
  }

  getReadingSession(accountScope: string, directoryId: string): LibraryReadingSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_reading_sessions
         WHERE account_scope = ? AND directory_id = ?`,
      )
      .get(accountScope, directoryId);
    if (!row) return null;
    try {
      const parsed = JSON.parse(asStr(row.session_json, '{}')) as Record<string, unknown>;
      if (parsed.cleared === true) return null;
      const scope = parsed.scope === 'page' || parsed.scope === 'bookmarks' ? parsed.scope : 'all';
      const viewMode = parsed.viewMode === 'gallery' ? 'gallery' : 'list';
      const rawQuery =
        parsed.query && typeof parsed.query === 'object'
          ? (parsed.query as Partial<LibrarySavedFilterQuery>)
          : {};
      const query = normalizeSavedFilterQuery({
        ...rawQuery,
        scope,
        pageId: scope === 'page' && typeof parsed.pageId === 'string' ? parsed.pageId : null,
      });
      return {
        accountScope,
        directoryId,
        schemaVersion: asInt(row.schema_version, 1),
        scope,
        pageId: scope === 'page' && typeof parsed.pageId === 'string' ? parsed.pageId : null,
        pageBindingSignature:
          typeof parsed.pageBindingSignature === 'string' ? parsed.pageBindingSignature : '',
        viewMode,
        query,
        offset:
          typeof parsed.offset === 'number' && Number.isFinite(parsed.offset) && parsed.offset >= 0
            ? Math.trunc(parsed.offset)
            : 0,
        anchorPostRowId:
          typeof parsed.anchorPostRowId === 'string' && parsed.anchorPostRowId.trim()
            ? parsed.anchorPostRowId.trim()
            : null,
        anchorPostId: typeof parsed.anchorPostId === 'string' ? parsed.anchorPostId : '',
        anchorPageId:
          typeof parsed.anchorPageId === 'string' && parsed.anchorPageId.trim()
            ? parsed.anchorPageId.trim()
            : null,
        anchorSubBindingSignature:
          typeof parsed.anchorSubBindingSignature === 'string'
            ? parsed.anchorSubBindingSignature
            : '',
        anchorOffsetTop:
          typeof parsed.anchorOffsetTop === 'number' && Number.isFinite(parsed.anchorOffsetTop)
            ? Math.max(0, Math.round(parsed.anchorOffsetTop))
            : 0,
        lightbox: parseLightboxAnchor(parsed.lightbox),
        clientUpdatedAtMs: asInt(row.client_updated_at_ms, 0),
        updatedAtMs: asInt(row.updated_at_ms, 0),
        summaryLabel: typeof parsed.summaryLabel === 'string' ? parsed.summaryLabel : '',
      };
    } catch {
      return null;
    }
  }

  saveReadingSession(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly scope: 'all' | 'page' | 'bookmarks';
    readonly pageId: string | null;
    readonly pageBindingSignature?: string;
    readonly viewMode: 'list' | 'gallery';
    readonly query: Partial<LibrarySavedFilterQuery>;
    readonly offset: number;
    readonly anchorPostRowId: string | null;
    readonly anchorPostId?: string;
    readonly anchorPageId?: string | null;
    readonly anchorSubBindingSignature?: string;
    readonly anchorOffsetTop?: number;
    readonly lightbox?: LibraryReadingLightboxAnchor | null;
    readonly clientUpdatedAtMs: number;
    readonly summaryLabel?: string;
  }): {
    readonly saved: boolean;
    readonly ignoredStale: boolean;
    readonly session: LibraryReadingSessionRecord | null;
  } {
    const existing = this.db
      .prepare(
        `SELECT session_json, client_updated_at_ms FROM library_reading_sessions
         WHERE account_scope = ? AND directory_id = ?`,
      )
      .get(params.accountScope, params.directoryId);
    const prevClientTs = existing ? asInt(existing.client_updated_at_ms, 0) : 0;
    let existingCleared = false;
    if (existing) {
      try {
        const prevParsed = JSON.parse(asStr(existing.session_json, '{}')) as Record<
          string,
          unknown
        >;
        existingCleared = prevParsed.cleared === true;
      } catch {
        existingCleared = false;
      }
    }
    const incomingTs = Math.max(1, Math.trunc(params.clientUpdatedAtMs));
    if (existing && (existingCleared ? incomingTs <= prevClientTs : incomingTs < prevClientTs)) {
      return {
        saved: false,
        ignoredStale: true,
        session: this.getReadingSession(params.accountScope, params.directoryId),
      };
    }

    const normalizedQuery = normalizeSavedFilterQuery({
      ...params.query,
      scope: params.scope,
      pageId: params.scope === 'page' ? params.pageId : null,
    });
    const payload = {
      scope: params.scope,
      pageId: params.scope === 'page' ? params.pageId : null,
      pageBindingSignature: params.pageBindingSignature ?? '',
      viewMode: params.viewMode,
      query: normalizedQuery,
      offset: Math.max(0, Math.trunc(params.offset)),
      anchorPostRowId: params.anchorPostRowId?.trim() || null,
      anchorPostId: params.anchorPostId ?? '',
      anchorPageId: params.anchorPageId?.trim() || null,
      anchorSubBindingSignature: params.anchorSubBindingSignature ?? '',
      anchorOffsetTop: Math.max(0, Math.round(params.anchorOffsetTop ?? 0)),
      lightbox: parseLightboxAnchor(params.lightbox),
      summaryLabel: (params.summaryLabel ?? '').trim().slice(0, 140),
    };
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library_reading_sessions (
           account_scope, directory_id, schema_version, session_json, client_updated_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_scope, directory_id) DO UPDATE SET
           schema_version = excluded.schema_version,
           session_json = excluded.session_json,
           client_updated_at_ms = excluded.client_updated_at_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        params.accountScope,
        params.directoryId,
        READER_SCHEMA_VERSION,
        JSON.stringify(payload),
        incomingTs,
        now,
      );
    return {
      saved: true,
      ignoredStale: false,
      session: this.getReadingSession(params.accountScope, params.directoryId),
    };
  }

  clearReadingSession(accountScope: string, directoryId: string, clearedAtMs?: number): boolean {
    const existing = this.db
      .prepare(
        `SELECT session_json, client_updated_at_ms FROM library_reading_sessions
         WHERE account_scope = ? AND directory_id = ?`,
      )
      .get(accountScope, directoryId);
    let wasActive = false;
    if (existing) {
      try {
        const prevParsed = JSON.parse(asStr(existing.session_json, '{}')) as Record<
          string,
          unknown
        >;
        wasActive = prevParsed.cleared !== true;
      } catch {
        wasActive = true;
      }
    }
    const prevTs = existing ? asInt(existing.client_updated_at_ms, 0) : 0;
    const now = Date.now();
    const incomingClearTs =
      typeof clearedAtMs === 'number' && Number.isFinite(clearedAtMs)
        ? Math.max(1, Math.trunc(clearedAtMs))
        : now;
    // Reject stale clear whose action timestamp is strictly older than an existing newer save/tombstone.
    // Same-millisecond ties (incomingClearTs === prevTs) still let clear win over save.
    if (existing && incomingClearTs < prevTs) {
      return false;
    }
    // Persist a content-free tombstone boundary so delayed pre-clear saves are rejected even after restart.
    this.db
      .prepare(
        `INSERT INTO library_reading_sessions (
           account_scope, directory_id, schema_version, session_json, client_updated_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_scope, directory_id) DO UPDATE SET
           schema_version = excluded.schema_version,
           session_json = excluded.session_json,
           client_updated_at_ms = excluded.client_updated_at_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        accountScope,
        directoryId,
        READER_SCHEMA_VERSION,
        JSON.stringify({ cleared: true }),
        incomingClearTs,
        now,
      );
    return wasActive;
  }
}
