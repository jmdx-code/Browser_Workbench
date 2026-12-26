import { createHash } from 'node:crypto';
import type { PluginSqliteDatabase, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import type { LibraryKind, LibraryPostsSort } from '../shared/library-reading-shared.js';
import type {
  LibraryColumnMapping,
  LibraryDirectoryCandidate,
  LibraryDirectoryRecord,
  LibraryIdentityKind,
  LibraryMatchStatus,
  LibraryPageRecord,
  LibraryPageStatusFilter,
  LibraryPostLocateResult,
  LibraryPostRecord,
  LibraryPostsQueryFilter,
  LibraryPostsQueryResult,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  executeLibraryPostLocate,
  executeLibraryPostsQuery,
  type LocatePostInQueryParams,
} from './library-query-engine.js';
import { PostLibraryReaderStore } from './library-reader-store.js';
import { CollectionAssetStore } from './library-collections-assets.js';
import { PostCollectionsStore } from './library-collections-store.js';
import { PostLibraryImportPresetsStore } from './library-import-presets-store.js';
import {
  createPostLibraryInDb,
  markPostsReadInDb,
  saveInstantCrawlToLibraryInDb,
  setDirectoryKindInDb,
  updateDirectoryMetadataInDb,
  upsertDirectoryInDb,
  type InstantCrawlPostInput,
  type UpdateDirectoryMetadataResult,
} from './library-read-state-ops.js';
import type { PostExporterStore } from './store.js';
import {
  computePageMedianFromSamples,
  ensureMissingPageMediansForScope,
} from './library-median-helpers.js';
import {
  HIGH_LIKES_THRESHOLD,
  LIBRARY_SCHEMA_SQL,
  SINGLE_POST_WITH_PAGE_SELECT_SQL,
  asInt,
  asNullableInt,
  asStr,
  buildStableUniqueSourceRecordId,
  computeAccountScopeHash,
  ensureLibrarySchemaMigrations,
  isReliablyIdentifiablePost,
  mapDirectoryRowFromDb,
  mapPageRow,
  mapPostRow,
  migrateLegacyRowIdBookmarks,
  queryDirectoryCandidatesFromHistory,
  type BatchSetBookmarkDetailedResult,
  type ReplacePagePostsResult,
  type SetBookmarkDetailedResult,
  type UnresolvedBookmarkRecord,
  type UpsertDirectoryPageInput,
  type UpsertSubSheetPostInput,
} from './library-store-schema.js';

export {
  HIGH_LIKES_THRESHOLD,
  buildStableUniqueSourceRecordId,
  computeAccountScopeHash,
  isReliablyIdentifiablePost,
  type BatchSetBookmarkDetailedResult,
  type ReplacePagePostsResult,
  type SetBookmarkDetailedResult,
  type UnresolvedBookmarkRecord,
  type UpsertDirectoryPageInput,
  type UpsertSubSheetPostInput,
};

export class PostLibraryStore {
  private readonly readerStore: PostLibraryReaderStore;
  private readonly collectionsStore: PostCollectionsStore;
  private readonly importPresetsStore: PostLibraryImportPresetsStore;

  constructor(
    private readonly db: PluginSqliteDatabase,
    options?: {
      readonly dataDir?: string;
      readonly assetStore?: CollectionAssetStore;
    },
  ) {
    this.db.exec(LIBRARY_SCHEMA_SQL);
    ensureLibrarySchemaMigrations(this.db);
    migrateLegacyRowIdBookmarks(this.db);
    this.readerStore = new PostLibraryReaderStore(this.db);
    const assetStore =
      options?.assetStore ??
      (options?.dataDir ? new CollectionAssetStore(this.db, options.dataDir) : undefined);
    this.collectionsStore = new PostCollectionsStore(this.db, assetStore);
    this.importPresetsStore = new PostLibraryImportPresetsStore(this.db);
  }

  getReaderStore(): PostLibraryReaderStore {
    return this.readerStore;
  }

  getCollectionsStore(): PostCollectionsStore {
    return this.collectionsStore;
  }

  getImportPresetsStore(): PostLibraryImportPresetsStore {
    return this.importPresetsStore;
  }

  private nextBindingGeneration(): number {
    const row = this.db.prepare("SELECT val FROM library_meta WHERE key = 'binding_gen_seq'").get();
    const current = row ? Number.parseInt(asStr(row.val, '1'), 10) : 1;
    const next = (Number.isFinite(current) && current >= 1 ? current : 1) + 1;
    this.db
      .prepare(
        `INSERT INTO library_meta (key, val) VALUES ('binding_gen_seq', ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      )
      .run(String(next));
    return next;
  }

  private mapDirectoryRow(row: Record<string, unknown>): LibraryDirectoryRecord {
    return mapDirectoryRowFromDb(this.db, row);
  }

  private mapPageRow(row: Record<string, unknown>): LibraryPageRecord {
    return mapPageRow(row);
  }

  private mapPostRow(row: Record<string, unknown>): LibraryPostRecord {
    return mapPostRow(row);
  }

  listDirectories(accountScope: string): LibraryDirectoryRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM library_directories WHERE account_scope = ? ORDER BY is_active DESC, updated_at_ms DESC',
      )
      .all(accountScope);
    return rows.map((r) => this.mapDirectoryRow(r));
  }

  getDirectory(accountScope: string, directoryId: string): LibraryDirectoryRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
      .get(accountScope, directoryId);
    return row ? this.mapDirectoryRow(row) : null;
  }

  upsertDirectory(input: {
    readonly accountScope: string;
    readonly name: string;
    readonly libraryKind?: LibraryKind;
    readonly spreadsheetUrl: string;
    readonly spreadsheetId: string;
    readonly sheetGid: number | null;
    readonly sheetName: string;
    readonly columnMapping: LibraryColumnMapping;
    readonly setActive?: boolean;
  }): LibraryDirectoryRecord {
    return upsertDirectoryInDb(this.db, input);
  }

  createPostLibrary(input: {
    readonly accountScope: string;
    readonly name: string;
    readonly spreadsheetUrl?: string;
    readonly spreadsheetId?: string;
    readonly sheetGid?: number | null;
    readonly kind?: LibraryKind;
    readonly setActive?: boolean;
  }): LibraryDirectoryRecord {
    return createPostLibraryInDb(this.db, input);
  }

  setDirectoryKind(
    accountScope: string,
    directoryId: string,
    kind: LibraryKind,
  ): LibraryDirectoryRecord | null {
    return setDirectoryKindInDb(this.db, accountScope, directoryId, kind);
  }

  updateDirectoryMetadata(input: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly name: string;
    readonly spreadsheetUrl: string;
    readonly spreadsheetId: string;
    readonly sheetGid: number | null;
  }): UpdateDirectoryMetadataResult {
    return updateDirectoryMetadataInDb(this.db, input);
  }

  markPostsRead(params: {
    readonly accountScope: string;
    readonly postIds: readonly string[];
    readonly read: boolean;
    readonly nowMs?: number;
  }): { readonly ok: true; readonly updatedCount: number } {
    return markPostsReadInDb(this.db, params);
  }

  saveInstantCrawlToLibrary(
    legacyStore: PostExporterStore,
    params: {
      readonly accountScope: string;
      readonly targetDirectoryId: string;
      readonly jobId?: string;
      readonly postKeys?: readonly string[];
      readonly posts?: readonly InstantCrawlPostInput[];
    },
  ) {
    return saveInstantCrawlToLibraryInDb(this.db, legacyStore, params);
  }

  setActiveDirectory(accountScope: string, directoryId: string): LibraryDirectoryRecord | null {
    const existing = this.getDirectory(accountScope, directoryId);
    if (!existing) return null;
    this.db
      .prepare('UPDATE library_directories SET is_active = 0 WHERE account_scope = ?')
      .run(accountScope);
    this.db
      .prepare(
        'UPDATE library_directories SET is_active = 1, updated_at_ms = ? WHERE account_scope = ? AND id = ?',
      )
      .run(Date.now(), accountScope, directoryId);
    return this.getDirectory(accountScope, directoryId);
  }

  deleteDirectory(accountScope: string, directoryId: string): boolean {
    const dirRow = this.db
      .prepare('SELECT name FROM library_directories WHERE account_scope = ? AND id = ?')
      .get(accountScope, directoryId);
    const dirName = asStr(dirRow?.name);
    this.db.exec('BEGIN');
    try {
      // Preserve personal collections under archived state BEFORE wiping sheet mirror tables.
      this.collectionsStore.archiveDirectoryCollectionsInTx(accountScope, directoryId, dirName);
      this.db
        .prepare(
          `DELETE FROM library_post_read_state
           WHERE account_scope = ?
             AND post_id IN (SELECT id FROM library_posts WHERE account_scope = ? AND directory_id = ?)`,
        )
        .run(accountScope, accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_posts_fts WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_posts WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_bookmarks WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_recent_pages WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_import_presets WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      this.db
        .prepare('DELETE FROM library_pages WHERE account_scope = ? AND directory_id = ?')
        .run(accountScope, directoryId);
      const res = this.db
        .prepare('DELETE FROM library_directories WHERE account_scope = ? AND id = ?')
        .run(accountScope, directoryId);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markDirectorySyncFailure(accountScope: string, directoryId: string, errorMessage: string): void {
    this.db
      .prepare(
        'UPDATE library_directories SET last_sync_error = ?, updated_at_ms = ? WHERE account_scope = ? AND id = ?',
      )
      .run(errorMessage, Date.now(), accountScope, directoryId);
  }

  /**
   * Atomically replaces the directory's page list.
   * Increments monotonic `binding_generation` on any sub-sheet rebind (preventing A->B and A->B->A
   * ABA stale sync commits), invalidates stale posts, and detaches old sub-sheet bookmarks cleanly.
   */
  replaceDirectoryPages(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly spreadsheetId?: string;
    readonly sheetGid?: number | null;
    readonly sheetName: string;
    readonly columnMapping: LibraryColumnMapping;
    readonly pages: readonly UpsertDirectoryPageInput[];
    readonly syncedAtMs: number;
  }): { readonly pageCount: number; readonly invalidatedPageIds: readonly string[] } {
    const {
      accountScope,
      directoryId,
      spreadsheetId,
      sheetGid,
      sheetName,
      columnMapping,
      pages,
      syncedAtMs,
    } = params;
    const existingRows = this.db
      .prepare('SELECT * FROM library_pages WHERE account_scope = ? AND directory_id = ?')
      .all(accountScope, directoryId)
      .map((r) => this.mapPageRow(r));

    const existingBySubSig = new Map<string, LibraryPageRecord>();
    const existingByCanonical = new Map<string, LibraryPageRecord>();
    for (const prev of existingRows) {
      if (prev.subBindingSignature && !existingBySubSig.has(prev.subBindingSignature)) {
        existingBySubSig.set(prev.subBindingSignature, prev);
      }
      if (prev.canonicalPageKey && !existingByCanonical.has(prev.canonicalPageKey)) {
        existingByCanonical.set(prev.canonicalPageKey, prev);
      }
    }

    const usedExistingIds = new Set<string>();
    const invalidatedPageIds: string[] = [];

    this.db.exec('BEGIN');
    try {
      const liveDir = this.db
        .prepare(
          'SELECT spreadsheet_id, sheet_gid FROM library_directories WHERE account_scope = ? AND id = ?',
        )
        .get(accountScope, directoryId);
      if (!liveDir) {
        this.db.exec('ROLLBACK');
        throw Error('DIRECTORY_NOT_FOUND');
      }
      if (spreadsheetId !== undefined && asStr(liveDir.spreadsheet_id) !== spreadsheetId) {
        this.db.exec('ROLLBACK');
        throw Error('DIRECTORY_SPREADSHEET_MISMATCH');
      }
      if (sheetGid !== undefined) {
        const validDirGid =
          typeof sheetGid === 'number' && Number.isInteger(sheetGid) && sheetGid >= 0;
        const savedDirGid = asNullableInt(liveDir.sheet_gid);
        if (!validDirGid || (savedDirGid !== null && savedDirGid !== sheetGid)) {
          this.db.exec('ROLLBACK');
          throw Error('DIRECTORY_SHEET_GID_MISMATCH');
        }
      }
      const nextPageIds = new Set<string>();
      const upsertStmt = this.db.prepare(
        `INSERT INTO library_pages (
          id, account_scope, directory_id, sheet_row_number, platform,
          page_name, page_name_zh, page_url, canonical_page_key, avatar_url,
          followers_raw, followers_count, faction, page_type,
          sub_sheet_url, sub_sheet_spreadsheet_id, sub_sheet_gid, sub_sheet_title,
          sub_binding_signature, binding_generation,
          rating, notes, collector, master_last_export_date, master_post_count, master_post_count_raw,
          review_notes, last_sheet_synced_at_ms, last_crawl_succeeded_at_ms,
          sub_last_synced_at_ms, sub_last_sync_error, sub_indexed_state,
          cached_post_count, cached_unique_post_count, duplicate_row_count,
          latest_post_published_at_iso, latest_post_published_at_ms,
          missing_audio_count, missing_zh_count, median_likes, median_likes_sample_count, updated_at_ms
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          sheet_row_number = excluded.sheet_row_number,
          platform = excluded.platform,
          page_name = excluded.page_name,
          page_name_zh = excluded.page_name_zh,
          page_url = excluded.page_url,
          canonical_page_key = excluded.canonical_page_key,
          avatar_url = excluded.avatar_url,
          followers_raw = excluded.followers_raw,
          followers_count = excluded.followers_count,
          faction = excluded.faction,
          page_type = excluded.page_type,
          sub_sheet_url = excluded.sub_sheet_url,
          sub_sheet_spreadsheet_id = excluded.sub_sheet_spreadsheet_id,
          sub_sheet_gid = excluded.sub_sheet_gid,
          sub_sheet_title = CASE
            WHEN excluded.binding_generation != library_pages.binding_generation THEN excluded.sub_sheet_title
            WHEN length(excluded.sub_sheet_title) > 0 THEN excluded.sub_sheet_title
            ELSE library_pages.sub_sheet_title
          END,
          sub_binding_signature = excluded.sub_binding_signature,
          binding_generation = excluded.binding_generation,
          rating = excluded.rating,
          notes = excluded.notes,
          collector = excluded.collector,
          master_last_export_date = excluded.master_last_export_date,
          master_post_count = excluded.master_post_count,
          master_post_count_raw = excluded.master_post_count_raw,
          review_notes = excluded.review_notes,
          last_sheet_synced_at_ms = excluded.last_sheet_synced_at_ms,
          sub_last_synced_at_ms = excluded.sub_last_synced_at_ms,
          sub_last_sync_error = excluded.sub_last_sync_error,
          sub_indexed_state = excluded.sub_indexed_state,
          cached_post_count = excluded.cached_post_count,
          cached_unique_post_count = excluded.cached_unique_post_count,
          duplicate_row_count = excluded.duplicate_row_count,
          latest_post_published_at_iso = excluded.latest_post_published_at_iso,
          latest_post_published_at_ms = excluded.latest_post_published_at_ms,
          missing_audio_count = excluded.missing_audio_count,
          missing_zh_count = excluded.missing_zh_count,
          median_likes = excluded.median_likes,
          median_likes_sample_count = excluded.median_likes_sample_count,
          updated_at_ms = excluded.updated_at_ms`,
      );

      for (const page of pages) {
        let matched: LibraryPageRecord | undefined;
        if (page.subBindingSignature) {
          const bySub = existingBySubSig.get(page.subBindingSignature);
          if (bySub && !usedExistingIds.has(bySub.id)) matched = bySub;
        }
        if (!matched && page.canonicalPageKey) {
          const byUrl = existingByCanonical.get(page.canonicalPageKey);
          if (byUrl && !usedExistingIds.has(byUrl.id)) matched = byUrl;
        }

        const pageId =
          matched?.id ??
          `pg_${directoryId.slice(-8)}_${createHash('sha1')
            .update(
              `${page.canonicalPageKey || page.subBindingSignature || page.sheetRowNumber}:${page.sheetRowNumber}`,
            )
            .digest('hex')
            .slice(0, 12)}`;
        usedExistingIds.add(pageId);
        nextPageIds.add(pageId);

        const sameSpreadsheet = Boolean(
          matched && page.subSheetSpreadsheetId === matched.subSheetSpreadsheetId,
        );
        const compatibleGidAndSig = Boolean(
          matched &&
          sameSpreadsheet &&
          (page.subBindingSignature === matched.subBindingSignature ||
            (page.subSheetSpreadsheetId.length > 0 &&
              ((matched.subSheetGid !== null &&
                page.subSheetGid !== null &&
                page.subSheetGid === matched.subSheetGid) ||
                (matched.subSheetGid === 0 &&
                  page.subSheetGid === null &&
                  page.subSheetTitle.length === 0) ||
                (matched.subBindingSignature.length === 0 &&
                  (page.subSheetGid === null ||
                    matched.subSheetGid === null ||
                    page.subSheetGid === matched.subSheetGid))))),
        );
        const sameSubBinding = Boolean(
          compatibleGidAndSig &&
          matched &&
          (page.subSheetGid === null ||
            matched.subSheetGid === null ||
            page.subSheetGid === matched.subSheetGid),
        );

        const nextGen = matched
          ? sameSubBinding
            ? matched.bindingGeneration
            : this.nextBindingGeneration()
          : this.nextBindingGeneration();

        if (matched && !sameSubBinding) {
          invalidatedPageIds.push(matched.id);
          this.db
            .prepare('DELETE FROM library_posts_fts WHERE account_scope = ? AND page_id = ?')
            .run(accountScope, matched.id);
          this.db
            .prepare('DELETE FROM library_posts WHERE account_scope = ? AND page_id = ?')
            .run(accountScope, matched.id);
          // Detach bookmarks tied to the old sub-sheet so they NEVER attach to new sub-sheet rows
          this.db
            .prepare(
              `UPDATE library_bookmarks
               SET status = 'detached_rebind'
               WHERE account_scope = ? AND page_id = ? AND status = 'active'`,
            )
            .run(accountScope, matched.id);
          this.collectionsStore.syncPageDetachedBookmarksInTx(accountScope, matched.id);
        }

        const hasSubLink = page.subSheetSpreadsheetId.length > 0;
        const preserveSubSnapshot = Boolean(matched && sameSubBinding && hasSubLink);

        upsertStmt.run(
          pageId,
          accountScope,
          directoryId,
          page.sheetRowNumber,
          page.platform,
          page.pageName,
          page.pageNameZh,
          page.pageUrl,
          page.canonicalPageKey,
          page.avatarUrl,
          page.followersRaw,
          page.followersCount,
          page.faction,
          page.pageType,
          page.subSheetUrl,
          page.subSheetSpreadsheetId,
          preserveSubSnapshot
            ? (page.subSheetGid ?? matched?.subSheetGid ?? null)
            : page.subSheetGid,
          preserveSubSnapshot ? matched?.subSheetTitle || page.subSheetTitle : page.subSheetTitle,
          preserveSubSnapshot && matched?.subBindingSignature
            ? matched.subBindingSignature
            : page.subBindingSignature,
          nextGen,
          page.rating,
          page.notes,
          page.collector,
          page.masterLastExportDate,
          page.masterPostCount,
          page.masterPostCountRaw,
          page.reviewNotes,
          syncedAtMs,
          matched?.lastCrawlSucceededAtMs ?? null,
          preserveSubSnapshot ? (matched?.subLastSyncedAtMs ?? null) : null,
          preserveSubSnapshot ? (matched?.subLastSyncError ?? null) : null,
          !hasSubLink
            ? 'unlinked'
            : preserveSubSnapshot
              ? (matched?.subIndexedState ?? 'unindexed')
              : 'unindexed',
          preserveSubSnapshot ? (matched?.cachedPostCount ?? 0) : 0,
          preserveSubSnapshot ? (matched?.cachedUniquePostCount ?? 0) : 0,
          preserveSubSnapshot ? (matched?.duplicateRowCount ?? 0) : 0,
          preserveSubSnapshot ? (matched?.latestPostPublishedAtIso ?? null) : null,
          preserveSubSnapshot ? (matched?.latestPostPublishedAtMs ?? null) : null,
          preserveSubSnapshot ? (matched?.missingAudioCount ?? 0) : 0,
          preserveSubSnapshot ? (matched?.missingZhCount ?? 0) : 0,
          preserveSubSnapshot ? (matched?.medianLikes ?? null) : null,
          preserveSubSnapshot ? (matched?.medianLikesSampleCount ?? 0) : 0,
          syncedAtMs,
        );
      }

      for (const prev of existingRows) {
        if (!nextPageIds.has(prev.id)) {
          invalidatedPageIds.push(prev.id);
          this.db
            .prepare('DELETE FROM library_posts_fts WHERE account_scope = ? AND page_id = ?')
            .run(accountScope, prev.id);
          this.db
            .prepare('DELETE FROM library_posts WHERE account_scope = ? AND page_id = ?')
            .run(accountScope, prev.id);
          this.db
            .prepare(
              `UPDATE library_bookmarks SET status = 'detached_rebind'
               WHERE account_scope = ? AND page_id = ? AND status = 'active'`,
            )
            .run(accountScope, prev.id);
          this.collectionsStore.syncPageDetachedBookmarksInTx(accountScope, prev.id);
          this.db
            .prepare('DELETE FROM library_recent_pages WHERE account_scope = ? AND page_id = ?')
            .run(accountScope, prev.id);
          this.db
            .prepare('DELETE FROM library_pages WHERE account_scope = ? AND id = ?')
            .run(accountScope, prev.id);
        }
      }

      this.db
        .prepare(
          `UPDATE library_directories
           SET sheet_name = ?,
               sheet_gid = CASE WHEN sheet_gid IS NULL AND ? IS NOT NULL THEN ? ELSE sheet_gid END,
               column_mapping_json = ?, last_synced_at_ms = ?, last_sync_error = NULL, updated_at_ms = ?
           WHERE account_scope = ? AND id = ?`,
        )
        .run(
          sheetName,
          sheetGid ?? null,
          sheetGid ?? null,
          JSON.stringify(columnMapping),
          syncedAtMs,
          syncedAtMs,
          accountScope,
          directoryId,
        );

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { pageCount: pages.length, invalidatedPageIds };
  }

  listPages(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly platform?: PostPlatform;
    readonly search?: string;
    readonly statusFilter?: LibraryPageStatusFilter;
  }): LibraryPageRecord[] {
    const clauses = ['account_scope = ?', 'directory_id = ?'];
    const args: unknown[] = [params.accountScope, params.directoryId];
    if (params.platform) {
      clauses.push('platform = ?');
      args.push(params.platform);
    }
    const q = params.search?.trim() ?? '';
    if (q) {
      const pat = `%${q}%`;
      clauses.push(
        '(page_name LIKE ? OR page_name_zh LIKE ? OR page_url LIKE ? OR faction LIKE ? OR notes LIKE ? OR CAST(sheet_row_number AS TEXT) = ?)',
      );
      args.push(pat, pat, pat, pat, pat, q);
    }
    if (params.statusFilter === 'linked') {
      clauses.push('length(sub_sheet_spreadsheet_id) > 0');
    } else if (params.statusFilter === 'unindexed') {
      // Strictly linked-but-not-yet-indexed ("待读取") — never includes unlinked pages!
      clauses.push("length(sub_sheet_spreadsheet_id) > 0 AND sub_indexed_state = 'unindexed'");
    } else if (params.statusFilter === 'indexed') {
      clauses.push("sub_indexed_state = 'indexed'");
    } else if (params.statusFilter === 'unlinked') {
      clauses.push('length(sub_sheet_spreadsheet_id) = 0');
    } else if (params.statusFilter === 'error') {
      clauses.push("(sub_indexed_state = 'error' OR sub_last_sync_error IS NOT NULL)");
    } else if (params.statusFilter === 'stale_3d') {
      const cutoffMs = Date.now() - 3 * 86_400_000;
      clauses.push(
        "(sub_indexed_state = 'indexed' AND latest_post_published_at_ms IS NOT NULL AND latest_post_published_at_ms < ?)",
      );
      args.push(cutoffMs);
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM library_pages WHERE ${clauses.join(' AND ')} ORDER BY sheet_row_number ASC`,
      )
      .all(...args);
    return rows.map((r) => this.mapPageRow(r));
  }

  getPage(accountScope: string, pageId: string): LibraryPageRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_pages WHERE account_scope = ? AND id = ?')
      .get(accountScope, pageId);
    return row ? this.mapPageRow(row) : null;
  }

  /**
   * Stamps a sub-sheet sync error ONLY if the page still exists and matches the exact
   * binding & binding_generation captured when the sync began.
   */
  markPageSubSyncFailureIfBindingMatches(
    guard: LibrarySyncBindingGuard,
    errorMessage: string,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE library_pages
         SET sub_last_sync_error = ?,
             sub_indexed_state = CASE WHEN cached_post_count > 0 THEN sub_indexed_state ELSE 'error' END,
             updated_at_ms = ?
         WHERE id = ?
           AND account_scope = ?
           AND directory_id = ?
           AND sub_sheet_spreadsheet_id = ?
           AND sub_sheet_gid IS ?
           AND sub_binding_signature = ?
           AND binding_generation = ?`,
      )
      .run(
        errorMessage,
        Date.now(),
        guard.pageId,
        guard.accountScope,
        guard.directoryId,
        guard.subSheetSpreadsheetId,
        guard.subSheetGid,
        guard.subBindingSignature,
        guard.bindingGeneration,
      );
    return Number(res.changes) > 0;
  }

  /**
   * Atomically verifies binding & generation inside the write transaction BEFORE deleting any
   * cached posts or FTS entries. Assigns binding-scoped stable source record IDs so bookmarks
   * and selections follow posts across row inserts, deletions, and reorders.
   */
  replacePagePosts(params: {
    readonly guard: LibrarySyncBindingGuard;
    readonly subSpreadsheetId: string;
    readonly subSheetGid: number | null;
    readonly subSheetTitle: string;
    readonly posts: readonly UpsertSubSheetPostInput[];
    readonly syncedAtMs: number;
  }): ReplacePagePostsResult {
    const { guard, subSpreadsheetId, subSheetGid, subSheetTitle, posts, syncedAtMs } = params;

    this.db.exec('BEGIN');
    try {
      const liveRow = this.db.prepare('SELECT * FROM library_pages WHERE id = ?').get(guard.pageId);
      if (!liveRow) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'PAGE_DELETED', page: null };
      }
      const livePage = this.mapPageRow(liveRow);
      const bindingMatches =
        livePage.accountScope === guard.accountScope &&
        livePage.directoryId === guard.directoryId &&
        livePage.subSheetSpreadsheetId === guard.subSheetSpreadsheetId &&
        subSpreadsheetId === guard.subSheetSpreadsheetId &&
        livePage.subSheetGid === guard.subSheetGid &&
        livePage.subBindingSignature === guard.subBindingSignature &&
        livePage.bindingGeneration === guard.bindingGeneration;

      if (!bindingMatches) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'STALE_BINDING_DISCARDED', page: livePage };
      }

      // Strictly verify actual resolved sheet gid (including 0) BEFORE any DELETE
      const validActualGid =
        typeof subSheetGid === 'number' && Number.isInteger(subSheetGid) && subSheetGid >= 0;
      const actualGidMatchesLive =
        validActualGid && (livePage.subSheetGid === null || livePage.subSheetGid === subSheetGid);
      const actualGidMatchesGuard =
        validActualGid && (guard.subSheetGid === null || guard.subSheetGid === subSheetGid);
      if (!actualGidMatchesLive || !actualGidMatchesGuard) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'SHEET_GID_MISMATCH', page: livePage };
      }
      const verifiedSheetGid: number = subSheetGid;

      // Snapshot previous rows so any disappearing/unreliable active bookmarks retain labels
      const prevRows = this.db
        .prepare(
          `SELECT id, post_id, sheet_row_number, content_text_zh, content_text
           FROM library_posts WHERE account_scope = ? AND page_id = ?`,
        )
        .all(guard.accountScope, guard.pageId);
      const prevRowInfo = new Map<string, { readonly rowNum: number; readonly label: string }>();
      for (const r of prevRows) {
        const oid = asStr(r.id);
        const rNum = asInt(r.sheet_row_number, 2);
        const pid = asStr(r.post_id).trim();
        const txt = (asStr(r.content_text_zh) || asStr(r.content_text)).slice(0, 40);
        prevRowInfo.set(oid, { rowNum: rNum, label: `${pid || `行${rNum}`} ${txt}`.trim() });
      }

      // Compute exact case-sensitive, leading-zero & `#`-preserving occurrence counts
      const exactIdCounts = new Map<string, number>();
      const candidateUrlCounts = new Map<string, number>();
      for (const p of posts) {
        const exactId = p.postId.trim();
        if (exactId) {
          const k = `pid:${p.platform}:${exactId}`;
          exactIdCounts.set(k, (exactIdCounts.get(k) ?? 0) + 1);
        } else {
          const cleanUrl = p.postUrl.trim().replace(/\/+$/, '');
          if (cleanUrl) {
            const uk = `url:${p.platform}:${cleanUrl}`;
            candidateUrlCounts.set(uk, (candidateUrlCounts.get(uk) ?? 0) + 1);
          }
        }
      }

      const uniqueKeys = new Set<string>();
      const dupOccurrenceCursor = new Map<string, number>();
      const assignedIds = new Set<string>();
      const activeUniqueRowMap = new Map<string, number>();
      const duplicatedExactIds = new Set<string>();

      let duplicateRowCount = 0;
      let latestPubMs: number | null = null;
      let latestPubIso: string | null = null;
      let missingAudioCount = 0;
      let missingZhCount = 0;
      const medianSamples: Array<{
        readonly isDuplicateRow: boolean;
        readonly likesCount: number | null;
      }> = [];

      const pageDisplayName = `${livePage.pageName} ${livePage.pageNameZh}`.trim();
      const subSig = livePage.subBindingSignature;

      this.db
        .prepare('DELETE FROM library_posts_fts WHERE account_scope = ? AND page_id = ?')
        .run(guard.accountScope, guard.pageId);
      this.db
        .prepare('DELETE FROM library_posts WHERE account_scope = ? AND page_id = ?')
        .run(guard.accountScope, guard.pageId);

      const insPost = this.db.prepare(
        `INSERT INTO library_posts (
          id, account_scope, directory_id, page_id, sub_spreadsheet_id, sub_sheet_gid, sub_sheet_title,
          sub_binding_signature, sheet_row_number, platform, post_id, canonical_post_key,
          identity_kind, match_status, post_url,
          published_at_text, published_at_epoch_ms, image_url,
          likes_count, comments_count, shares_count, views_count,
          content_text, content_text_zh, ocr_text, ocr_text_zh, audio_text, audio_text_zh,
          post_type, origin_type, edited_status, author_id, topic_category, review_notes,
          audio_state, has_zh_copy, is_duplicate_row, duplicate_group_size, row_fingerprint, updated_at_ms
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`,
      );

      const insFts = this.db.prepare(
        `INSERT INTO library_posts_fts (
          row_id, account_scope, directory_id, page_id, page_name, post_id,
          content_text, content_text_zh, ocr_text_zh, audio_text_zh, topic_category
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const p of posts) {
        const exactId = p.postId.trim();
        const cleanUrl = p.postUrl.trim().replace(/\/+$/, '');

        let sourceRecordId: string;
        let canonicalPostKey: string;
        let identityKind: LibraryIdentityKind;
        let matchStatus: LibraryMatchStatus;
        let groupSize = 1;
        let isDuplicateRow = false;

        if (exactId) {
          identityKind = 'exact_id';
          canonicalPostKey = `pid:${p.platform}:${exactId}`;
          groupSize = exactIdCounts.get(canonicalPostKey) ?? 1;
          if (groupSize === 1) {
            matchStatus = 'unique';
            sourceRecordId = buildStableUniqueSourceRecordId({
              accountScope: guard.accountScope,
              pageId: guard.pageId,
              subBindingSignature: subSig,
              platform: p.platform,
              exactPostId: exactId,
            });
            activeUniqueRowMap.set(sourceRecordId, p.sheetRowNumber);
          } else {
            isDuplicateRow = true;
            matchStatus = 'ambiguous_duplicate';
            duplicatedExactIds.add(canonicalPostKey);
            const occ = (dupOccurrenceCursor.get(canonicalPostKey) ?? 0) + 1;
            dupOccurrenceCursor.set(canonicalPostKey, occ);
            sourceRecordId = `dup_${createHash('sha1')
              .update(
                `${guard.accountScope}\0${guard.pageId}\0${subSig}\0${canonicalPostKey}\0${occ}\0${p.rowFingerprint}`,
              )
              .digest('hex')
              .slice(0, 16)}`;
          }
        } else if (cleanUrl) {
          identityKind = 'url_candidate';
          matchStatus = 'unreliable_no_id';
          canonicalPostKey = `url:${p.platform}:${cleanUrl}`;
          groupSize = candidateUrlCounts.get(canonicalPostKey) ?? 1;
          if (groupSize === 1) {
            sourceRecordId = `cand_${createHash('sha1')
              .update(`${guard.accountScope}\0${guard.pageId}\0${subSig}\0${canonicalPostKey}`)
              .digest('hex')
              .slice(0, 16)}`;
          } else {
            isDuplicateRow = true;
            const occ = (dupOccurrenceCursor.get(canonicalPostKey) ?? 0) + 1;
            dupOccurrenceCursor.set(canonicalPostKey, occ);
            sourceRecordId = `canddup_${createHash('sha1')
              .update(
                `${guard.accountScope}\0${guard.pageId}\0${subSig}\0${canonicalPostKey}\0${p.rowFingerprint}\0${occ}`,
              )
              .digest('hex')
              .slice(0, 16)}`;
          }
        } else {
          identityKind = 'row_only';
          matchStatus = 'unreliable_no_id';
          canonicalPostKey = `row:${p.sheetRowNumber}:${p.rowFingerprint}`;
          sourceRecordId = `anon_${createHash('sha1')
            .update(
              `${guard.accountScope}\0${guard.pageId}\0${subSig}\0${p.sheetRowNumber}\0${p.rowFingerprint}`,
            )
            .digest('hex')
            .slice(0, 16)}`;
        }

        // Extra collision guard in case two identical fingerprints occur
        while (assignedIds.has(sourceRecordId)) {
          sourceRecordId = `${sourceRecordId}_${p.sheetRowNumber}`;
        }
        assignedIds.add(sourceRecordId);

        if (isDuplicateRow) duplicateRowCount += 1;
        uniqueKeys.add(canonicalPostKey);
        medianSamples.push({ isDuplicateRow, likesCount: p.likesCount });

        if (
          p.publishedAtEpochMs !== null &&
          (latestPubMs === null || p.publishedAtEpochMs > latestPubMs)
        ) {
          latestPubMs = p.publishedAtEpochMs;
          latestPubIso = new Date(p.publishedAtEpochMs).toISOString().slice(0, 10);
        }
        if (p.audioState === 'missing') missingAudioCount += 1;
        // Count ONLY posts with non-empty source body text missing Chinese translation (never conflate
        // empty-content reshares/photos with missing translation!).
        if (p.contentText.trim().length > 0 && p.contentTextZh.trim().length === 0) {
          missingZhCount += 1;
        }

        insPost.run(
          sourceRecordId,
          guard.accountScope,
          guard.directoryId,
          guard.pageId,
          subSpreadsheetId,
          verifiedSheetGid,
          subSheetTitle,
          subSig,
          p.sheetRowNumber,
          p.platform,
          exactId,
          canonicalPostKey,
          identityKind,
          matchStatus,
          p.postUrl,
          p.publishedAtText,
          p.publishedAtEpochMs,
          p.imageUrl,
          p.likesCount,
          p.commentsCount,
          p.sharesCount,
          p.viewsCount,
          p.contentText,
          p.contentTextZh,
          p.ocrText,
          p.ocrTextZh,
          p.audioText,
          p.audioTextZh,
          p.postType,
          p.originType,
          p.editedStatus,
          p.authorId,
          p.topicCategory,
          p.reviewNotes,
          p.audioState,
          p.hasZhCopy ? 1 : 0,
          isDuplicateRow ? 1 : 0,
          groupSize,
          p.rowFingerprint,
          syncedAtMs,
        );

        insFts.run(
          sourceRecordId,
          guard.accountScope,
          guard.directoryId,
          guard.pageId,
          pageDisplayName,
          exactId,
          p.contentText,
          p.contentTextZh,
          p.ocrTextZh,
          p.audioTextZh,
          p.topicCategory,
        );
      }

      // Reconcile active bookmarks for this page: ONLY unique exact-ID posts remain active;
      // missing, newly-duplicated, or legacy unreliable bookmarks transition to 'unresolved'
      // while preserving snapshot labels & user notes (never misattributed or silently dropped).
      const activePageBookmarks = this.db
        .prepare(
          `SELECT post_row_id, page_id, last_known_row_number, snapshot_label
           FROM library_bookmarks
           WHERE account_scope = ? AND status = 'active' AND (page_id = ? OR (length(page_id) = 0 AND directory_id = ?))`,
        )
        .all(guard.accountScope, guard.pageId, guard.directoryId);
      const updateBmRowStmt = this.db.prepare(
        `UPDATE library_bookmarks
         SET page_id = ?, last_known_row_number = ?, sub_binding_signature = ?
         WHERE account_scope = ? AND post_row_id = ? AND status = 'active'`,
      );
      const markUnresolvedStmt = this.db.prepare(
        `UPDATE library_bookmarks
         SET status = 'unresolved',
             page_id = CASE WHEN length(page_id) > 0 THEN page_id ELSE ? END,
             last_known_row_number = COALESCE(last_known_row_number, ?),
             snapshot_label = CASE WHEN length(snapshot_label) > 0 THEN snapshot_label ELSE ? END
         WHERE account_scope = ? AND post_row_id = ? AND status = 'active'`,
      );
      for (const bm of activePageBookmarks) {
        const bmId = asStr(bm.post_row_id);
        const bmPageId = asStr(bm.page_id);
        const belongsToPage = bmPageId === guard.pageId || prevRowInfo.has(bmId);
        if (!belongsToPage) continue;
        const matchedRow = activeUniqueRowMap.get(bmId);
        if (matchedRow !== undefined) {
          updateBmRowStmt.run(guard.pageId, matchedRow, subSig, guard.accountScope, bmId);
        } else {
          const prevMeta = prevRowInfo.get(bmId);
          markUnresolvedStmt.run(
            guard.pageId,
            prevMeta?.rowNum ?? null,
            prevMeta?.label ?? bmId,
            guard.accountScope,
            bmId,
          );
          this.collectionsStore.syncLegacyBookmarkStatusInTx(
            guard.accountScope,
            bmId,
            'unresolved',
            prevMeta?.rowNum ?? null,
            prevMeta?.label ?? bmId,
          );
        }
      }
      if (duplicatedExactIds.size > 0) {
        const markAmbigStmt = this.db.prepare(
          `UPDATE library_bookmarks
           SET status = 'unresolved'
           WHERE account_scope = ? AND page_id = ? AND resolved_identity_key = ? AND status = 'active'`,
        );
        for (const dupKey of duplicatedExactIds) {
          markAmbigStmt.run(guard.accountScope, guard.pageId, dupKey);
        }
        this.collectionsStore.syncUnresolvedBookmarksForPageInTx(guard.accountScope, guard.pageId);
      }

      const { medianLikes, sampleCount: medianLikesSampleCount } =
        computePageMedianFromSamples(medianSamples);

      this.db
        .prepare(
          `UPDATE library_pages
           SET sub_sheet_title = ?,
               sub_sheet_gid = CASE WHEN sub_sheet_gid IS NULL THEN ? ELSE sub_sheet_gid END,
               sub_last_synced_at_ms = ?,
               sub_last_sync_error = NULL,
               sub_indexed_state = 'indexed',
               cached_post_count = ?,
               cached_unique_post_count = ?,
               duplicate_row_count = ?,
               latest_post_published_at_iso = ?,
               latest_post_published_at_ms = ?,
               missing_audio_count = ?,
               missing_zh_count = ?,
               median_likes = ?,
               median_likes_sample_count = ?,
               updated_at_ms = ?
           WHERE id = ? AND account_scope = ? AND binding_generation = ?`,
        )
        .run(
          subSheetTitle,
          verifiedSheetGid,
          syncedAtMs,
          posts.length,
          uniqueKeys.size,
          duplicateRowCount,
          latestPubIso,
          latestPubMs,
          missingAudioCount,
          missingZhCount,
          medianLikes,
          medianLikesSampleCount,
          syncedAtMs,
          guard.pageId,
          guard.accountScope,
          guard.bindingGeneration,
        );

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      committed: true,
      page: this.getPage(guard.accountScope, guard.pageId),
    };
  }

  getAllPostsForPage(accountScope: string, pageId: string): LibraryPostRecord[] {
    ensureMissingPageMediansForScope(this.db, accountScope, undefined, pageId);
    const rows = this.db
      .prepare(
        `${SINGLE_POST_WITH_PAGE_SELECT_SQL}
         WHERE p.account_scope = ? AND p.page_id = ?
         ORDER BY p.sheet_row_number DESC`,
      )
      .all(accountScope, pageId);
    return rows.map((r) => this.mapPostRow(r));
  }

  getPostById(accountScope: string, postRowId: string): LibraryPostRecord | null {
    const stmt = this.db.prepare(
      `${SINGLE_POST_WITH_PAGE_SELECT_SQL} WHERE p.account_scope = ? AND p.id = ?`,
    );
    let row = stmt.get(accountScope, postRowId);
    if (
      row &&
      row.page_median_likes === null &&
      asInt(row.page_median_sample_count, 0) === 0 &&
      ensureMissingPageMediansForScope(this.db, accountScope, undefined, asStr(row.page_id)) > 0
    ) {
      row = stmt.get(accountScope, postRowId);
    }
    return row ? this.mapPostRow(row) : null;
  }

  /**
   * Computes the exact 0-based position and page offset of a target post within a page's real
   * ordered list (accounting for blank rows and duplicates) without any Sheets API requests.
   */
  locatePostInPage(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly pageId: string;
    readonly postRowId: string;
    readonly sort?: LibraryPostsSort;
    readonly limit?: number;
  }): LibraryPostLocateResult {
    return executeLibraryPostLocate(this.db, params);
  }

  locatePostInQuery(params: LocatePostInQueryParams, nowMs?: number): LibraryPostLocateResult {
    return executeLibraryPostLocate(this.db, params, nowMs);
  }

  queryPosts(input: LibraryPostsQueryFilter, nowMs?: number): LibraryPostsQueryResult {
    return executeLibraryPostsQuery(this.db, input, nowMs);
  }

  setBookmarkDetailed(
    params: {
      readonly accountScope: string;
      readonly directoryId: string;
      readonly postRowId: string;
      readonly bookmarked: boolean;
      readonly note?: string;
    },
    inOuterTransaction = false,
  ): SetBookmarkDetailedResult {
    const dirOwned = this.db
      .prepare('SELECT id FROM library_directories WHERE account_scope = ? AND id = ?')
      .get(params.accountScope, params.directoryId);
    if (!dirOwned) {
      return {
        ok: false,
        bookmarked: false,
        reason: 'DIRECTORY_NOT_FOUND',
        message: '目标目录不存在或不属于当前账号',
      };
    }

    if (!params.bookmarked) {
      if (!inOuterTransaction) this.db.exec('BEGIN');
      try {
        const ownBm = this.db
          .prepare(
            `SELECT 1 AS hit FROM library_bookmarks
             WHERE account_scope = ? AND directory_id = ? AND post_row_id = ?`,
          )
          .get(params.accountScope, params.directoryId, params.postRowId);
        const ownCol = this.db
          .prepare(
            `SELECT 1 AS hit FROM library_collection_items
             WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0
               AND item_type = 'post' AND source_record_id = ?`,
          )
          .get(params.accountScope, params.directoryId, params.postRowId);

        if (!ownBm && !ownCol) {
          // Reject cross-directory cancellation if the record belongs to ANOTHER directory
          const foreignBm = this.db
            .prepare(
              `SELECT directory_id FROM library_bookmarks
               WHERE account_scope = ? AND post_row_id = ? AND directory_id != ? LIMIT 1`,
            )
            .get(params.accountScope, params.postRowId, params.directoryId);
          const foreignCol = this.db
            .prepare(
              `SELECT directory_id FROM library_collection_items
               WHERE account_scope = ? AND directory_archived = 0 AND item_type = 'post'
                 AND source_record_id = ? AND directory_id != ? LIMIT 1`,
            )
            .get(params.accountScope, params.postRowId, params.directoryId);
          const foreignPost = this.db
            .prepare(
              `SELECT directory_id FROM library_posts
               WHERE account_scope = ? AND id = ? AND directory_id != ? LIMIT 1`,
            )
            .get(params.accountScope, params.postRowId, params.directoryId);
          if (foreignBm || foreignCol || foreignPost) {
            if (!inOuterTransaction) this.db.exec('ROLLBACK');
            return {
              ok: false,
              bookmarked: false,
              reason: 'DIRECTORY_MISMATCH',
              message: '该贴文不属于当前目录，禁止跨目录取消收藏',
            };
          }
        }

        this.db
          .prepare(
            `DELETE FROM library_bookmarks
             WHERE account_scope = ? AND directory_id = ? AND post_row_id = ?`,
          )
          .run(params.accountScope, params.directoryId, params.postRowId);
        this.collectionsStore.syncPostBookmarkDeleteInTx(
          params.accountScope,
          params.directoryId,
          params.postRowId,
        );
        if (!inOuterTransaction) this.db.exec('COMMIT');
      } catch (err) {
        if (!inOuterTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
      return { ok: true, bookmarked: false };
    }

    if (!inOuterTransaction) this.db.exec('BEGIN');
    try {
      const post = this.getPostById(params.accountScope, params.postRowId);
      if (!post) {
        if (!inOuterTransaction) this.db.exec('ROLLBACK');
        return {
          ok: false,
          bookmarked: false,
          reason: 'POST_NOT_FOUND',
          message: '本地索引中未找到该贴文，请刷新子表后重试',
        };
      }
      if (post.directoryId !== params.directoryId) {
        if (!inOuterTransaction) this.db.exec('ROLLBACK');
        return {
          ok: false,
          bookmarked: false,
          reason: 'DIRECTORY_MISMATCH',
          message: '该贴文不属于当前目录，禁止跨目录收藏',
        };
      }
      if (!isReliablyIdentifiablePost(post)) {
        if (!inOuterTransaction) this.db.exec('ROLLBACK');
        const isDup = post.matchStatus === 'ambiguous_duplicate';
        return {
          ok: false,
          bookmarked: false,
          reason: isDup ? 'AMBIGUOUS_DUPLICATE' : 'UNRELIABLE_IDENTITY',
          message: isDup
            ? '该行存在重复贴文 ID，为避免刷新或换序后收藏错位，暂不支持直接收藏'
            : '该贴文缺少唯一可靠的贴文 ID，为避免插行或换序后收藏错贴，暂不支持直接收藏',
        };
      }

      const now = Date.now();
      const snapshotLabel =
        `${post.postId} ${(post.contentTextZh || post.contentText).slice(0, 40)}`.trim();
      this.db
        .prepare(
          `INSERT INTO library_bookmarks (
            account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
            resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          ON CONFLICT(account_scope, post_row_id) DO UPDATE SET
            page_id = excluded.page_id,
            sub_binding_signature = excluded.sub_binding_signature,
            resolved_identity_key = excluded.resolved_identity_key,
            last_known_row_number = excluded.last_known_row_number,
            snapshot_label = excluded.snapshot_label,
            status = 'active',
            note = CASE WHEN length(excluded.note) > 0 THEN excluded.note ELSE library_bookmarks.note END`,
        )
        .run(
          params.accountScope,
          params.directoryId,
          params.postRowId,
          post.pageId,
          post.subBindingSignature,
          post.canonicalPostKey,
          post.sheetRowNumber,
          snapshotLabel,
          params.note ?? '',
          now,
        );
      this.collectionsStore.syncPostBookmarkUpsertInTx({
        accountScope: params.accountScope,
        directoryId: params.directoryId,
        post,
        ...(params.note !== undefined ? { note: params.note } : {}),
        collectedAtMs: now,
      });
      if (!inOuterTransaction) this.db.exec('COMMIT');
    } catch (err) {
      if (!inOuterTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, bookmarked: true };
  }

  setBookmark(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly postRowId: string;
    readonly bookmarked: boolean;
    readonly note?: string;
  }): boolean {
    return this.setBookmarkDetailed(params).bookmarked;
  }

  listUnresolvedBookmarks(accountScope: string, directoryId: string): UnresolvedBookmarkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT post_row_id, directory_id, page_id, status, last_known_row_number, snapshot_label, note, created_at_ms
         FROM library_bookmarks
         WHERE account_scope = ? AND directory_id = ? AND status != 'active'
         ORDER BY created_at_ms DESC`,
      )
      .all(accountScope, directoryId);
    return rows.map((r) => ({
      postRowId: asStr(r.post_row_id),
      directoryId: asStr(r.directory_id),
      pageId: asStr(r.page_id),
      status: asStr(r.status),
      lastKnownRowNumber: asNullableInt(r.last_known_row_number),
      snapshotLabel: asStr(r.snapshot_label),
      note: asStr(r.note),
      createdAtMs: asInt(r.created_at_ms, 0),
    }));
  }

  batchSetBookmarkDetailed(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly postRowIds: readonly string[];
    readonly bookmarked: boolean;
  }): BatchSetBookmarkDetailedResult {
    this.db.exec('BEGIN');
    try {
      let affected = 0;
      let skippedUnreliableCount = 0;
      let skippedDuplicateCount = 0;
      let skippedMissingCount = 0;
      const skippedIds: string[] = [];
      for (const id of params.postRowIds) {
        const res = this.setBookmarkDetailed(
          {
            accountScope: params.accountScope,
            directoryId: params.directoryId,
            postRowId: id,
            bookmarked: params.bookmarked,
          },
          true,
        );
        if (res.ok) {
          affected += 1;
        } else {
          skippedIds.push(id);
          if (res.reason === 'AMBIGUOUS_DUPLICATE') skippedDuplicateCount += 1;
          else if (res.reason === 'POST_NOT_FOUND') skippedMissingCount += 1;
          else skippedUnreliableCount += 1;
        }
      }
      this.db.exec('COMMIT');
      return {
        affected,
        skippedUnreliableCount,
        skippedDuplicateCount,
        skippedMissingCount,
        skippedIds,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  batchSetBookmark(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly postRowIds: readonly string[];
    readonly bookmarked: boolean;
  }): number {
    return this.batchSetBookmarkDetailed(params).affected;
  }

  recordRecentPageVisit(accountScope: string, directoryId: string, pageId: string): void {
    this.db
      .prepare(
        `INSERT INTO library_recent_pages (account_scope, directory_id, page_id, visited_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(account_scope, directory_id, page_id) DO UPDATE SET visited_at_ms = excluded.visited_at_ms`,
      )
      .run(accountScope, directoryId, pageId, Date.now());
  }

  listRecentPages(accountScope: string, directoryId: string, limit = 5): LibraryPageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT pg.*
         FROM library_recent_pages r
         JOIN library_pages pg ON pg.id = r.page_id AND pg.account_scope = r.account_scope
         WHERE r.account_scope = ? AND r.directory_id = ?
         ORDER BY r.visited_at_ms DESC
         LIMIT ?`,
      )
      .all(accountScope, directoryId, limit);
    return rows.map((r) => this.mapPageRow(r));
  }

  resolveThumbSourceUrl(accountScope: string, kind: 'page' | 'post', id: string): string | null {
    if (kind === 'page') {
      const row = this.db
        .prepare('SELECT avatar_url FROM library_pages WHERE account_scope = ? AND id = ?')
        .get(accountScope, id);
      const url = asStr(row?.avatar_url).trim();
      return /^https?:\/\//i.test(url) ? url : null;
    }
    const row = this.db
      .prepare('SELECT image_url FROM library_posts WHERE account_scope = ? AND id = ?')
      .get(accountScope, id);
    const url = asStr(row?.image_url).trim();
    return /^https?:\/\//i.test(url) ? url : null;
  }

  listDirectoryCandidatesFromHistory(limit = 5): LibraryDirectoryCandidate[] {
    return queryDirectoryCandidatesFromHistory(this.db, limit);
  }

  /**
   * Atomically updates a previously unlinked page's sub-sheet binding after cloud creation &
   * readback-confirmed master cell writeback, advancing `binding_generation` cleanly.
   */
  bindPageSubSheetConfirmed(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly subSheetUrl: string;
    readonly subSheetSpreadsheetId: string;
    readonly subSheetGid: number;
    readonly subSheetTitle: string;
    readonly subBindingSignature: string;
    readonly masterPostCount?: number;
    readonly syncedAtMs?: number;
  }): LibraryPageRecord | null {
    const now = params.syncedAtMs ?? Date.now();
    const nextGen = this.nextBindingGeneration();
    this.db
      .prepare(
        `UPDATE library_pages
         SET sub_sheet_url = ?,
             sub_sheet_spreadsheet_id = ?,
             sub_sheet_gid = ?,
             sub_sheet_title = ?,
             sub_binding_signature = ?,
             binding_generation = ?,
             sub_indexed_state = 'unindexed',
             master_post_count = COALESCE(?, master_post_count),
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        params.subSheetUrl,
        params.subSheetSpreadsheetId,
        params.subSheetGid,
        params.subSheetTitle,
        params.subBindingSignature,
        nextGen,
        params.masterPostCount ?? null,
        now,
        params.accountScope,
        params.pageId,
      );
    return this.getPage(params.accountScope, params.pageId);
  }
}
