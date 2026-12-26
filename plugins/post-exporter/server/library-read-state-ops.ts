import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  PostPlatformSchema,
  type PluginSqliteDatabase,
  type PostPlatform,
} from '../../../src/shared/plugin-sdk.js';
import type { LibraryKind } from '../shared/library-reading-shared.js';
import { recomputeAndPersistPageMedian } from './library-median-helpers.js';
import {
  asInt,
  asNullableInt,
  asStr,
  buildStableUniqueSourceRecordId,
  mapDirectoryRowFromDb,
} from './library-store-schema.js';
import type { LibraryColumnMapping, LibraryDirectoryRecord } from './library-types.js';
import type { PostExporterStore } from './store.js';
import type { ExportJobRecord, StoredPostRecord } from './types.js';

export const InstantCrawlPostInputSchema = z
  .object({
    platform: PostPlatformSchema.default('facebook'),
    postId: z.string().trim().max(200).default(''),
    postUrl: z.string().trim().max(2000).default(''),
    publishedAtIso: z.string().nullable().optional(),
    publishedAtEpochMs: z.number().int().nullable().optional(),
    imageUrls: z.array(z.string()).optional(),
    hostedImageUrl: z.string().nullable().optional(),
    likesCount: z.number().int().nonnegative().nullable().optional(),
    commentsCount: z.number().int().nonnegative().nullable().optional(),
    sharesCount: z.number().int().nonnegative().nullable().optional(),
    viewsCount: z.number().int().nonnegative().nullable().optional(),
    contentText: z.string().optional(),
    contentTextTranslated: z.string().optional(),
    ocrText: z.string().optional(),
    ocrTextTranslated: z.string().optional(),
    audioText: z.string().optional(),
    audioTextTranslated: z.string().optional(),
    postType: z.string().optional(),
    originType: z.string().optional(),
    editedStatus: z.string().optional(),
    authorId: z.string().optional(),
    authorName: z.string().optional(),
    sourceUrl: z.string().optional(),
  })
  .passthrough();

export const SaveInstantCrawlToLibraryBodySchema = z
  .object({
    targetDirectoryId: z.string().trim().min(1).max(120),
    jobId: z.string().trim().min(1).max(120).optional(),
    postKeys: z.array(z.string().trim().min(1).max(300)).max(5000).optional(),
    posts: z.array(InstantCrawlPostInputSchema).max(5000).optional(),
  })
  .strict();

export type InstantCrawlPostInput = z.infer<typeof InstantCrawlPostInputSchema>;

export function upsertDirectoryInDb(
  db: PluginSqliteDatabase,
  input: {
    readonly accountScope: string;
    readonly name: string;
    readonly libraryKind?: LibraryKind;
    readonly spreadsheetUrl: string;
    readonly spreadsheetId: string;
    readonly sheetGid: number | null;
    readonly sheetName: string;
    readonly columnMapping: LibraryColumnMapping;
    readonly setActive?: boolean;
  },
): LibraryDirectoryRecord {
  const now = Date.now();
  const existing = input.spreadsheetId
    ? db
        .prepare(
          `SELECT id FROM library_directories
           WHERE account_scope = ? AND spreadsheet_id = ?
             AND (sheet_gid IS ? OR (sheet_gid IS NULL AND sheet_name = ?))`,
        )
        .get(input.accountScope, input.spreadsheetId, input.sheetGid, input.sheetName)
    : undefined;

  const libraryKind: LibraryKind = input.libraryKind === 'post_list' ? 'post_list' : 'directory';
  const id = existing
    ? asStr(existing.id)
    : `${libraryKind === 'post_list' ? 'postlib' : 'dirlib'}_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
  if (input.setActive !== false) {
    db.prepare('UPDATE library_directories SET is_active = 0 WHERE account_scope = ?').run(
      input.accountScope,
    );
  }

  if (existing) {
    db.prepare(
      `UPDATE library_directories
       SET name = ?, library_kind = ?, spreadsheet_url = ?, sheet_gid = ?, sheet_name = ?,
           column_mapping_json = ?, is_active = CASE WHEN ? = 1 THEN 1 ELSE is_active END,
           updated_at_ms = ?
       WHERE id = ? AND account_scope = ?`,
    ).run(
      input.name,
      libraryKind,
      input.spreadsheetUrl,
      input.sheetGid,
      input.sheetName,
      JSON.stringify(input.columnMapping),
      input.setActive !== false ? 1 : 0,
      now,
      id,
      input.accountScope,
    );
  } else {
    db.prepare(
      `INSERT INTO library_directories (
        id, account_scope, name, library_kind, spreadsheet_url, spreadsheet_id, sheet_gid, sheet_name,
        column_mapping_json, last_synced_at_ms, last_sync_error, is_active, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      id,
      input.accountScope,
      input.name,
      libraryKind,
      input.spreadsheetUrl,
      input.spreadsheetId,
      input.sheetGid,
      input.sheetName,
      JSON.stringify(input.columnMapping),
      input.setActive !== false ? 1 : 0,
      now,
      now,
    );
  }

  const row = db
    .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(input.accountScope, id);
  if (!row) throw Error('DIRECTORY_SAVE_FAILED');
  return mapDirectoryRowFromDb(db, row);
}

export function createPostLibraryInDb(
  db: PluginSqliteDatabase,
  input: {
    readonly accountScope: string;
    readonly name: string;
    readonly spreadsheetUrl?: string;
    readonly spreadsheetId?: string;
    readonly sheetGid?: number | null;
    readonly kind?: LibraryKind;
    readonly setActive?: boolean;
  },
): LibraryDirectoryRecord {
  const now = Date.now();
  const libraryKind: LibraryKind = input.kind === 'directory' ? 'directory' : 'post_list';
  const id = `${libraryKind === 'post_list' ? 'postlib' : 'dirlib'}_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
  const cleanUrl = (input.spreadsheetUrl ?? '').trim();
  const cleanSheetId = (input.spreadsheetId ?? '').trim();

  if (input.setActive !== false) {
    db.prepare('UPDATE library_directories SET is_active = 0 WHERE account_scope = ?').run(
      input.accountScope,
    );
  }

  db.prepare(
    `INSERT INTO library_directories (
      id, account_scope, name, library_kind, spreadsheet_url, spreadsheet_id, sheet_gid, sheet_name,
      column_mapping_json, last_synced_at_ms, last_sync_error, is_active, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '{}', NULL, NULL, ?, ?, ?)`,
  ).run(
    id,
    input.accountScope,
    input.name.trim(),
    libraryKind,
    cleanUrl,
    cleanSheetId,
    input.sheetGid ?? null,
    input.setActive !== false ? 1 : 0,
    now,
    now,
  );

  const row = db
    .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(input.accountScope, id);
  if (!row) throw Error('POST_LIBRARY_CREATE_FAILED');
  return mapDirectoryRowFromDb(db, row);
}

export function setDirectoryKindInDb(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId: string,
  kind: LibraryKind,
): LibraryDirectoryRecord | null {
  db.prepare(
    'UPDATE library_directories SET library_kind = ?, updated_at_ms = ? WHERE account_scope = ? AND id = ?',
  ).run(kind, Date.now(), accountScope, directoryId);
  const row = db
    .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(accountScope, directoryId);
  return row ? mapDirectoryRowFromDb(db, row) : null;
}

export function parseLibrarySpreadsheetTarget(
  rawUrl: string,
  parseSpreadsheetId: (url: string) => string,
): { readonly spreadsheetId: string; readonly sheetGid: number | null } {
  const clean = rawUrl.trim();
  if (!clean) return { spreadsheetId: '', sheetGid: null };
  let spreadsheetId = '';
  try {
    spreadsheetId = parseSpreadsheetId(clean);
  } catch {
    const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(clean);
    spreadsheetId = m?.[1] ?? '';
  }
  let sheetGid: number | null = null;
  const gidMatch = /[#&?]gid=(\d+)/.exec(clean);
  if (gidMatch?.[1]) {
    const g = Number.parseInt(gidMatch[1], 10);
    if (Number.isInteger(g) && g >= 0) sheetGid = g;
  }
  return { spreadsheetId, sheetGid };
}

export type UpdateDirectoryMetadataResult =
  | { readonly ok: true; readonly directory: LibraryDirectoryRecord; readonly linkChanged: boolean }
  | { readonly ok: false; readonly code: 'DIRECTORY_NOT_FOUND' }
  | { readonly ok: false; readonly code: 'DIRECTORY_LINK_CONFLICT'; readonly conflictName: string };

export function updateDirectoryMetadataInDb(
  db: PluginSqliteDatabase,
  input: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly name: string;
    readonly spreadsheetUrl: string;
    readonly spreadsheetId: string;
    readonly sheetGid: number | null;
  },
): UpdateDirectoryMetadataResult {
  const existingRow = db
    .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(input.accountScope, input.directoryId);
  if (!existingRow) {
    return { ok: false, code: 'DIRECTORY_NOT_FOUND' };
  }
  const prevSheetId = asStr(existingRow.spreadsheet_id);
  const prevGid =
    typeof existingRow.sheet_gid === 'number' && Number.isFinite(existingRow.sheet_gid)
      ? existingRow.sheet_gid
      : null;
  const cleanUrl = input.spreadsheetUrl.trim();
  const cleanSheetId = input.spreadsheetId.trim();
  const nextGid = cleanSheetId ? input.sheetGid : null;
  const linkChanged = prevSheetId !== cleanSheetId || prevGid !== nextGid;

  if (cleanSheetId && linkChanged) {
    const conflictRow = db
      .prepare(
        `SELECT id, name FROM library_directories
         WHERE account_scope = ? AND id != ? AND spreadsheet_id = ? AND sheet_gid IS ?
         LIMIT 1`,
      )
      .get(input.accountScope, input.directoryId, cleanSheetId, nextGid);
    if (conflictRow) {
      return {
        ok: false,
        code: 'DIRECTORY_LINK_CONFLICT',
        conflictName: asStr(conflictRow.name) || asStr(conflictRow.id),
      };
    }
  }

  const now = Date.now();
  const nextSheetName = linkChanged ? '' : asStr(existingRow.sheet_name);
  const nextSyncError = linkChanged ? null : (existingRow.last_sync_error ?? null);

  db.prepare(
    `UPDATE library_directories
     SET name = ?, spreadsheet_url = ?, spreadsheet_id = ?, sheet_gid = ?,
         sheet_name = ?, last_sync_error = ?, updated_at_ms = ?
     WHERE account_scope = ? AND id = ?`,
  ).run(
    input.name.trim(),
    cleanUrl,
    cleanSheetId,
    nextGid,
    nextSheetName,
    nextSyncError,
    now,
    input.accountScope,
    input.directoryId,
  );

  const updated = db
    .prepare('SELECT * FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(input.accountScope, input.directoryId);
  if (!updated) {
    return { ok: false, code: 'DIRECTORY_NOT_FOUND' };
  }
  return { ok: true, directory: mapDirectoryRowFromDb(db, updated), linkChanged };
}

export function markPostsReadInDb(
  db: PluginSqliteDatabase,
  params: {
    readonly accountScope: string;
    readonly postIds: readonly string[];
    readonly read: boolean;
    readonly nowMs?: number;
  },
): { readonly ok: true; readonly updatedCount: number } {
  const uniqueInputIds = [...new Set(params.postIds.map((id) => id.trim()).filter(Boolean))].slice(
    0,
    500,
  );
  if (uniqueInputIds.length === 0) {
    return { ok: true, updatedCount: 0 };
  }

  const nowMs = Math.max(1, Math.trunc(params.nowMs ?? Date.now()));
  const checkByIdStmt = db.prepare(
    'SELECT id FROM library_posts WHERE account_scope = ? AND id = ? LIMIT 1',
  );
  const findByPostIdStmt = db.prepare(
    'SELECT id FROM library_posts WHERE account_scope = ? AND post_id = ?',
  );

  const targetIds = new Set<string>();
  for (const rawId of uniqueInputIds) {
    const exactRow = checkByIdStmt.get(params.accountScope, rawId);
    if (exactRow) {
      targetIds.add(rawId);
      continue;
    }
    const matchedRows = findByPostIdStmt.all(params.accountScope, rawId);
    if (matchedRows.length > 0) {
      for (const r of matchedRows) {
        const pid = asStr(r.id);
        if (pid) targetIds.add(pid);
      }
      if (!params.read) targetIds.add(rawId);
    } else {
      targetIds.add(rawId);
    }
  }

  let updatedCount = 0;
  db.exec('BEGIN');
  try {
    if (params.read) {
      const upsertStmt = db.prepare(
        `INSERT INTO library_post_read_state (account_scope, post_id, read_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(account_scope, post_id) DO UPDATE SET read_at_ms = excluded.read_at_ms`,
      );
      for (const postId of targetIds) {
        const res = upsertStmt.run(params.accountScope, postId, nowMs);
        updatedCount += Number(res.changes ?? 1) > 0 ? 1 : 0;
      }
    } else {
      const deleteStmt = db.prepare(
        'DELETE FROM library_post_read_state WHERE account_scope = ? AND post_id = ?',
      );
      for (const postId of targetIds) {
        const res = deleteStmt.run(params.accountScope, postId);
        updatedCount += Number(res.changes ?? 0);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { ok: true, updatedCount };
}

export function listInstantCrawlPosts(
  legacyStore: PostExporterStore,
  options?: { readonly jobId?: string; readonly limit?: number },
): {
  readonly ok: true;
  readonly jobs: readonly ExportJobRecord[];
  readonly posts: readonly StoredPostRecord[];
  readonly totalCount: number;
} {
  const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 120)));
  const allJobs = legacyStore.listJobsWithRetryState(50);
  const quickJobs = allJobs
    .filter((j) => (j.taskKind ?? 'quick-export') === 'quick-export')
    .slice(0, 25);

  const requestedJobId = options?.jobId?.trim();
  if (requestedJobId) {
    const posts = legacyStore.listPosts({ jobId: requestedJobId, limit });
    const totalCount = legacyStore.countPosts({ jobId: requestedJobId });
    return {
      ok: true,
      jobs: quickJobs,
      posts,
      totalCount,
    };
  }

  const jobKindById = new Map<string, string>();
  for (const j of allJobs) {
    jobKindById.set(j.id, j.taskKind ?? 'quick-export');
  }
  const allPosts = legacyStore.listPosts({ limit: Math.min(2000, Math.max(limit * 4, 400)) });
  const quickPosts = allPosts.filter((p) => {
    const kind = jobKindById.get(p.jobId);
    return !kind || kind === 'quick-export';
  });
  return {
    ok: true,
    jobs: quickJobs,
    posts: quickPosts.slice(0, limit),
    totalCount: quickPosts.length,
  };
}

function buildLocalPageId(
  accountScope: string,
  directoryId: string,
  platform: PostPlatform,
  authorKey: string,
): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0${directoryId}\0${platform}\0${authorKey}`)
    .digest('hex')
    .slice(0, 12);
  return `pg_local_${hash}`;
}

export function saveInstantCrawlToLibraryInDb(
  db: PluginSqliteDatabase,
  legacyStore: PostExporterStore,
  params: {
    readonly accountScope: string;
    readonly targetDirectoryId: string;
    readonly jobId?: string;
    readonly postKeys?: readonly string[];
    readonly posts?: readonly InstantCrawlPostInput[];
  },
):
  | { readonly ok: true; readonly savedCount: number; readonly directoryId: string }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    } {
  const dirRow = db
    .prepare('SELECT id, name FROM library_directories WHERE account_scope = ? AND id = ?')
    .get(params.accountScope, params.targetDirectoryId);
  if (!dirRow) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: '目标贴文库不存在或不属于当前账号',
    };
  }

  let candidatePosts: readonly InstantCrawlPostInput[];
  if (params.posts && params.posts.length > 0) {
    candidatePosts = params.posts;
  } else if (params.jobId?.trim()) {
    candidatePosts = legacyStore.listPosts({ jobId: params.jobId.trim(), limit: 5000 });
  } else {
    candidatePosts = listInstantCrawlPosts(legacyStore, { limit: 500 }).posts;
  }

  const keyFilter =
    params.postKeys && params.postKeys.length > 0
      ? new Set(params.postKeys.map((k) => k.trim()).filter(Boolean))
      : null;

  const selectedPosts = keyFilter
    ? candidatePosts.filter((p) => {
        const pid = (p.postId ?? '').trim();
        return keyFilter.has(`${p.platform}:${pid}`) || (pid.length > 0 && keyFilter.has(pid));
      })
    : candidatePosts;

  if (selectedPosts.length === 0) {
    return { ok: true, savedCount: 0, directoryId: params.targetDirectoryId };
  }

  const now = Date.now();
  const touchedPageIds = new Set<string>();
  let savedCount = 0;

  db.exec('BEGIN');
  try {
    const maxRowRes = db
      .prepare(
        'SELECT COALESCE(MAX(sheet_row_number), 1) AS max_row FROM library_posts WHERE account_scope = ? AND directory_id = ?',
      )
      .get(params.accountScope, params.targetDirectoryId);
    let nextRowNum = Math.max(2, asInt(maxRowRes?.max_row, 1) + 1);

    const ensureLocalPageStmt = db.prepare(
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
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, '',
        '', NULL, '', '',
        '', '', NULL, '本地贴文库',
        'local_instant', 1,
        '', '', '', '', NULL, '',
        '', ?, ?,
        ?, NULL, 'indexed',
        0, 0, 0,
        NULL, NULL,
        0, 0, NULL, 0, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        sub_indexed_state = 'indexed',
        updated_at_ms = excluded.updated_at_ms`,
    );

    const existingPostRowStmt = db.prepare(
      'SELECT sheet_row_number FROM library_posts WHERE account_scope = ? AND id = ? LIMIT 1',
    );

    const upsertPostStmt = db.prepare(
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
        ?, ?, ?, ?, '', NULL, '本地贴文库',
        'local_instant', ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, '', '',
        ?, ?, 0, 1, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        post_url = CASE WHEN length(excluded.post_url) > 0 THEN excluded.post_url ELSE library_posts.post_url END,
        published_at_text = CASE WHEN length(excluded.published_at_text) > 0 THEN excluded.published_at_text ELSE library_posts.published_at_text END,
        published_at_epoch_ms = COALESCE(excluded.published_at_epoch_ms, library_posts.published_at_epoch_ms),
        image_url = CASE WHEN length(excluded.image_url) > 0 THEN excluded.image_url ELSE library_posts.image_url END,
        likes_count = COALESCE(excluded.likes_count, library_posts.likes_count),
        comments_count = COALESCE(excluded.comments_count, library_posts.comments_count),
        shares_count = COALESCE(excluded.shares_count, library_posts.shares_count),
        views_count = COALESCE(excluded.views_count, library_posts.views_count),
        content_text = CASE WHEN length(excluded.content_text) > 0 THEN excluded.content_text ELSE library_posts.content_text END,
        content_text_zh = CASE WHEN length(trim(excluded.content_text_zh)) > 0 THEN excluded.content_text_zh ELSE library_posts.content_text_zh END,
        ocr_text = CASE WHEN length(trim(excluded.ocr_text)) > 0 THEN excluded.ocr_text ELSE library_posts.ocr_text END,
        ocr_text_zh = CASE WHEN length(trim(excluded.ocr_text_zh)) > 0 THEN excluded.ocr_text_zh ELSE library_posts.ocr_text_zh END,
        audio_text = CASE WHEN length(trim(excluded.audio_text)) > 0 THEN excluded.audio_text ELSE library_posts.audio_text END,
        audio_text_zh = CASE WHEN length(trim(excluded.audio_text_zh)) > 0 THEN excluded.audio_text_zh ELSE library_posts.audio_text_zh END,
        audio_state = excluded.audio_state,
        has_zh_copy = CASE WHEN excluded.has_zh_copy = 1 THEN 1 ELSE library_posts.has_zh_copy END,
        updated_at_ms = excluded.updated_at_ms`,
    );

    const deleteFtsStmt = db.prepare(
      'DELETE FROM library_posts_fts WHERE row_id = ? AND account_scope = ?',
    );
    const insertFtsStmt = db.prepare(
      `INSERT INTO library_posts_fts (
        row_id, account_scope, directory_id, page_id, page_name, post_id,
        content_text, content_text_zh, ocr_text_zh, audio_text_zh, topic_category
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
    );

    for (const p of selectedPosts) {
      const platform: PostPlatform = p.platform;
      const authorId = (p.authorId ?? '').trim();
      const authorName = (p.authorName ?? '').trim();
      const authorKey = authorId || authorName || 'instant_capture';
      const pageId = buildLocalPageId(
        params.accountScope,
        params.targetDirectoryId,
        platform,
        authorKey,
      );
      const pageName = authorName || authorId || '即时采集';
      const pageUrl = (p.sourceUrl ?? '').trim();

      ensureLocalPageStmt.run(
        pageId,
        params.accountScope,
        params.targetDirectoryId,
        1,
        platform,
        pageName,
        pageName,
        pageUrl,
        `${platform}:${authorKey}`,
        now,
        now,
        now,
        now,
      );
      touchedPageIds.add(pageId);

      const exactId = (p.postId ?? '').trim();
      const cleanUrl = (p.postUrl ?? '').trim().replace(/\/+$/, '');
      const contentText = p.contentText ?? '';
      const contentTextZh = p.contentTextTranslated ?? '';
      const ocrText = p.ocrText ?? '';
      const ocrTextZh = p.ocrTextTranslated ?? '';
      const audioText = p.audioText ?? '';
      const audioTextZh = p.audioTextTranslated ?? '';
      const imageUrl = (p.hostedImageUrl ?? '').trim() || (p.imageUrls?.[0] ?? '').trim();
      const publishedAtEpochMs = asNullableInt(p.publishedAtEpochMs);
      const publishedAtText =
        (p.publishedAtIso ?? '').trim() ||
        (publishedAtEpochMs !== null
          ? new Date(publishedAtEpochMs).toISOString().slice(0, 10)
          : '');

      const fpHash = createHash('sha1')
        .update(`${platform}\0${exactId}\0${cleanUrl}\0${contentText.slice(0, 120)}`)
        .digest('hex')
        .slice(0, 16);

      let sourceRecordId: string;
      let canonicalPostKey: string;
      let identityKind: 'exact_id' | 'url_candidate' | 'row_only';
      let matchStatus: 'unique' | 'unreliable_no_id';

      if (exactId) {
        identityKind = 'exact_id';
        matchStatus = 'unique';
        canonicalPostKey = `pid:${platform}:${exactId}`;
        sourceRecordId = buildStableUniqueSourceRecordId({
          accountScope: params.accountScope,
          pageId,
          subBindingSignature: 'local_instant',
          platform,
          exactPostId: exactId,
        });
      } else if (cleanUrl) {
        identityKind = 'url_candidate';
        matchStatus = 'unreliable_no_id';
        canonicalPostKey = `url:${platform}:${cleanUrl}`;
        sourceRecordId = `cand_${createHash('sha1')
          .update(`${params.accountScope}\0${pageId}\0local_instant\0${canonicalPostKey}`)
          .digest('hex')
          .slice(0, 16)}`;
      } else {
        identityKind = 'row_only';
        matchStatus = 'unreliable_no_id';
        canonicalPostKey = `row:${nextRowNum}:${fpHash}`;
        sourceRecordId = `anon_${fpHash}`;
      }

      const existingPost = existingPostRowStmt.get(params.accountScope, sourceRecordId);
      const rowNumber = existingPost
        ? asInt(existingPost.sheet_row_number, nextRowNum)
        : nextRowNum;
      if (!existingPost) nextRowNum += 1;

      const postType = p.postType ?? '';
      const isVideo =
        postType === '视频' || postType === '短视频' || postType === 'video' || postType === 'reel';
      const audioState = audioTextZh.trim() ? 'ready' : isVideo ? 'missing' : 'not_applicable';
      const hasZhCopy = contentTextZh.trim().length > 0 ? 1 : 0;

      upsertPostStmt.run(
        sourceRecordId,
        params.accountScope,
        params.targetDirectoryId,
        pageId,
        rowNumber,
        platform,
        exactId,
        canonicalPostKey,
        identityKind,
        matchStatus,
        p.postUrl ?? '',
        publishedAtText,
        publishedAtEpochMs,
        imageUrl,
        asNullableInt(p.likesCount),
        asNullableInt(p.commentsCount),
        asNullableInt(p.sharesCount),
        asNullableInt(p.viewsCount),
        contentText,
        contentTextZh,
        ocrText,
        ocrTextZh,
        audioText,
        audioTextZh,
        postType,
        p.originType ?? '',
        p.editedStatus ?? '',
        authorId,
        audioState,
        hasZhCopy,
        fpHash,
        now,
      );

      deleteFtsStmt.run(sourceRecordId, params.accountScope);
      insertFtsStmt.run(
        sourceRecordId,
        params.accountScope,
        params.targetDirectoryId,
        pageId,
        pageName,
        exactId,
        contentText,
        contentTextZh,
        ocrTextZh,
        audioTextZh,
      );
      savedCount += 1;
    }

    const updatePageStatsStmt = db.prepare(
      `UPDATE library_pages
       SET cached_post_count = ?,
           cached_unique_post_count = ?,
           latest_post_published_at_ms = ?,
           latest_post_published_at_iso = ?,
           missing_audio_count = ?,
           missing_zh_count = ?,
           updated_at_ms = ?
       WHERE account_scope = ? AND id = ?`,
    );
    const readPageAggStmt = db.prepare(
      `SELECT COUNT(*) AS cnt,
              COUNT(DISTINCT canonical_post_key) AS uniq_cnt,
              MAX(published_at_epoch_ms) AS max_pub_ms,
              SUM(CASE WHEN audio_state = 'missing' THEN 1 ELSE 0 END) AS missing_audio,
              SUM(CASE WHEN length(trim(content_text)) > 0 AND length(trim(content_text_zh)) = 0 THEN 1 ELSE 0 END) AS missing_zh
       FROM library_posts
       WHERE account_scope = ? AND page_id = ?`,
    );

    for (const pageId of touchedPageIds) {
      const agg = readPageAggStmt.get(params.accountScope, pageId);
      const maxPubMs = asNullableInt(agg?.max_pub_ms);
      const maxPubIso = maxPubMs !== null ? new Date(maxPubMs).toISOString().slice(0, 10) : null;
      updatePageStatsStmt.run(
        asInt(agg?.cnt, 0),
        asInt(agg?.uniq_cnt, 0),
        maxPubMs,
        maxPubIso,
        asInt(agg?.missing_audio, 0),
        asInt(agg?.missing_zh, 0),
        now,
        params.accountScope,
        pageId,
      );
      recomputeAndPersistPageMedian(db, params.accountScope, pageId);
    }

    db.prepare(
      'UPDATE library_directories SET updated_at_ms = ? WHERE account_scope = ? AND id = ?',
    ).run(now, params.accountScope, params.targetDirectoryId);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { ok: true, savedCount, directoryId: params.targetDirectoryId };
}
