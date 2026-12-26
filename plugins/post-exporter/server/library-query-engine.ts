import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
  classifyPostSearchBuckets,
  escapeSqlLikeLiteral,
  evaluatePostSearchHit,
  isSinglePageNumericRowQuery,
  matchesSearchFieldScope,
  resolveLocalCalendarDateRangeMs,
  unicodeCodePointLength,
  type LibraryDatePreset,
  type LibraryFollowCoverage,
  type LibraryPostsQuickFilter,
  type LibraryPostsSort,
  type LibraryReadStateFilter,
  type LibrarySearchField,
  type LibrarySearchFieldCounts,
} from '../shared/library-reading-shared.js';
import { ensureMissingPageMediansForScope } from './library-median-helpers.js';
import {
  HIGH_LIKES_THRESHOLD,
  asInt,
  asPlatform,
  asStr,
  mapPostRow,
} from './library-store-schema.js';
import type { UnmatchedGroupResultItem } from '../shared/library-quick-import-shared.js';
import type {
  LibraryPostLocateResult,
  LibraryPostProjection,
  LibraryPostRecord,
  LibraryPostsFacets,
  LibraryPostsQueryFilter,
  LibraryPostsQueryResult,
} from './library-types.js';

const COMPACT_TEXT_MAX_CHARS = 280;

function hasNonEmptyPostCopy(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== '/';
}

function truncateCompactTextField(
  raw: string,
  maxChars = COMPACT_TEXT_MAX_CHARS,
): { readonly value: string; readonly truncated: boolean } {
  if (raw.length <= maxChars) {
    return { value: raw, truncated: false };
  }
  let end = maxChars;
  if (end > 0 && end < raw.length) {
    const code = raw.charCodeAt(end);
    if (code >= 0xdc00 && code <= 0xdfff) {
      end -= 1;
    }
  }
  return {
    value: raw.slice(0, end),
    truncated: true,
  };
}

function projectPostRecord(
  post: LibraryPostRecord,
  projection: LibraryPostProjection,
): LibraryPostRecord {
  if (projection !== 'compact') {
    return post;
  }
  const contentText = truncateCompactTextField(post.contentText);
  const contentTextZh = truncateCompactTextField(post.contentTextZh);
  const ocrText = truncateCompactTextField(post.ocrText);
  const ocrTextZh = truncateCompactTextField(post.ocrTextZh);
  const audioText = truncateCompactTextField(post.audioText);
  const audioTextZh = truncateCompactTextField(post.audioTextZh);
  const hasFullTextTruncated =
    contentText.truncated ||
    contentTextZh.truncated ||
    ocrText.truncated ||
    ocrTextZh.truncated ||
    audioText.truncated ||
    audioTextZh.truncated;

  return {
    ...post,
    contentText: contentText.value,
    contentTextZh: contentTextZh.value,
    ocrText: ocrText.value,
    ocrTextZh: ocrTextZh.value,
    audioText: audioText.value,
    audioTextZh: audioTextZh.value,
    hasAudioText: hasNonEmptyPostCopy(post.audioText) || hasNonEmptyPostCopy(post.audioTextZh),
    hasOcrText: hasNonEmptyPostCopy(post.ocrText) || hasNonEmptyPostCopy(post.ocrTextZh),
    hasFullTextTruncated,
  };
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function sortIdsByRandomSeed(ids: readonly string[], seedRaw?: string): string[] {
  const seed = (seedRaw ?? '').trim() || 'default';
  const keyed = ids.map((id) => ({ id, h: fnv1a32(`${seed}\0${id}`) }));
  keyed.sort((a, b) => (a.h !== b.h ? a.h - b.h : a.id.localeCompare(b.id)));
  return keyed.map((k) => k.id);
}

function buildDeterministicOrderBy(sort: LibraryPostsSort): string {
  switch (sort) {
    case 'unread_first':
      return 'CASE WHEN rs.post_id IS NULL THEN 0 ELSE 1 END ASC, CASE WHEN pg.median_likes_sample_count >= 3 AND pg.median_likes IS NOT NULL AND pg.median_likes > 0 AND p.likes_count IS NOT NULL THEN 0 ELSE 1 END ASC, CASE WHEN pg.median_likes_sample_count >= 3 AND pg.median_likes IS NOT NULL AND pg.median_likes > 0 AND p.likes_count IS NOT NULL THEN (CAST(p.likes_count AS REAL) / pg.median_likes) ELSE -1 END DESC, CASE WHEN p.likes_count IS NULL THEN 1 ELSE 0 END ASC, p.likes_count DESC, CASE WHEN p.published_at_epoch_ms IS NULL THEN 1 ELSE 0 END ASC, p.published_at_epoch_ms DESC, p.sheet_row_number DESC, p.id ASC';
    case 'random':
      return 'p.id ASC';
    case 'viral_desc':
      return 'CASE WHEN pg.median_likes_sample_count >= 3 AND pg.median_likes IS NOT NULL AND pg.median_likes > 0 AND p.likes_count IS NOT NULL THEN 0 ELSE 1 END ASC, CASE WHEN pg.median_likes_sample_count >= 3 AND pg.median_likes IS NOT NULL AND pg.median_likes > 0 AND p.likes_count IS NOT NULL THEN (CAST(p.likes_count AS REAL) / pg.median_likes) ELSE -1 END DESC, CASE WHEN p.likes_count IS NULL THEN 1 ELSE 0 END ASC, p.likes_count DESC, CASE WHEN p.published_at_epoch_ms IS NULL THEN 1 ELSE 0 END ASC, p.published_at_epoch_ms DESC, p.sheet_row_number DESC, p.id ASC';
    case 'likes_desc':
      return 'CASE WHEN p.likes_count IS NULL THEN 1 ELSE 0 END ASC, p.likes_count DESC, CASE WHEN p.published_at_epoch_ms IS NULL THEN 1 ELSE 0 END ASC, p.published_at_epoch_ms DESC, p.sheet_row_number DESC, p.id ASC';
    case 'comments_desc':
      return 'CASE WHEN p.comments_count IS NULL THEN 1 ELSE 0 END ASC, p.comments_count DESC, CASE WHEN p.published_at_epoch_ms IS NULL THEN 1 ELSE 0 END ASC, p.published_at_epoch_ms DESC, p.sheet_row_number DESC, p.id ASC';
    case 'row_asc':
      return 'p.sheet_row_number ASC, p.id ASC';
    case 'row_desc':
      return 'p.sheet_row_number DESC, p.id ASC';
    case 'published_desc':
    default:
      return 'CASE WHEN p.published_at_epoch_ms IS NULL THEN 1 ELSE 0 END ASC, p.published_at_epoch_ms DESC, p.sheet_row_number DESC, p.id ASC';
  }
}

function matchesReadState(post: LibraryPostRecord, readState: LibraryReadStateFilter): boolean {
  if (readState === 'unread') return !post.isRead;
  if (readState === 'read') return Boolean(post.isRead);
  return true;
}

function buildReadStateSqlClause(readState: LibraryReadStateFilter): string | null {
  if (readState === 'unread') return 'rs.post_id IS NULL';
  if (readState === 'read') return 'rs.post_id IS NOT NULL';
  return null;
}

function matchesQuickFilter(post: LibraryPostRecord, filter: LibraryPostsQuickFilter): boolean {
  switch (filter) {
    case 'missing_audio':
      return post.audioState === 'missing';
    case 'missing_zh':
      return post.contentText.trim().length > 0 && post.contentTextZh.trim().length === 0;
    case 'high_likes_zh':
      return post.likesCount !== null && post.likesCount >= HIGH_LIKES_THRESHOLD && post.hasZhCopy;
    case 'bookmarked':
      return post.bookmarked;
    case 'duplicate':
      return post.isDuplicateRow;
    case 'all':
    default:
      return true;
  }
}

function buildQuickFilterSqlClause(filter: LibraryPostsQuickFilter): string | null {
  switch (filter) {
    case 'missing_audio':
      return `p.audio_state = 'missing'`;
    case 'missing_zh':
      return "length(trim(coalesce(p.content_text, ''))) > 0 AND length(trim(coalesce(p.content_text_zh, ''))) = 0";
    case 'high_likes_zh':
      return `p.likes_count IS NOT NULL AND p.likes_count >= ${HIGH_LIKES_THRESHOLD} AND p.has_zh_copy = 1`;
    case 'bookmarked':
      return 'bm.post_row_id IS NOT NULL';
    case 'duplicate':
      return 'p.is_duplicate_row = 1';
    case 'all':
    default:
      return null;
  }
}

const MAX_LIBRARY_IDS_FILTER = 200;

function normalizeLibraryIdsFilter(libraryIds: readonly string[] | undefined): {
  readonly provided: boolean;
  readonly ids: readonly string[];
} {
  if (libraryIds === undefined) return { provided: false, ids: [] };
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const raw of libraryIds) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniq.push(trimmed);
    if (uniq.length >= MAX_LIBRARY_IDS_FILTER) break;
  }
  return { provided: true, ids: uniq };
}

function queryFollowCoverageSafe(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId: string,
  libraryIds?: readonly string[],
): LibraryFollowCoverage {
  try {
    const dirClauses = ['fp.account_scope = ?'];
    const params: (string | number)[] = [accountScope];
    const libFilter = normalizeLibraryIdsFilter(libraryIds);
    if (directoryId !== 'all') {
      dirClauses.push('fp.directory_id = ?');
      params.push(directoryId);
    } else if (libFilter.provided) {
      if (libFilter.ids.length === 0) return EMPTY_FOLLOW_COVERAGE;
      dirClauses.push(`fp.directory_id IN (${libFilter.ids.map(() => '?').join(', ')})`);
      params.push(...libFilter.ids);
    }
    const row = db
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
         WHERE ${dirClauses.join(' AND ')}`,
      )
      .get(...params);
    if (!row) return EMPTY_FOLLOW_COVERAGE;
    return {
      followedTotal: asInt(row.followed_total, 0),
      followedIndexed: asInt(row.followed_indexed, 0),
      followedUnindexed: asInt(row.followed_unindexed, 0),
      followedUnlinked: asInt(row.followed_unlinked, 0),
    };
  } catch {
    return EMPTY_FOLLOW_COVERAGE;
  }
}

function listFollowedPageIdSetSafe(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId: string,
  libraryIds?: readonly string[],
): Set<string> {
  try {
    const clauses = ['account_scope = ?'];
    const params: (string | number)[] = [accountScope];
    const libFilter = normalizeLibraryIdsFilter(libraryIds);
    if (directoryId !== 'all') {
      clauses.push('directory_id = ?');
      params.push(directoryId);
    } else if (libFilter.provided) {
      if (libFilter.ids.length === 0) return new Set();
      clauses.push(`directory_id IN (${libFilter.ids.map(() => '?').join(', ')})`);
      params.push(...libFilter.ids);
    }
    const rows = db
      .prepare(`SELECT page_id FROM library_followed_pages WHERE ${clauses.join(' AND ')}`)
      .all(...params);
    return new Set(rows.map((r) => asStr(r.page_id)).filter(Boolean));
  } catch {
    return new Set();
  }
}

function queryUnmatchedGroupResultsSafe(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId: string,
  groupJobId: string,
): UnmatchedGroupResultItem[] {
  try {
    const tbl = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_quick_import_results'",
      )
      .get();
    if (!tbl) return [];
    const rows = db
      .prepare(
        `SELECT qir.page_id, qir.sub_binding_signature, qir.post_id, qir.execution_batch_id,
                pg.page_name, pg.page_name_zh, pg.platform,
                pg.sub_binding_signature AS live_sub_binding_signature,
                pg.sub_indexed_state
         FROM library_quick_import_results qir
         LEFT JOIN library_pages pg
           ON pg.id = qir.page_id
          AND pg.account_scope = qir.account_scope
          AND pg.directory_id = qir.directory_id
         WHERE qir.job_id = ?
           AND qir.account_scope = ?
           AND qir.directory_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM library_posts p
             WHERE p.account_scope = qir.account_scope
               AND p.directory_id = qir.directory_id
               AND p.page_id = qir.page_id
               AND p.sub_binding_signature = qir.sub_binding_signature
               AND p.post_id = qir.post_id
           )
         ORDER BY qir.sort_order ASC, qir.confirmed_at_ms ASC`,
      )
      .all(groupJobId, accountScope, directoryId);
    return rows.map((r) => {
      const liveSig = asStr(r.live_sub_binding_signature);
      const qirSig = asStr(r.sub_binding_signature);
      const indexedState = asStr(r.sub_indexed_state);
      const reason: UnmatchedGroupResultItem['reason'] =
        liveSig && liveSig !== qirSig
          ? 'binding_drifted'
          : indexedState && indexedState !== 'indexed'
            ? 'mirror_not_synced'
            : 'post_missing';
      return {
        pageId: asStr(r.page_id),
        pageName: asStr(r.page_name) || asStr(r.page_name_zh) || asStr(r.page_id),
        platform: asPlatform(r.platform),
        postId: asStr(r.post_id),
        subBindingSignature: qirSig,
        executionBatchId: asStr(r.execution_batch_id),
        reason,
      };
    });
  } catch {
    return [];
  }
}

function hasQuickImportResultsForJobSafe(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId: string,
  groupJobId: string,
): boolean {
  try {
    const tbl = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_quick_import_results'",
      )
      .get();
    if (!tbl) return false;
    const row = db
      .prepare(
        `SELECT 1 AS found FROM library_quick_import_results
         WHERE job_id = ? AND account_scope = ? AND directory_id = ?
         LIMIT 1`,
      )
      .get(groupJobId, accountScope, directoryId);
    return Boolean(row);
  } catch {
    return false;
  }
}

interface StructuralWhereResult {
  readonly whereClauses: string[];
  readonly params: (string | number)[];
  readonly impossibleEmpty: boolean;
}

function buildStructuralWhere(
  filter: LibraryPostsQueryFilter,
  nowMs: number,
  followedSet: ReadonlySet<string>,
  db?: PluginSqliteDatabase,
): StructuralWhereResult {
  const whereClauses: string[] = ['p.account_scope = ?'];
  const params: (string | number)[] = [filter.accountScope];

  if (filter.directoryId !== 'all') {
    whereClauses.push('p.directory_id = ?');
    params.push(filter.directoryId);
  }
  const libFilter = normalizeLibraryIdsFilter(filter.libraryIds);
  if (libFilter.provided) {
    if (libFilter.ids.length === 0) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    whereClauses.push(`p.directory_id IN (${libFilter.ids.map(() => '?').join(', ')})`);
    params.push(...libFilter.ids);
  }

  if (filter.pageId) {
    whereClauses.push('p.page_id = ?');
    params.push(filter.pageId);
  } else if (filter.pageIds && filter.pageIds.length > 0) {
    const uniqPages = [...new Set(filter.pageIds.map((v) => v.trim()).filter(Boolean))];
    if (uniqPages.length === 0) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    const placeholders = uniqPages.map(() => '?').join(', ');
    whereClauses.push(`p.page_id IN (${placeholders})`);
    params.push(...uniqPages);
  }

  if (filter.platform && !filter.pageId) {
    whereClauses.push('p.platform = ?');
    params.push(filter.platform);
  }

  if (filter.followedOnly && !filter.pageId) {
    if (followedSet.size === 0) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    const fIds = [...followedSet];
    const placeholders = fIds.map(() => '?').join(', ');
    whereClauses.push(`p.page_id IN (${placeholders})`);
    params.push(...fIds);
  }

  if (filter.postIds !== undefined) {
    if (filter.postIds.length === 0) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    const placeholders = filter.postIds.map(() => '?').join(', ');
    whereClauses.push(`p.post_id IN (${placeholders})`);
    params.push(...filter.postIds);
  }

  if (filter.groupJobId !== undefined) {
    const gid = filter.groupJobId.trim();
    if (
      !gid ||
      !db ||
      !hasQuickImportResultsForJobSafe(db, filter.accountScope, filter.directoryId, gid)
    ) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    whereClauses.push(
      `EXISTS (
        SELECT 1 FROM library_quick_import_results qir
        WHERE qir.job_id = ?
          AND qir.account_scope = p.account_scope
          AND qir.directory_id = p.directory_id
          AND qir.page_id = p.page_id
          AND qir.sub_binding_signature = p.sub_binding_signature
          AND qir.post_id = p.post_id
      )`,
    );
    params.push(gid);
  }

  const datePreset: LibraryDatePreset = filter.datePreset ?? 'all';
  const dateRange = resolveLocalCalendarDateRangeMs(
    datePreset,
    filter.dateFromYmd ?? '',
    filter.dateToYmd ?? '',
    nowMs,
  );
  if (dateRange.active) {
    if (
      dateRange.startMs !== null &&
      dateRange.endMs !== null &&
      dateRange.startMs > dateRange.endMs
    ) {
      return { whereClauses, params, impossibleEmpty: true };
    }
    whereClauses.push('p.published_at_epoch_ms IS NOT NULL');
    if (dateRange.startMs !== null) {
      whereClauses.push('p.published_at_epoch_ms >= ?');
      params.push(dateRange.startMs);
    }
    if (dateRange.endMs !== null) {
      whereClauses.push('p.published_at_epoch_ms <= ?');
      params.push(dateRange.endMs);
    }
  }

  if (
    filter.minLikes !== undefined &&
    filter.minLikes !== null &&
    Number.isFinite(filter.minLikes)
  ) {
    whereClauses.push('p.likes_count IS NOT NULL AND p.likes_count >= ?');
    params.push(Math.max(0, Math.trunc(filter.minLikes)));
  }

  if (
    filter.minComments !== undefined &&
    filter.minComments !== null &&
    Number.isFinite(filter.minComments)
  ) {
    whereClauses.push('p.comments_count IS NOT NULL AND p.comments_count >= ?');
    params.push(Math.max(0, Math.trunc(filter.minComments)));
  }

  if (filter.hasZh) {
    whereClauses.push('p.has_zh_copy = 1');
  }
  if (filter.hasAudioZh) {
    whereClauses.push(`length(trim(p.audio_text_zh)) > 0 AND trim(p.audio_text_zh) != '/'`);
  }
  if (filter.hasOcrZh) {
    whereClauses.push(`length(trim(p.ocr_text_zh)) > 0 AND trim(p.ocr_text_zh) != '/'`);
  }

  return { whereClauses, params, impossibleEmpty: false };
}

function buildSearchCandidateSql(
  query: string,
  accountScope: string,
  directoryId: string,
  hasPageScope: boolean,
  searchField: LibrarySearchField,
): {
  readonly queryMode: 'fts5' | 'like' | 'row_exact';
  readonly clause: string;
  readonly params: (string | number)[];
  readonly fallbackClause: string;
  readonly fallbackParams: (string | number)[];
} {
  const escapedLike = `%${escapeSqlLikeLiteral(query)}%`;
  const likeParts: string[] = [
    `p.content_text_zh LIKE ? ESCAPE '\\'`,
    `p.content_text LIKE ? ESCAPE '\\'`,
    `p.audio_text_zh LIKE ? ESCAPE '\\'`,
    `p.ocr_text_zh LIKE ? ESCAPE '\\'`,
    `p.post_id LIKE ? ESCAPE '\\'`,
    `pg.page_name LIKE ? ESCAPE '\\'`,
    `pg.page_name_zh LIKE ? ESCAPE '\\'`,
  ];
  const likeParams: (string | number)[] = [
    escapedLike,
    escapedLike,
    escapedLike,
    escapedLike,
    escapedLike,
    escapedLike,
    escapedLike,
  ];

  const rowExact = isSinglePageNumericRowQuery(query, hasPageScope, searchField);
  if (rowExact !== null) {
    const clause = `(p.sheet_row_number = ? OR ${likeParts.join(' OR ')})`;
    const params = [rowExact, ...likeParams];
    return {
      queryMode: 'row_exact',
      clause,
      params,
      fallbackClause: clause,
      fallbackParams: params,
    };
  }

  const fallbackClause = `(${likeParts.join(' OR ')})`;
  if (unicodeCodePointLength(query) >= 3) {
    const ftsQuery = `"${query.replace(/"/g, '""')}"`;
    const isAllDirs = directoryId === 'all';
    const ftsSubWhere = isAllDirs
      ? 'WHERE account_scope = ? AND library_posts_fts MATCH ?'
      : 'WHERE account_scope = ? AND directory_id = ? AND library_posts_fts MATCH ?';
    const ftsClause = `(
      p.id IN (
        SELECT row_id FROM library_posts_fts
        ${ftsSubWhere}
      )
      OR p.post_id LIKE ? ESCAPE '\\'
      OR pg.page_name LIKE ? ESCAPE '\\'
      OR pg.page_name_zh LIKE ? ESCAPE '\\'
    )`;
    const ftsParams: (string | number)[] = isAllDirs
      ? [accountScope, ftsQuery, escapedLike, escapedLike, escapedLike]
      : [accountScope, directoryId, ftsQuery, escapedLike, escapedLike, escapedLike];
    return {
      queryMode: 'fts5',
      clause: ftsClause,
      params: ftsParams,
      fallbackClause,
      fallbackParams: likeParams,
    };
  }

  return {
    queryMode: 'like',
    clause: fallbackClause,
    params: likeParams,
    fallbackClause,
    fallbackParams: likeParams,
  };
}

const POST_SELECT_SQL = `
  SELECT p.*,
         pg.page_name AS page_name,
         pg.page_name_zh AS page_name_zh,
         pg.avatar_url AS page_avatar_url,
         pg.median_likes AS page_median_likes,
         pg.median_likes_sample_count AS page_median_sample_count,
         d.name AS directory_name,
         d.library_kind AS directory_kind,
         rs.read_at_ms AS read_at_ms,
         CASE WHEN bm.post_row_id IS NOT NULL THEN 1 ELSE 0 END AS bookmarked
  FROM library_posts p
  LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
  LEFT JOIN library_directories d ON d.id = p.directory_id AND d.account_scope = p.account_scope
  LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
  LEFT JOIN library_bookmarks bm
    ON bm.account_scope = p.account_scope
   AND bm.post_row_id = p.id
   AND bm.status = 'active'
`;

const CANDIDATE_ID_SELECT_SQL = `
  SELECT p.id AS id
  FROM library_posts p
  LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
  LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
  LEFT JOIN library_bookmarks bm
    ON bm.account_scope = p.account_scope
   AND bm.post_row_id = p.id
   AND bm.status = 'active'
`;

const CANDIDATE_BATCH_SIZE = 60;

/**
 * Streams candidate rows in bounded SQLite chunks (<= 60 full-text rows per .all() call)
 * using two-phase ID ordering + primary-key chunk fetches so large search hit sets
 * (e.g. 361+ long 6,500-char transcripts) NEVER load all full texts at once and avoid O(N^2) OFFSET re-sorts.
 */
function fetchPostsByIdsChunked(
  db: PluginSqliteDatabase,
  orderedIds: readonly string[],
): Record<string, unknown>[] {
  if (orderedIds.length === 0) return [];
  const out: Record<string, unknown>[] = [];
  let fullChunkStmt: ReturnType<PluginSqliteDatabase['prepare']> | null = null;
  for (let i = 0; i < orderedIds.length; i += CANDIDATE_BATCH_SIZE) {
    const sliceIds = orderedIds.slice(i, i + CANDIDATE_BATCH_SIZE);
    const stmt =
      sliceIds.length === CANDIDATE_BATCH_SIZE
        ? (fullChunkStmt ??= db.prepare(
            `${POST_SELECT_SQL} WHERE p.id IN (${sliceIds.map(() => '?').join(', ')})`,
          ))
        : db.prepare(`${POST_SELECT_SQL} WHERE p.id IN (${sliceIds.map(() => '?').join(', ')})`);
    const batch = stmt.all(...sliceIds);
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of batch) {
      byId.set(asStr(row.id), row);
    }
    for (const id of sliceIds) {
      const row = byId.get(id);
      if (row) out.push(row);
    }
  }
  return out;
}

function forEachSearchCandidateBatched(params: {
  readonly db: PluginSqliteDatabase;
  readonly structuralClauses: readonly string[];
  readonly structuralParams: readonly (string | number)[];
  readonly candidateSpec: ReturnType<typeof buildSearchCandidateSql>;
  readonly orderBy: string;
  readonly isRandomSort?: boolean;
  readonly randomSeed?: string;
  readonly onRow: (row: Record<string, unknown>) => boolean | void;
}): 'fts5' | 'like' | 'row_exact' {
  const {
    db,
    structuralClauses,
    structuralParams,
    candidateSpec,
    orderBy,
    isRandomSort,
    randomSeed,
    onRow,
  } = params;

  const runChunked = (clause: string, extraParams: readonly (string | number)[]): void => {
    const whereSql = [...structuralClauses, clause].join(' AND ');
    const idRows = db
      .prepare(`${CANDIDATE_ID_SELECT_SQL} WHERE ${whereSql} ORDER BY ${orderBy}`)
      .all(...structuralParams, ...extraParams);
    if (idRows.length === 0) return;

    const rawIds: string[] = [];
    for (const r of idRows) {
      const id = asStr(r.id);
      if (id) rawIds.push(id);
    }
    const orderedIds = isRandomSort ? sortIdsByRandomSeed(rawIds, randomSeed) : rawIds;

    let fullChunkStmt: ReturnType<PluginSqliteDatabase['prepare']> | null = null;
    for (let i = 0; i < orderedIds.length; i += CANDIDATE_BATCH_SIZE) {
      const sliceIds = orderedIds.slice(i, i + CANDIDATE_BATCH_SIZE);
      const stmt =
        sliceIds.length === CANDIDATE_BATCH_SIZE
          ? (fullChunkStmt ??= db.prepare(
              `${POST_SELECT_SQL} WHERE p.id IN (${sliceIds.map(() => '?').join(', ')})`,
            ))
          : db.prepare(`${POST_SELECT_SQL} WHERE p.id IN (${sliceIds.map(() => '?').join(', ')})`);
      const batch = stmt.all(...sliceIds);
      const byId = new Map<string, Record<string, unknown>>();
      for (const row of batch) {
        byId.set(asStr(row.id), row);
      }
      for (const id of sliceIds) {
        const row = byId.get(id);
        if (row && onRow(row) === false) return;
      }
    }
  };

  try {
    runChunked(candidateSpec.clause, candidateSpec.params);
    return candidateSpec.queryMode;
  } catch {
    runChunked(candidateSpec.fallbackClause, candidateSpec.fallbackParams);
    return 'like';
  }
}

export function executeLibraryPostsQuery(
  db: PluginSqliteDatabase,
  filter: LibraryPostsQueryFilter,
  nowMs = Date.now(),
): LibraryPostsQueryResult {
  const started = Date.now();
  const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 60)));
  const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
  const sort: LibraryPostsSort = filter.sort ?? 'published_desc';
  const quickFilter: LibraryPostsQuickFilter = filter.filter ?? 'all';
  const readState: LibraryReadStateFilter = filter.readState ?? 'all';
  const searchField: LibrarySearchField = filter.searchField ?? 'all';
  const projection: LibraryPostProjection = filter.projection === 'compact' ? 'compact' : 'full';
  const rawSearch = (filter.search ?? '').trim();
  const hasPageScope = Boolean(filter.pageId);
  const isAllDirs = filter.directoryId === 'all';

  const libFilter = normalizeLibraryIdsFilter(filter.libraryIds);
  const emptyLibScope = libFilter.provided && libFilter.ids.length === 0;

  if (!emptyLibScope) {
    ensureMissingPageMediansForScope(
      db,
      filter.accountScope,
      isAllDirs ? undefined : filter.directoryId,
      filter.pageId,
    );
  }

  let scopeStats: Record<string, unknown> | undefined;
  if (!emptyLibScope) {
    const scopeWhereClauses = ['account_scope = ?'];
    const scopeParams: (string | number)[] = [filter.accountScope];
    if (!isAllDirs) {
      scopeWhereClauses.push('directory_id = ?');
      scopeParams.push(filter.directoryId);
    } else if (libFilter.provided) {
      scopeWhereClauses.push(`directory_id IN (${libFilter.ids.map(() => '?').join(', ')})`);
      scopeParams.push(...libFilter.ids);
    }
    scopeStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total_pages,
           SUM(CASE WHEN length(trim(sub_sheet_spreadsheet_id)) > 0 THEN 1 ELSE 0 END) AS linked_pages,
           SUM(CASE WHEN sub_indexed_state = 'indexed' THEN 1 ELSE 0 END) AS indexed_pages
         FROM library_pages
         WHERE ${scopeWhereClauses.join(' AND ')}`,
      )
      .get(...scopeParams);
  }

  const followCoverage = emptyLibScope
    ? EMPTY_FOLLOW_COVERAGE
    : queryFollowCoverageSafe(
        db,
        filter.accountScope,
        filter.directoryId,
        libFilter.provided ? libFilter.ids : undefined,
      );
  const followedSet = emptyLibScope
    ? new Set<string>()
    : listFollowedPageIdSetSafe(
        db,
        filter.accountScope,
        filter.directoryId,
        libFilter.provided ? libFilter.ids : undefined,
      );

  const emptyResult = (
    queryMode: 'none' | 'fts5' | 'like' | 'row_exact' = 'none',
  ): LibraryPostsQueryResult => ({
    posts: [],
    total: 0,
    offset,
    limit,
    queryMode,
    queryMs: Date.now() - started,
    indexedPageCount: asInt(scopeStats?.indexed_pages, 0),
    totalLinkedPageCount: asInt(scopeStats?.linked_pages, 0),
    totalPageCount: asInt(scopeStats?.total_pages, 0),
    facets: {
      totalAll: 0,
      missingAudio: 0,
      missingZh: 0,
      highLikesZh: 0,
      bookmarked: 0,
      duplicate: 0,
    },
    unreadCount: 0,
    searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
    followCoverage,
  });

  const unmatchedGroupResults =
    !isAllDirs && filter.groupJobId?.trim()
      ? queryUnmatchedGroupResultsSafe(
          db,
          filter.accountScope,
          filter.directoryId,
          filter.groupJobId.trim(),
        )
      : undefined;

  const structural = buildStructuralWhere(filter, nowMs, followedSet, db);
  if (structural.impossibleEmpty) {
    return {
      ...emptyResult('none'),
      ...(unmatchedGroupResults ? { unmatchedGroupResults } : {}),
    };
  }

  const orderBy = buildDeterministicOrderBy(sort);

  // Fast SQL path when there is no search query
  if (!rawSearch) {
    const baseWhereSql = structural.whereClauses.join(' AND ');
    const facetRow = db
      .prepare(
        `SELECT
           COUNT(*) AS total_all,
           SUM(CASE WHEN rs.post_id IS NULL THEN 1 ELSE 0 END) AS unread_count,
           SUM(CASE WHEN p.audio_state = 'missing' THEN 1 ELSE 0 END) AS missing_audio,
           SUM(CASE WHEN length(trim(coalesce(p.content_text, ''))) > 0 AND length(trim(coalesce(p.content_text_zh, ''))) = 0 THEN 1 ELSE 0 END) AS missing_zh,
           SUM(CASE WHEN length(trim(coalesce(p.content_text, ''))) = 0 THEN 1 ELSE 0 END) AS empty_content,
           SUM(CASE WHEN p.likes_count IS NOT NULL AND p.likes_count >= ${HIGH_LIKES_THRESHOLD} AND p.has_zh_copy = 1 THEN 1 ELSE 0 END) AS high_likes_zh,
           SUM(CASE WHEN bm.post_row_id IS NOT NULL THEN 1 ELSE 0 END) AS bookmarked,
           SUM(CASE WHEN p.is_duplicate_row = 1 THEN 1 ELSE 0 END) AS duplicate
         FROM library_posts p
         LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
         LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
         LEFT JOIN library_bookmarks bm
           ON bm.account_scope = p.account_scope
          AND bm.post_row_id = p.id
          AND bm.status = 'active'
         WHERE ${baseWhereSql}`,
      )
      .get(...structural.params);

    const facets: LibraryPostsFacets = {
      totalAll: asInt(facetRow?.total_all, 0),
      missingAudio: asInt(facetRow?.missing_audio, 0),
      missingZh: asInt(facetRow?.missing_zh, 0),
      emptyContent: asInt(facetRow?.empty_content, 0),
      highLikesZh: asInt(facetRow?.high_likes_zh, 0),
      bookmarked: asInt(facetRow?.bookmarked, 0),
      duplicate: asInt(facetRow?.duplicate, 0),
    };
    const unreadCount = asInt(facetRow?.unread_count, 0);

    const filterClauses = [...structural.whereClauses];
    const quickClause = buildQuickFilterSqlClause(quickFilter);
    if (quickClause) filterClauses.push(quickClause);
    const readClause = buildReadStateSqlClause(readState);
    if (readClause) filterClauses.push(readClause);
    const fullWhereSql = filterClauses.join(' AND ');

    let total = 0;
    let rows: Record<string, unknown>[];
    if (sort === 'random') {
      const idRows = db
        .prepare(
          `SELECT p.id AS id
           FROM library_posts p
           LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
           LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
           LEFT JOIN library_bookmarks bm
             ON bm.account_scope = p.account_scope
            AND bm.post_row_id = p.id
            AND bm.status = 'active'
           WHERE ${fullWhereSql}`,
        )
        .all(...structural.params);
      const allIds = idRows.map((r) => asStr(r.id)).filter(Boolean);
      total = allIds.length;
      const shuffledIds = sortIdsByRandomSeed(allIds, filter.randomSeed);
      rows = fetchPostsByIdsChunked(db, shuffledIds.slice(offset, offset + limit));
    } else {
      const countRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM library_posts p
           LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
           LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
           LEFT JOIN library_bookmarks bm
             ON bm.account_scope = p.account_scope
            AND bm.post_row_id = p.id
            AND bm.status = 'active'
           WHERE ${fullWhereSql}`,
        )
        .get(...structural.params);
      total = asInt(countRow?.cnt, 0);

      rows = db
        .prepare(
          `${POST_SELECT_SQL}
           WHERE ${fullWhereSql}
           ORDER BY ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(...structural.params, limit, offset);
    }

    return {
      posts: rows.map((r) =>
        projectPostRecord(
          {
            ...mapPostRow(r),
            pageFollowed: followedSet.has(asStr(r.page_id)),
          },
          projection,
        ),
      ),
      total,
      offset,
      limit,
      queryMode: 'none',
      queryMs: Date.now() - started,
      indexedPageCount: asInt(scopeStats?.indexed_pages, 0),
      totalLinkedPageCount: asInt(scopeStats?.linked_pages, 0),
      totalPageCount: asInt(scopeStats?.total_pages, 0),
      facets,
      unreadCount,
      searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
      followCoverage,
      ...(unmatchedGroupResults ? { unmatchedGroupResults } : {}),
    };
  }

  // Search path: FTS5/LIKE/row_exact bounded chunked scan + exact shared literal verification.
  // Retains ONLY the <= limit posts in [offset, offset + limit) while computing exact full-set counts.
  const candidateSpec = buildSearchCandidateSql(
    rawSearch,
    filter.accountScope,
    filter.directoryId,
    hasPageScope,
    searchField,
  );

  let countAll = 0;
  let countBody = 0;
  let countAudio = 0;
  let countOcr = 0;
  let countMeta = 0;

  let facetTotalAll = 0;
  let facetMissingAudio = 0;
  let facetMissingZh = 0;
  let facetEmptyContent = 0;
  let facetHighLikesZh = 0;
  let facetBookmarked = 0;
  let facetDuplicate = 0;
  let unreadCount = 0;

  let matchedTotal = 0;
  const pageSlice: LibraryPostRecord[] = [];
  const pageEnd = offset + limit;

  const queryMode = forEachSearchCandidateBatched({
    db,
    structuralClauses: structural.whereClauses,
    structuralParams: structural.params,
    candidateSpec,
    orderBy,
    isRandomSort: sort === 'random',
    ...(filter.randomSeed !== undefined ? { randomSeed: filter.randomSeed } : {}),
    onRow: (rawRow) => {
      const basePost = mapPostRow(rawRow);
      const buckets = classifyPostSearchBuckets(basePost, rawSearch, hasPageScope);
      if (!buckets.matchesAll) return;

      const passesQuickAndRead =
        matchesQuickFilter(basePost, quickFilter) && matchesReadState(basePost, readState);
      if (passesQuickAndRead) {
        countAll += 1;
        if (buckets.matchesBody) countBody += 1;
        if (buckets.matchesAudio) countAudio += 1;
        if (buckets.matchesOcr) countOcr += 1;
        if (buckets.matchesMeta) countMeta += 1;
      }

      if (!matchesSearchFieldScope(buckets, searchField)) return;

      facetTotalAll += 1;
      if (!basePost.isRead) unreadCount += 1;
      if (basePost.audioState === 'missing') facetMissingAudio += 1;
      if (basePost.contentText.trim().length === 0) {
        facetEmptyContent += 1;
      } else if (basePost.contentTextZh.trim().length === 0) {
        facetMissingZh += 1;
      }
      if (
        basePost.likesCount !== null &&
        basePost.likesCount >= HIGH_LIKES_THRESHOLD &&
        basePost.hasZhCopy
      ) {
        facetHighLikesZh += 1;
      }
      if (basePost.bookmarked) facetBookmarked += 1;
      if (basePost.isDuplicateRow) facetDuplicate += 1;

      if (!passesQuickAndRead) return;

      if (matchedTotal >= offset && matchedTotal < pageEnd) {
        const searchHit = evaluatePostSearchHit(basePost, rawSearch, searchField, hasPageScope);
        pageSlice.push(
          projectPostRecord(
            {
              ...basePost,
              pageFollowed: followedSet.has(basePost.pageId),
              ...(searchHit ? { searchHit } : {}),
            },
            projection,
          ),
        );
      }
      matchedTotal += 1;
    },
  });

  const searchFieldCounts: LibrarySearchFieldCounts = {
    all: countAll,
    body: countBody,
    audio: countAudio,
    ocr: countOcr,
    meta: countMeta,
  };

  return {
    posts: pageSlice,
    total: matchedTotal,
    offset,
    limit,
    queryMode,
    queryMs: Date.now() - started,
    indexedPageCount: asInt(scopeStats?.indexed_pages, 0),
    totalLinkedPageCount: asInt(scopeStats?.linked_pages, 0),
    totalPageCount: asInt(scopeStats?.total_pages, 0),
    facets: {
      totalAll: facetTotalAll,
      missingAudio: facetMissingAudio,
      missingZh: facetMissingZh,
      emptyContent: facetEmptyContent,
      highLikesZh: facetHighLikesZh,
      bookmarked: facetBookmarked,
      duplicate: facetDuplicate,
    },
    unreadCount,
    searchFieldCounts,
    followCoverage,
    ...(unmatchedGroupResults ? { unmatchedGroupResults } : {}),
  };
}

export interface LocatePostInQueryParams extends LibraryPostsQueryFilter {
  readonly postRowId: string;
  readonly expectedSubBindingSignature?: string;
}

export function executeLibraryPostLocate(
  db: PluginSqliteDatabase,
  params: LocatePostInQueryParams,
  nowMs = Date.now(),
): LibraryPostLocateResult {
  const sort: LibraryPostsSort = params.sort ?? 'row_desc';
  const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 60)));
  const isAllDirs = params.directoryId === 'all';

  // 1. Check whether target post exists at all in (accountScope, directoryId)
  const targetRow = isAllDirs
    ? db
        .prepare(
          `SELECT p.id, p.page_id, p.sheet_row_number, p.sub_binding_signature,
                  pg.sub_binding_signature AS page_sub_binding_signature
           FROM library_posts p
           LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
           WHERE p.account_scope = ? AND p.id = ?`,
        )
        .get(params.accountScope, params.postRowId)
    : db
        .prepare(
          `SELECT p.id, p.page_id, p.sheet_row_number, p.sub_binding_signature,
                  pg.sub_binding_signature AS page_sub_binding_signature
           FROM library_posts p
           LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
           WHERE p.account_scope = ? AND p.directory_id = ? AND p.id = ?`,
        )
        .get(params.accountScope, params.directoryId, params.postRowId);

  if (!targetRow) {
    // Check if single page was rebound or deleted
    if (params.pageId) {
      const pageRow = db
        .prepare(
          `SELECT id, sub_binding_signature FROM library_pages
           WHERE account_scope = ? AND directory_id = ? AND id = ?`,
        )
        .get(params.accountScope, params.directoryId, params.pageId);
      if (!pageRow) {
        return {
          found: false,
          reason: 'page_missing',
          postRowId: params.postRowId,
          pageId: params.pageId,
          sheetRowNumber: null,
          index: -1,
          offset: 0,
          total: 0,
          sort,
        };
      }
      if (
        params.expectedSubBindingSignature &&
        asStr(pageRow.sub_binding_signature) !== params.expectedSubBindingSignature
      ) {
        return {
          found: false,
          reason: 'rebound_stale',
          postRowId: params.postRowId,
          pageId: params.pageId,
          sheetRowNumber: null,
          index: -1,
          offset: 0,
          total: 0,
          sort,
        };
      }
    }
    return {
      found: false,
      reason: 'deleted',
      postRowId: params.postRowId,
      pageId: params.pageId ?? '',
      sheetRowNumber: null,
      index: -1,
      offset: 0,
      total: 0,
      sort,
    };
  }

  const targetPageId = asStr(targetRow.page_id);
  const targetRowNum = asInt(targetRow.sheet_row_number, 2);
  const currentSig =
    asStr(targetRow.page_sub_binding_signature) || asStr(targetRow.sub_binding_signature);
  if (params.expectedSubBindingSignature && currentSig !== params.expectedSubBindingSignature) {
    return {
      found: false,
      reason: 'rebound_stale',
      postRowId: params.postRowId,
      pageId: targetPageId,
      sheetRowNumber: targetRowNum,
      index: -1,
      offset: 0,
      total: 0,
      sort,
    };
  }

  // 2. Run the exact same query filters & deterministic sort to find the post's index
  ensureMissingPageMediansForScope(
    db,
    params.accountScope,
    isAllDirs ? undefined : params.directoryId,
    params.pageId,
  );
  const followedSet = listFollowedPageIdSetSafe(
    db,
    params.accountScope,
    params.directoryId,
    params.libraryIds,
  );
  const structural = buildStructuralWhere(params, nowMs, followedSet, db);
  if (structural.impossibleEmpty) {
    return {
      found: false,
      reason: 'filtered_out',
      postRowId: params.postRowId,
      pageId: targetPageId,
      sheetRowNumber: targetRowNum,
      index: -1,
      offset: 0,
      total: 0,
      sort,
    };
  }

  const quickFilter: LibraryPostsQuickFilter = params.filter ?? 'all';
  const readState: LibraryReadStateFilter = params.readState ?? 'all';
  const searchField: LibrarySearchField = params.searchField ?? 'all';
  const rawSearch = (params.search ?? '').trim();
  const hasPageScope = Boolean(params.pageId);
  const orderBy = buildDeterministicOrderBy(sort);

  let foundIdx = -1;
  let totalMatched = 0;

  if (!rawSearch) {
    const clauses = [...structural.whereClauses];
    const quickClause = buildQuickFilterSqlClause(quickFilter);
    if (quickClause) clauses.push(quickClause);
    const readClause = buildReadStateSqlClause(readState);
    if (readClause) clauses.push(readClause);
    const rows = db
      .prepare(
        `SELECT p.id
         FROM library_posts p
         LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
         LEFT JOIN library_post_read_state rs ON rs.account_scope = p.account_scope AND rs.post_id = p.id
         LEFT JOIN library_bookmarks bm
           ON bm.account_scope = p.account_scope
          AND bm.post_row_id = p.id
          AND bm.status = 'active'
         WHERE ${clauses.join(' AND ')}
         ORDER BY ${orderBy}`,
      )
      .all(...structural.params);
    const rawIds = rows.map((r) => asStr(r.id)).filter(Boolean);
    const orderedIds = sort === 'random' ? sortIdsByRandomSeed(rawIds, params.randomSeed) : rawIds;
    totalMatched = orderedIds.length;
    foundIdx = orderedIds.indexOf(params.postRowId);
  } else {
    const candidateSpec = buildSearchCandidateSql(
      rawSearch,
      params.accountScope,
      params.directoryId,
      hasPageScope,
      searchField,
    );
    forEachSearchCandidateBatched({
      db,
      structuralClauses: structural.whereClauses,
      structuralParams: structural.params,
      candidateSpec,
      orderBy,
      isRandomSort: sort === 'random',
      ...(params.randomSeed !== undefined ? { randomSeed: params.randomSeed } : {}),
      onRow: (r) => {
        const post = mapPostRow(r);
        if (!matchesQuickFilter(post, quickFilter) || !matchesReadState(post, readState)) return;
        const buckets = classifyPostSearchBuckets(post, rawSearch, hasPageScope);
        if (!matchesSearchFieldScope(buckets, searchField)) return;
        if (post.id === params.postRowId) {
          foundIdx = totalMatched;
        }
        totalMatched += 1;
      },
    });
  }

  if (foundIdx < 0) {
    return {
      found: false,
      reason: 'filtered_out',
      postRowId: params.postRowId,
      pageId: targetPageId,
      sheetRowNumber: targetRowNum,
      index: -1,
      offset: 0,
      total: totalMatched,
      sort,
    };
  }

  return {
    found: true,
    reason: 'ok',
    postRowId: params.postRowId,
    pageId: targetPageId,
    sheetRowNumber: targetRowNum,
    index: foundIdx,
    offset: Math.floor(foundIdx / limit) * limit,
    total: totalMatched,
    sort,
  };
}
