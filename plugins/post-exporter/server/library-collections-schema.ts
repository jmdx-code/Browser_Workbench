import { createHash } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { COLLECTION_SCHEMA_VERSION } from '../shared/library-collections-shared.js';
import { asInt, asNullableInt, asStr } from './library-store-schema.js';

/**
 * Strictly additive SQLite schema for Reading Phase 2 ("我的收藏" local collections).
 * NEVER alters legacy library_bookmarks, library_posts, library_pages, or Reading 1 tables,
 * ensuring lossless upgrades from existing databases and safe rollback to older builds.
 */
export const COLLECTIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_collection_snapshots (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  full_text TEXT NOT NULL,
  text_length INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE(account_scope, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_collection_snapshots_scope
  ON library_collection_snapshots(account_scope, content_hash);

CREATE TABLE IF NOT EXISTS library_collection_assets (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  rel_path TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE(account_scope, sha256)
);
CREATE INDEX IF NOT EXISTS idx_collection_assets_scope
  ON library_collection_assets(account_scope, sha256);

CREATE TABLE IF NOT EXISTS library_collection_items (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  directory_name_snapshot TEXT NOT NULL DEFAULT '',
  directory_archived INTEGER NOT NULL DEFAULT 0,
  item_type TEXT NOT NULL,
  origin_kind TEXT NOT NULL DEFAULT 'current',
  source_record_id TEXT NOT NULL,
  page_id TEXT NOT NULL DEFAULT '',
  page_name TEXT NOT NULL DEFAULT '',
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  exact_post_id TEXT NOT NULL DEFAULT '',
  post_url TEXT NOT NULL DEFAULT '',
  published_at_text TEXT NOT NULL DEFAULT '',
  published_at_epoch_ms INTEGER,
  historical_row_number INTEGER,
  source_field TEXT NOT NULL DEFAULT '',
  is_full_field INTEGER NOT NULL DEFAULT 0,
  snapshot_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  start_offset INTEGER NOT NULL DEFAULT 0,
  end_offset INTEGER NOT NULL DEFAULT 0,
  excerpt_text TEXT NOT NULL DEFAULT '',
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  post_snapshot_json TEXT NOT NULL DEFAULT '',
  visual_identity TEXT NOT NULL DEFAULT '',
  visual_storage_kind TEXT NOT NULL DEFAULT 'source_ref',
  visual_source_url TEXT NOT NULL DEFAULT '',
  asset_id TEXT,
  legacy_status TEXT NOT NULL DEFAULT 'active',
  legacy_label TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  dedup_key TEXT NOT NULL,
  collected_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(account_scope, directory_id, directory_archived, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_collection_items_scope_dir_type_time
  ON library_collection_items(account_scope, directory_id, directory_archived, item_type, collected_at_ms DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_collection_items_source
  ON library_collection_items(account_scope, source_record_id);
CREATE INDEX IF NOT EXISTS idx_collection_items_asset
  ON library_collection_items(account_scope, asset_id);

CREATE TABLE IF NOT EXISTS library_collection_folders (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  directory_archived INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(account_scope, directory_id, directory_archived, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_collection_folders_scope_dir
  ON library_collection_folders(account_scope, directory_id, directory_archived, created_at_ms ASC);

CREATE TABLE IF NOT EXISTS library_collection_folder_items (
  account_scope TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  added_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, folder_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_collection_folder_items_item
  ON library_collection_folder_items(account_scope, item_id);
CREATE INDEX IF NOT EXISTS idx_collection_folder_items_folder
  ON library_collection_folder_items(account_scope, folder_id, added_at_ms DESC);
`;

export function computeContentSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildCollectionPostItemId(
  accountScope: string,
  directoryId: string,
  postRowId: string,
): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0${directoryId}\0post\0${postRowId}`)
    .digest('hex')
    .slice(0, 20);
  return `cpost_${hash}`;
}

export function buildCollectionCopyItemId(
  accountScope: string,
  directoryId: string,
  dedupKey: string,
): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0${directoryId}\0${dedupKey}`)
    .digest('hex')
    .slice(0, 20);
  return `ccopy_${hash}`;
}

export function buildCollectionVisualItemId(
  accountScope: string,
  directoryId: string,
  dedupKey: string,
): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0${directoryId}\0${dedupKey}`)
    .digest('hex')
    .slice(0, 20);
  return `cvis_${hash}`;
}

export function buildCollectionSnapshotId(accountScope: string, contentHash: string): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0snap\0${contentHash}`)
    .digest('hex')
    .slice(0, 20);
  return `csnap_${hash}`;
}

export function buildCollectionAssetId(accountScope: string, sha256: string): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0asset\0${sha256}`)
    .digest('hex')
    .slice(0, 20);
  return `casset_${hash}`;
}

export function ensureCollectionsSchema(db: PluginSqliteDatabase): void {
  db.exec(COLLECTIONS_SCHEMA_SQL);
  db.prepare(
    `INSERT OR IGNORE INTO library_meta (key, val) VALUES ('collections_schema_version', ?)`,
  ).run(String(COLLECTION_SCHEMA_VERSION));
}

/**
 * Idempotently imports any legacy `library_bookmarks` rows that do not yet have a corresponding
 * `library_collection_items` post record.
 *
 * CRITICAL INVARIANTS (C01):
 * - Preserves exact historical `created_at_ms`, `note`, `status` (active/unresolved/detached_rebind),
 *   `last_known_row_number`, `snapshot_label`, `page_id`, and `sub_binding_signature`.
 * - Marks migrated rows `origin_kind = 'legacy_no_snapshot'` and leaves `post_snapshot_json = ''`
 *   so migration-day text is NEVER fabricated as historical snapshot text.
 * - Safe to run repeatedly on every restart or after rollback + re-upgrade (0 duplicates).
 */
export function migrateLegacyBookmarksIdempotent(
  db: PluginSqliteDatabase,
  filter?: { readonly accountScope?: string; readonly directoryId?: string },
): number {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.accountScope) {
    clauses.push('b.account_scope = ?');
    params.push(filter.accountScope);
  }
  if (filter?.directoryId) {
    clauses.push('b.directory_id = ?');
    params.push(filter.directoryId);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT b.*,
              d.name AS dir_name,
              pg.page_name AS live_page_name,
              pg.page_name_zh AS live_page_name_zh,
              pg.platform AS live_page_platform,
              p.post_id AS live_post_id,
              p.post_url AS live_post_url,
              p.platform AS live_post_platform,
              p.published_at_text AS live_pub_text,
              p.published_at_epoch_ms AS live_pub_ms,
              p.image_url AS live_image_url
       FROM library_bookmarks b
       LEFT JOIN library_directories d
         ON d.id = b.directory_id AND d.account_scope = b.account_scope
       LEFT JOIN library_pages pg
         ON pg.id = b.page_id AND pg.account_scope = b.account_scope
       LEFT JOIN library_posts p
         ON p.id = b.post_row_id AND p.account_scope = b.account_scope
       ${whereSql}`,
    )
    .all(...params);

  if (rows.length === 0) return 0;

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO library_collection_items (
       id, account_scope, directory_id, directory_name_snapshot, directory_archived,
       item_type, origin_kind, source_record_id, page_id, page_name, sub_binding_signature,
       platform, exact_post_id, post_url, published_at_text, published_at_epoch_ms,
       historical_row_number, source_field, is_full_field, snapshot_id, content_hash,
       start_offset, end_offset, excerpt_text, context_before, context_after,
       post_snapshot_json, visual_identity, visual_storage_kind, visual_source_url,
       asset_id, legacy_status, legacy_label, note, dedup_key, collected_at_ms, updated_at_ms
     ) VALUES (
       ?, ?, ?, ?, 0,
       'post', 'legacy_no_snapshot', ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, '', 0, NULL, '',
       0, 0, '', '', '',
       '', '', 'source_ref', ?,
       NULL, ?, ?, ?, ?, ?, ?
     )`,
  );

  // Also keep legacy_status and note in sync if an older build modified library_bookmarks during rollback.
  const syncExistingStmt = db.prepare(
    `UPDATE library_collection_items
     SET legacy_status = ?,
         legacy_label = CASE WHEN length(?) > 0 THEN ? ELSE legacy_label END,
         historical_row_number = COALESCE(?, historical_row_number),
         note = CASE WHEN length(note) = 0 AND length(?) > 0 THEN ? ELSE note END
     WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0 AND dedup_key = ?`,
  );

  let inserted = 0;
  for (const r of rows) {
    const accountScope = asStr(r.account_scope);
    const directoryId = asStr(r.directory_id);
    const postRowId = asStr(r.post_row_id);
    if (!accountScope || !directoryId || !postRowId) continue;

    const dedupKey = `post:${postRowId}`;
    const itemId = buildCollectionPostItemId(accountScope, directoryId, postRowId);
    const status = asStr(r.status, 'active');
    const label = asStr(r.snapshot_label);
    const note = asStr(r.note);
    const createdAtMs = Math.max(1, asInt(r.created_at_ms, Date.now()));
    const rowNum = asNullableInt(r.last_known_row_number);
    const pageName = asStr(r.live_page_name) || asStr(r.live_page_name_zh);
    const platform = asStr(r.live_post_platform) || asStr(r.live_page_platform);
    const resolvedKey = asStr(r.resolved_identity_key);
    let exactPostId = asStr(r.live_post_id);
    if (!exactPostId && resolvedKey.startsWith('pid:')) {
      const parts = resolvedKey.split(':');
      if (parts.length >= 3) exactPostId = parts.slice(2).join(':');
    }

    const res = insertStmt.run(
      itemId,
      accountScope,
      directoryId,
      asStr(r.dir_name),
      postRowId,
      asStr(r.page_id),
      pageName,
      asStr(r.sub_binding_signature),
      platform,
      exactPostId,
      asStr(r.live_post_url),
      asStr(r.live_pub_text),
      asNullableInt(r.live_pub_ms),
      rowNum,
      asStr(r.live_image_url),
      status,
      label,
      note,
      dedupKey,
      createdAtMs,
      createdAtMs,
    );
    if (Number(res.changes ?? 0) > 0) {
      inserted += 1;
    } else {
      syncExistingStmt.run(
        status,
        label,
        label,
        rowNum,
        note,
        note,
        accountScope,
        directoryId,
        dedupKey,
      );
    }
  }
  return inserted;
}
