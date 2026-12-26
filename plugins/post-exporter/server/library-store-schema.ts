import { createHash } from 'node:crypto';
import type { PluginSqliteDatabase, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import type { LibraryKind } from '../shared/library-reading-shared.js';
import { computeViralMultiplier } from './library-median-helpers.js';
import {
  LibraryAudioStateSchema,
  LibraryColumnMappingSchema,
  LibraryIdentityKindSchema,
  LibraryMatchStatusSchema,
  LibrarySubIndexedStateSchema,
  type LibraryColumnMapping,
  type LibraryDirectoryCandidate,
  type LibraryDirectoryRecord,
  type LibraryIdentityKind,
  type LibraryMatchStatus,
  type LibraryPageRecord,
  type LibraryPostRecord,
} from './library-types.js';

export const LIBRARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_meta (
  key TEXT PRIMARY KEY,
  val TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS library_directories (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  name TEXT NOT NULL,
  library_kind TEXT NOT NULL DEFAULT 'directory',
  spreadsheet_url TEXT NOT NULL,
  spreadsheet_id TEXT NOT NULL,
  sheet_gid INTEGER,
  sheet_name TEXT NOT NULL,
  column_mapping_json TEXT NOT NULL,
  last_synced_at_ms INTEGER,
  last_sync_error TEXT,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_directories_scope
  ON library_directories(account_scope, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_pages (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  sheet_row_number INTEGER NOT NULL,
  platform TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  page_name_zh TEXT NOT NULL DEFAULT '',
  page_url TEXT NOT NULL DEFAULT '',
  canonical_page_key TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  followers_raw TEXT NOT NULL DEFAULT '',
  followers_count INTEGER,
  faction TEXT NOT NULL DEFAULT '',
  page_type TEXT NOT NULL DEFAULT '',
  sub_sheet_url TEXT NOT NULL DEFAULT '',
  sub_sheet_spreadsheet_id TEXT NOT NULL DEFAULT '',
  sub_sheet_gid INTEGER,
  sub_sheet_title TEXT NOT NULL DEFAULT '',
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  binding_generation INTEGER NOT NULL DEFAULT 1,
  rating TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  collector TEXT NOT NULL DEFAULT '',
  master_last_export_date TEXT NOT NULL DEFAULT '',
  master_post_count INTEGER,
  master_post_count_raw TEXT NOT NULL DEFAULT '',
  review_notes TEXT NOT NULL DEFAULT '',
  last_sheet_synced_at_ms INTEGER,
  last_crawl_succeeded_at_ms INTEGER,
  sub_last_synced_at_ms INTEGER,
  sub_last_sync_error TEXT,
  sub_indexed_state TEXT NOT NULL DEFAULT 'unlinked',
  cached_post_count INTEGER NOT NULL DEFAULT 0,
  cached_unique_post_count INTEGER NOT NULL DEFAULT 0,
  duplicate_row_count INTEGER NOT NULL DEFAULT 0,
  latest_post_published_at_iso TEXT,
  latest_post_published_at_ms INTEGER,
  missing_audio_count INTEGER NOT NULL DEFAULT 0,
  missing_zh_count INTEGER NOT NULL DEFAULT 0,
  median_likes REAL,
  median_likes_sample_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_pages_dir
  ON library_pages(account_scope, directory_id, sheet_row_number ASC);

CREATE TABLE IF NOT EXISTS library_posts (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  sub_spreadsheet_id TEXT NOT NULL,
  sub_sheet_gid INTEGER,
  sub_sheet_title TEXT NOT NULL,
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  sheet_row_number INTEGER NOT NULL,
  platform TEXT NOT NULL,
  post_id TEXT NOT NULL DEFAULT '',
  canonical_post_key TEXT NOT NULL DEFAULT '',
  identity_kind TEXT NOT NULL DEFAULT 'exact_id',
  match_status TEXT NOT NULL DEFAULT 'unique',
  post_url TEXT NOT NULL DEFAULT '',
  published_at_text TEXT NOT NULL DEFAULT '',
  published_at_epoch_ms INTEGER,
  image_url TEXT NOT NULL DEFAULT '',
  likes_count INTEGER,
  comments_count INTEGER,
  shares_count INTEGER,
  views_count INTEGER,
  content_text TEXT NOT NULL DEFAULT '',
  content_text_zh TEXT NOT NULL DEFAULT '',
  ocr_text TEXT NOT NULL DEFAULT '',
  ocr_text_zh TEXT NOT NULL DEFAULT '',
  audio_text TEXT NOT NULL DEFAULT '',
  audio_text_zh TEXT NOT NULL DEFAULT '',
  post_type TEXT NOT NULL DEFAULT '',
  origin_type TEXT NOT NULL DEFAULT '',
  edited_status TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL DEFAULT '',
  topic_category TEXT NOT NULL DEFAULT '',
  review_notes TEXT NOT NULL DEFAULT '',
  audio_state TEXT NOT NULL DEFAULT 'unknown',
  has_zh_copy INTEGER NOT NULL DEFAULT 0,
  is_duplicate_row INTEGER NOT NULL DEFAULT 0,
  duplicate_group_size INTEGER NOT NULL DEFAULT 1,
  row_fingerprint TEXT NOT NULL DEFAULT '',
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_posts_page_row
  ON library_posts(account_scope, page_id, sheet_row_number DESC);
CREATE INDEX IF NOT EXISTS idx_library_posts_dir_pub
  ON library_posts(account_scope, directory_id, published_at_epoch_ms DESC);
CREATE INDEX IF NOT EXISTS idx_library_posts_dir_likes
  ON library_posts(account_scope, directory_id, likes_count DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS library_posts_fts USING fts5(
  row_id UNINDEXED,
  account_scope UNINDEXED,
  directory_id UNINDEXED,
  page_id UNINDEXED,
  page_name,
  post_id,
  content_text,
  content_text_zh,
  ocr_text_zh,
  audio_text_zh,
  topic_category,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS library_bookmarks (
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  post_row_id TEXT NOT NULL,
  page_id TEXT NOT NULL DEFAULT '',
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  resolved_identity_key TEXT NOT NULL DEFAULT '',
  last_known_row_number INTEGER,
  snapshot_label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  note TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, post_row_id)
);
CREATE INDEX IF NOT EXISTS idx_library_bookmarks_dir
  ON library_bookmarks(account_scope, directory_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_recent_pages (
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  visited_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, directory_id, page_id)
);

CREATE TABLE IF NOT EXISTS library_post_read_state (
  account_scope TEXT NOT NULL,
  post_id TEXT NOT NULL,
  read_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, post_id)
);
CREATE INDEX IF NOT EXISTS idx_library_post_read_state_scope
  ON library_post_read_state(account_scope, read_at_ms DESC);
`;

export function computeAccountScopeHash(authorizedEmail: string): string {
  const norm = authorizedEmail.trim().toLowerCase();
  return createHash('sha256').update(`wb-sheet-account:${norm}`).digest('hex').slice(0, 16);
}

/**
 * Computes a deterministic, binding-scoped stable source record ID for unique exact IDs
 * (strictly preserving case, leading zeros, and `#` prefix within account/page/sub-sheet binding).
 */
export function buildStableUniqueSourceRecordId(params: {
  readonly accountScope: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly platform: PostPlatform;
  readonly exactPostId: string;
}): string {
  const hash = createHash('sha1')
    .update(
      `${params.accountScope}\u0000${params.pageId}\u0000${params.subBindingSignature}\u0000pid:${params.platform}:${params.exactPostId}`,
    )
    .digest('hex')
    .slice(0, 16);
  return `src_${hash}`;
}

/**
 * Only posts with a unique, exact platform post ID may hold active bookmarks directly.
 */
export function isReliablyIdentifiablePost(post: {
  readonly identityKind: LibraryIdentityKind;
  readonly matchStatus: LibraryMatchStatus;
  readonly isDuplicateRow: boolean;
  readonly postId: string;
}): boolean {
  return (
    post.identityKind === 'exact_id' &&
    post.matchStatus === 'unique' &&
    !post.isDuplicateRow &&
    post.postId.trim().length > 0
  );
}

export function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

export function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function asInt(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

export function asNullableInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

export function asNullableNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function asPlatform(v: unknown): PostPlatform {
  return v === 'instagram' || v === 'youtube' || v === 'tiktok' ? v : 'facebook';
}

export function parseColumnMappingSafe(raw: unknown): LibraryColumnMapping {
  if (typeof raw !== 'string') return LibraryColumnMappingSchema.parse({});
  try {
    const parsed = LibraryColumnMappingSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : LibraryColumnMappingSchema.parse({});
  } catch {
    return LibraryColumnMappingSchema.parse({});
  }
}

function ensureColumn(
  db: PluginSqliteDatabase,
  table: string,
  colName: string,
  colDef: string,
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = cols.some((c) => asStr(c.name) === colName);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
  }
}

export function ensureLibrarySchemaMigrations(db: PluginSqliteDatabase): void {
  ensureColumn(db, 'library_directories', 'library_kind', "TEXT NOT NULL DEFAULT 'directory'");
  ensureColumn(db, 'library_pages', 'binding_generation', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'library_pages', 'median_likes', 'REAL');
  ensureColumn(db, 'library_pages', 'median_likes_sample_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'library_posts', 'sub_binding_signature', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'library_posts', 'identity_kind', "TEXT NOT NULL DEFAULT 'exact_id'");
  ensureColumn(db, 'library_posts', 'match_status', "TEXT NOT NULL DEFAULT 'unique'");
  ensureColumn(db, 'library_bookmarks', 'page_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'library_bookmarks', 'sub_binding_signature', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'library_bookmarks', 'resolved_identity_key', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'library_bookmarks', 'last_known_row_number', 'INTEGER');
  ensureColumn(db, 'library_bookmarks', 'snapshot_label', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'library_bookmarks', 'status', "TEXT NOT NULL DEFAULT 'active'");
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_post_read_state (
      account_scope TEXT NOT NULL,
      post_id TEXT NOT NULL,
      read_at_ms INTEGER NOT NULL,
      PRIMARY KEY (account_scope, post_id)
    );
    CREATE INDEX IF NOT EXISTS idx_library_post_read_state_scope
      ON library_post_read_state(account_scope, read_at_ms DESC);
  `);
}

/**
 * Migrates legacy row-number-keyed bookmarks (`*:r:*`) & posts in place using existing snapshots.
 * Uniquely identifiable exact-ID posts migrate to stable `src_...` IDs; ambiguous/missing rows
 * are preserved with `status = 'unresolved'` so users can inspect them without silent misattribution.
 */
export function migrateLegacyRowIdBookmarks(db: PluginSqliteDatabase): void {
  const legacyPosts = db
    .prepare(
      `SELECT p.id, p.account_scope, p.page_id, p.platform, p.post_id, p.is_duplicate_row,
              p.sheet_row_number, p.content_text_zh, pg.sub_binding_signature AS page_sub_sig
       FROM library_posts p
       JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
       WHERE p.id LIKE '%:r:%'`,
    )
    .all();

  const legacyBookmarks = db
    .prepare(
      `SELECT account_scope, directory_id, post_row_id, note, created_at_ms
       FROM library_bookmarks
       WHERE status = 'active' AND length(resolved_identity_key) = 0 AND post_row_id LIKE '%:r:%'`,
    )
    .all();

  if (legacyPosts.length === 0 && legacyBookmarks.length === 0) return;

  db.exec('BEGIN');
  try {
    const exactCountByScopePageId = new Map<string, number>();
    for (const r of legacyPosts) {
      const exactId = asStr(r.post_id).trim();
      if (!exactId) continue;
      const k = `${asStr(r.account_scope)}\0${asStr(r.page_id)}\0${asStr(r.platform)}\0${exactId}`;
      exactCountByScopePageId.set(k, (exactCountByScopePageId.get(k) ?? 0) + 1);
    }

    const migratedIdMap = new Map<
      string,
      {
        readonly nextId: string;
        readonly pageId: string;
        readonly subSig: string;
        readonly identityKey: string;
        readonly rowNum: number;
        readonly label: string;
        readonly reliable: boolean;
      }
    >();

    for (const r of legacyPosts) {
      const oldId = asStr(r.id);
      const scope = asStr(r.account_scope);
      const pageId = asStr(r.page_id);
      const platform = asPlatform(r.platform);
      const exactId = asStr(r.post_id).trim();
      const subSig = asStr(r.page_sub_sig);
      const rowNum = asInt(r.sheet_row_number, 2);
      const countKey = `${scope}\0${pageId}\0${platform}\0${exactId}`;
      const dupCount = exactId ? (exactCountByScopePageId.get(countKey) ?? 0) : 0;

      if (exactId && dupCount === 1 && asInt(r.is_duplicate_row, 0) === 0) {
        const nextId = buildStableUniqueSourceRecordId({
          accountScope: scope,
          pageId,
          subBindingSignature: subSig,
          platform,
          exactPostId: exactId,
        });
        db.prepare(
          `UPDATE library_posts
           SET id = ?, sub_binding_signature = ?, identity_kind = 'exact_id', match_status = 'unique'
           WHERE id = ? AND account_scope = ?`,
        ).run(nextId, subSig, oldId, scope);
        db.prepare(
          'UPDATE library_posts_fts SET row_id = ? WHERE row_id = ? AND account_scope = ?',
        ).run(nextId, oldId, scope);
        migratedIdMap.set(`${scope}\0${oldId}`, {
          nextId,
          pageId,
          subSig,
          identityKey: `pid:${platform}:${exactId}`,
          rowNum,
          label: `${exactId} ${asStr(r.content_text_zh).slice(0, 36)}`.trim(),
          reliable: true,
        });
      } else {
        const status: LibraryMatchStatus =
          exactId && dupCount > 1 ? 'ambiguous_duplicate' : 'unreliable_no_id';
        const kind: LibraryIdentityKind = exactId ? 'exact_id' : 'row_only';
        db.prepare(
          `UPDATE library_posts
           SET sub_binding_signature = ?, identity_kind = ?, match_status = ?
           WHERE id = ? AND account_scope = ?`,
        ).run(subSig, kind, status, oldId, scope);
        migratedIdMap.set(`${scope}\0${oldId}`, {
          nextId: oldId,
          pageId,
          subSig,
          identityKey: '',
          rowNum,
          label:
            `${exactId || `原表第${rowNum}行`} ${asStr(r.content_text_zh).slice(0, 36)}`.trim(),
          reliable: false,
        });
      }
    }

    for (const bm of legacyBookmarks) {
      const scope = asStr(bm.account_scope);
      const oldRowId = asStr(bm.post_row_id);
      const resolved = migratedIdMap.get(`${scope}\0${oldRowId}`);
      if (resolved && resolved.reliable) {
        db.prepare('DELETE FROM library_bookmarks WHERE account_scope = ? AND post_row_id = ?').run(
          scope,
          oldRowId,
        );
        db.prepare(
          `INSERT OR REPLACE INTO library_bookmarks (
            account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
            resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        ).run(
          scope,
          asStr(bm.directory_id),
          resolved.nextId,
          resolved.pageId,
          resolved.subSig,
          resolved.identityKey,
          resolved.rowNum,
          resolved.label,
          asStr(bm.note),
          asInt(bm.created_at_ms, Date.now()),
        );
      } else {
        const rowHintMatch = /:r:(\d+)$/.exec(oldRowId);
        const fallbackRow = rowHintMatch?.[1] ? Number.parseInt(rowHintMatch[1], 10) : null;
        db.prepare(
          `UPDATE library_bookmarks
           SET page_id = ?, sub_binding_signature = ?, last_known_row_number = ?,
               snapshot_label = ?, status = 'unresolved'
           WHERE account_scope = ? AND post_row_id = ?`,
        ).run(
          resolved?.pageId ?? '',
          resolved?.subSig ?? '',
          resolved?.rowNum ?? fallbackRow,
          resolved?.label ?? `旧版行号收藏 (${oldRowId})`,
          scope,
          oldRowId,
        );
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const SINGLE_POST_WITH_PAGE_SELECT_SQL = `
  SELECT p.*,
         pg.page_name AS page_name,
         pg.page_name_zh AS page_name_zh,
         pg.avatar_url AS page_avatar_url,
         pg.median_likes AS page_median_likes,
         pg.median_likes_sample_count AS page_median_sample_count,
         d.name AS directory_name,
         d.library_kind AS directory_kind,
         rs.read_at_ms AS read_at_ms,
         CASE WHEN b.post_row_id IS NOT NULL AND b.status = 'active' THEN 1 ELSE 0 END AS bookmarked
  FROM library_posts p
  LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
  LEFT JOIN library_directories d ON d.id = p.directory_id AND d.account_scope = p.account_scope
  LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
  LEFT JOIN library_bookmarks b ON b.post_row_id = p.id AND b.account_scope = p.account_scope AND b.status = 'active'
`;

export function mapDirectoryRowFromDb(
  db: PluginSqliteDatabase,
  row: Record<string, unknown>,
): LibraryDirectoryRecord {
  const id = asStr(row.id);
  const scope = asStr(row.account_scope);
  const stats = db
    .prepare(
      `SELECT
        COUNT(*) AS page_count,
        SUM(CASE WHEN length(sub_sheet_spreadsheet_id) > 0 THEN 1 ELSE 0 END) AS linked_count,
        SUM(CASE WHEN length(sub_sheet_spreadsheet_id) > 0 AND sub_indexed_state = 'unindexed' THEN 1 ELSE 0 END) AS pending_read_count,
        SUM(CASE WHEN length(sub_sheet_spreadsheet_id) = 0 THEN 1 ELSE 0 END) AS unlinked_count,
        SUM(CASE WHEN sub_indexed_state = 'indexed' THEN 1 ELSE 0 END) AS indexed_count,
        COALESCE(SUM(cached_unique_post_count), 0) AS total_posts
      FROM library_pages WHERE account_scope = ? AND directory_id = ?`,
    )
    .get(scope, id);
  const unresolvedBm = db
    .prepare(
      `SELECT COUNT(*) AS c FROM library_bookmarks
       WHERE account_scope = ? AND directory_id = ? AND status != 'active'`,
    )
    .get(scope, id);
  const libraryKind: LibraryKind =
    asStr(row.library_kind) === 'post_list' ? 'post_list' : 'directory';
  let totalCachedPosts = asInt(stats?.total_posts, 0);
  if (libraryKind === 'post_list' && totalCachedPosts === 0) {
    const postCntRow = db
      .prepare(
        'SELECT COUNT(*) AS c FROM library_posts WHERE account_scope = ? AND directory_id = ?',
      )
      .get(scope, id);
    totalCachedPosts = asInt(postCntRow?.c, 0);
  }
  return {
    id,
    accountScope: scope,
    name: asStr(row.name),
    libraryKind,
    spreadsheetUrl: asStr(row.spreadsheet_url),
    spreadsheetId: asStr(row.spreadsheet_id),
    sheetGid: asNullableInt(row.sheet_gid),
    sheetName: asStr(row.sheet_name),
    columnMapping: parseColumnMappingSafe(row.column_mapping_json),
    lastSyncedAtMs: asNullableInt(row.last_synced_at_ms),
    lastSyncError: asNullableStr(row.last_sync_error),
    pageCount: asInt(stats?.page_count, 0),
    linkedPageCount: asInt(stats?.linked_count, 0),
    pendingReadPageCount: asInt(stats?.pending_read_count, 0),
    unlinkedPageCount: asInt(stats?.unlinked_count, 0),
    indexedPageCount: asInt(stats?.indexed_count, 0),
    totalCachedPosts,
    unresolvedBookmarkCount: asInt(unresolvedBm?.c, 0),
    isActive: asInt(row.is_active, 0) === 1,
    createdAtMs: asInt(row.created_at_ms, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

export function mapPageRow(row: Record<string, unknown>): LibraryPageRecord {
  const subStateParsed = LibrarySubIndexedStateSchema.safeParse(row.sub_indexed_state);
  const avatarUrl = asStr(row.avatar_url);
  return {
    id: asStr(row.id),
    accountScope: asStr(row.account_scope),
    directoryId: asStr(row.directory_id),
    sheetRowNumber: asInt(row.sheet_row_number, 2),
    platform: asPlatform(row.platform),
    pageName: asStr(row.page_name),
    pageNameZh: asStr(row.page_name_zh),
    pageUrl: asStr(row.page_url),
    canonicalPageKey: asStr(row.canonical_page_key),
    avatarUrl,
    hasAvatar: /^https?:\/\//i.test(avatarUrl),
    followersRaw: asStr(row.followers_raw),
    followersCount: asNullableInt(row.followers_count),
    faction: asStr(row.faction),
    pageType: asStr(row.page_type),
    subSheetUrl: asStr(row.sub_sheet_url),
    subSheetSpreadsheetId: asStr(row.sub_sheet_spreadsheet_id),
    subSheetGid: asNullableInt(row.sub_sheet_gid),
    subSheetTitle: asStr(row.sub_sheet_title),
    subBindingSignature: asStr(row.sub_binding_signature),
    bindingGeneration: asInt(row.binding_generation, 1),
    rating: asStr(row.rating),
    notes: asStr(row.notes),
    collector: asStr(row.collector),
    masterLastExportDate: asStr(row.master_last_export_date),
    masterPostCount: asNullableInt(row.master_post_count),
    masterPostCountRaw: asStr(row.master_post_count_raw),
    reviewNotes: asStr(row.review_notes),
    lastSheetSyncedAtMs: asNullableInt(row.last_sheet_synced_at_ms),
    lastCrawlSucceededAtMs: asNullableInt(row.last_crawl_succeeded_at_ms),
    subLastSyncedAtMs: asNullableInt(row.sub_last_synced_at_ms),
    subLastSyncError: asNullableStr(row.sub_last_sync_error),
    subIndexedState: subStateParsed.success ? subStateParsed.data : 'unlinked',
    cachedPostCount: asInt(row.cached_post_count, 0),
    cachedUniquePostCount: asInt(row.cached_unique_post_count, 0),
    duplicateRowCount: asInt(row.duplicate_row_count, 0),
    latestPostPublishedAtIso: asNullableStr(row.latest_post_published_at_iso),
    latestPostPublishedAtMs: asNullableInt(row.latest_post_published_at_ms),
    missingAudioCount: asInt(row.missing_audio_count, 0),
    missingZhCount: asInt(row.missing_zh_count, 0),
    medianLikes: asNullableNumber(row.median_likes),
    medianLikesSampleCount: asInt(row.median_likes_sample_count, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

export interface UpsertDirectoryPageInput {
  readonly sheetRowNumber: number;
  readonly platform: PostPlatform;
  readonly pageName: string;
  readonly pageNameZh: string;
  readonly pageUrl: string;
  readonly canonicalPageKey: string;
  readonly avatarUrl: string;
  readonly followersRaw: string;
  readonly followersCount: number | null;
  readonly faction: string;
  readonly pageType: string;
  readonly subSheetUrl: string;
  readonly subSheetSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly subSheetTitle: string;
  readonly subBindingSignature: string;
  readonly rating: string;
  readonly notes: string;
  readonly collector: string;
  readonly masterLastExportDate: string;
  readonly masterPostCount: number | null;
  readonly masterPostCountRaw: string;
  readonly reviewNotes: string;
}

export interface UpsertSubSheetPostInput {
  readonly sheetRowNumber: number;
  readonly platform: PostPlatform;
  readonly postId: string;
  readonly canonicalPostKey: string;
  readonly postUrl: string;
  readonly publishedAtText: string;
  readonly publishedAtEpochMs: number | null;
  readonly imageUrl: string;
  readonly likesCount: number | null;
  readonly commentsCount: number | null;
  readonly sharesCount: number | null;
  readonly viewsCount: number | null;
  readonly contentText: string;
  readonly contentTextZh: string;
  readonly ocrText: string;
  readonly ocrTextZh: string;
  readonly audioText: string;
  readonly audioTextZh: string;
  readonly postType: string;
  readonly originType: string;
  readonly editedStatus: string;
  readonly authorId: string;
  readonly topicCategory: string;
  readonly reviewNotes: string;
  readonly audioState: 'ready' | 'missing' | 'not_applicable' | 'unknown';
  readonly hasZhCopy: boolean;
  readonly rowFingerprint: string;
}

export interface ReplacePagePostsResult {
  readonly committed: boolean;
  readonly reason?: 'STALE_BINDING_DISCARDED' | 'PAGE_DELETED' | 'SHEET_GID_MISMATCH';
  readonly page: LibraryPageRecord | null;
}

export interface UnresolvedBookmarkRecord {
  readonly postRowId: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly status: string;
  readonly lastKnownRowNumber: number | null;
  readonly snapshotLabel: string;
  readonly note: string;
  readonly createdAtMs: number;
}

export interface SetBookmarkDetailedResult {
  readonly ok: boolean;
  readonly bookmarked: boolean;
  readonly reason?:
    | 'POST_NOT_FOUND'
    | 'UNRELIABLE_IDENTITY'
    | 'AMBIGUOUS_DUPLICATE'
    | 'DIRECTORY_NOT_FOUND'
    | 'DIRECTORY_MISMATCH';
  readonly message?: string;
}

export interface BatchSetBookmarkDetailedResult {
  readonly affected: number;
  readonly skippedUnreliableCount: number;
  readonly skippedDuplicateCount: number;
  readonly skippedMissingCount: number;
  readonly skippedIds: readonly string[];
}

export const HIGH_LIKES_THRESHOLD = 1000;

export function mapPostRow(row: Record<string, unknown>): LibraryPostRecord {
  const audioStateParsed = LibraryAudioStateSchema.safeParse(row.audio_state);
  const identityKindParsed = LibraryIdentityKindSchema.safeParse(row.identity_kind);
  const matchStatusParsed = LibraryMatchStatusSchema.safeParse(row.match_status);
  const imageUrl = asStr(row.image_url);
  const pageAvatar = asStr(row.page_avatar_url);
  const likesCount = asNullableInt(row.likes_count);
  const pageMedianLikes = asNullableNumber(row.page_median_likes);
  const pageMedianSampleCount = asInt(row.page_median_sample_count, 0);
  const viralMultiplier = computeViralMultiplier(
    likesCount,
    pageMedianLikes,
    pageMedianSampleCount,
  );
  const readAtMs = asNullableInt(row.read_at_ms);
  const directoryName = asStr(row.directory_name);
  const directoryKindRaw = asStr(row.directory_kind);
  const directoryKind: LibraryKind | undefined =
    directoryKindRaw === 'post_list' || directoryKindRaw === 'directory'
      ? directoryKindRaw
      : undefined;
  return {
    id: asStr(row.id),
    accountScope: asStr(row.account_scope),
    directoryId: asStr(row.directory_id),
    pageId: asStr(row.page_id),
    subSpreadsheetId: asStr(row.sub_spreadsheet_id),
    subSheetGid: asNullableInt(row.sub_sheet_gid),
    subSheetTitle: asStr(row.sub_sheet_title),
    subBindingSignature: asStr(row.sub_binding_signature),
    sheetRowNumber: asInt(row.sheet_row_number, 2),
    platform: asPlatform(row.platform),
    postId: asStr(row.post_id),
    canonicalPostKey: asStr(row.canonical_post_key),
    identityKind: identityKindParsed.success ? identityKindParsed.data : 'exact_id',
    matchStatus: matchStatusParsed.success ? matchStatusParsed.data : 'unique',
    postUrl: asStr(row.post_url),
    publishedAtText: asStr(row.published_at_text),
    publishedAtEpochMs: asNullableInt(row.published_at_epoch_ms),
    imageUrl,
    hasThumb: /^https?:\/\//i.test(imageUrl),
    likesCount,
    commentsCount: asNullableInt(row.comments_count),
    sharesCount: asNullableInt(row.shares_count),
    viewsCount: asNullableInt(row.views_count),
    contentText: asStr(row.content_text),
    contentTextZh: asStr(row.content_text_zh),
    ocrText: asStr(row.ocr_text),
    ocrTextZh: asStr(row.ocr_text_zh),
    audioText: asStr(row.audio_text),
    audioTextZh: asStr(row.audio_text_zh),
    postType: asStr(row.post_type),
    originType: asStr(row.origin_type),
    editedStatus: asStr(row.edited_status),
    authorId: asStr(row.author_id),
    topicCategory: asStr(row.topic_category),
    reviewNotes: asStr(row.review_notes),
    audioState: audioStateParsed.success ? audioStateParsed.data : 'unknown',
    hasZhCopy: asInt(row.has_zh_copy, 0) === 1,
    isDuplicateRow: asInt(row.is_duplicate_row, 0) === 1,
    duplicateGroupSize: asInt(row.duplicate_group_size, 1),
    rowFingerprint: asStr(row.row_fingerprint),
    updatedAtMs: asInt(row.updated_at_ms, 0),
    bookmarked: asInt(row.bookmarked, 0) === 1,
    pageName: asStr(row.page_name),
    pageNameZh: asStr(row.page_name_zh),
    pageHasAvatar: /^https?:\/\//i.test(pageAvatar),
    pageMedianLikes,
    pageMedianSampleCount,
    viralMultiplier,
    isRead: readAtMs !== null,
    readAtMs,
    ...(directoryName ? { directoryName } : {}),
    ...(directoryKind ? { directoryKind } : {}),
  };
}

/**
 * Discovers recent directory-batch sheets from existing local job history as optional
 * user-confirmable candidates. Never hardcodes business spreadsheet IDs.
 */
export function queryDirectoryCandidatesFromHistory(
  db: PluginSqliteDatabase,
  limit = 5,
): LibraryDirectoryCandidate[] {
  try {
    const rows = db
      .prepare(
        `SELECT sheets_json, created_at_ms
         FROM export_jobs
         WHERE task_kind = 'directory-batch' AND sheets_json IS NOT NULL
         ORDER BY created_at_ms DESC
         LIMIT 30`,
      )
      .all();
    const out: LibraryDirectoryCandidate[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const raw = asStr(r.sheets_json);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { spreadsheetUrlOrId?: unknown; sheetName?: unknown };
        const url =
          typeof parsed.spreadsheetUrlOrId === 'string' ? parsed.spreadsheetUrlOrId.trim() : '';
        const sheetName = typeof parsed.sheetName === 'string' ? parsed.sheetName.trim() : '';
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({
          spreadsheetUrl: url,
          sheetName,
          lastUsedAtMs: asInt(r.created_at_ms, 0),
          source: 'recent_job',
        });
        if (out.length >= limit) break;
      } catch {
        // ignore malformed historical row
      }
    }
    return out;
  } catch {
    return [];
  }
}
