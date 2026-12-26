import { Fragment, type ReactElement } from 'react';
import {
  EMPTY_COMBINED_FILTER_STATE,
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
  READER_SCHEMA_VERSION,
  buildCenteredSnippet,
  buildWidthAwareSnippet,
  classifyPostSearchBuckets,
  countActiveCombinedFilters,
  evaluatePostSearchHit,
  findLiteralMatchRanges,
  hasLiteralMatch,
  isSinglePageNumericRowQuery,
  isTextMatchField,
  matchFieldLabel,
  matchesExactPostIdQuery,
  matchesSearchFieldScope,
  measureTextVisualUnits,
  normalizeSavedFilterQuery,
  resolveLocalCalendarDateRangeMs,
  unicodeCodePointLength,
  type LibraryCombinedFilterState,
  type LibraryDatePreset,
  type LibraryFollowCoverage,
  type LibraryKind,
  type LibraryMatchFieldKey,
  type LibraryPostSearchHit,
  type LibraryPostsQuickFilter,
  type LibraryPostsSort,
  type LibraryReadStateFilter,
  type LibraryReadingLightboxAnchor,
  type LibraryReadingSessionRecord,
  type LibrarySavedFilterQuery,
  type LibrarySavedFilterRecord,
  type LibrarySearchField,
  type LibrarySearchFieldCounts,
  type LiteralMatchRange,
} from '../shared/library-reading-shared.js';
import { PLUGIN_ID, formatYmdHm, getClient, type PlatformId, type PostRecord } from './types.js';
import type { LibraryPostRecord, LibraryPostsPayload } from './library-api.js';
import type { CollectionItemSummaryRecord } from './library-collections-api.js';
import { buildPostsViewKey } from './library-query-guard.js';

export {
  EMPTY_COMBINED_FILTER_STATE,
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
  READER_SCHEMA_VERSION,
  buildCenteredSnippet,
  buildWidthAwareSnippet,
  classifyPostSearchBuckets,
  countActiveCombinedFilters,
  evaluatePostSearchHit,
  findLiteralMatchRanges,
  hasLiteralMatch,
  isSinglePageNumericRowQuery,
  isTextMatchField,
  matchFieldLabel,
  matchesExactPostIdQuery,
  matchesSearchFieldScope,
  measureTextVisualUnits,
  normalizeSavedFilterQuery,
  resolveLocalCalendarDateRangeMs,
  unicodeCodePointLength,
  type LibraryCombinedFilterState,
  type LibraryDatePreset,
  type LibraryFollowCoverage,
  type LibraryKind,
  type LibraryMatchFieldKey,
  type LibraryPostSearchHit,
  type LibraryPostsQuickFilter,
  type LibraryPostsSort,
  type LibraryReadStateFilter,
  type LibraryReadingLightboxAnchor,
  type LibraryReadingSessionRecord,
  type LibrarySavedFilterQuery,
  type LibrarySavedFilterRecord,
  type LibrarySearchField,
  type LibrarySearchFieldCounts,
  type LiteralMatchRange,
};

function requireClient() {
  const client = getClient();
  if (!client) throw Error('WorkbenchPluginClient 未就绪');
  return client;
}

export async function toggleLibraryPageFollow(
  directoryId: string,
  pageId: string,
  followed: boolean,
): Promise<{
  readonly ok: boolean;
  readonly pageId: string;
  readonly followed: boolean;
  readonly followedPageIds: readonly string[];
  readonly coverage: LibraryFollowCoverage;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/reader/follow', {
    directoryId,
    pageId,
    followed,
  })) as {
    readonly ok: boolean;
    readonly pageId: string;
    readonly followed: boolean;
    readonly followedPageIds: readonly string[];
    readonly coverage: LibraryFollowCoverage;
  };
}

export async function fetchLibrarySavedFilters(directoryId: string): Promise<{
  readonly ok: boolean;
  readonly presets: readonly LibrarySavedFilterRecord[];
}> {
  const qs = new URLSearchParams({ directoryId });
  return (await requireClient().get(PLUGIN_ID, `/library/reader/presets?${qs.toString()}`)) as {
    readonly ok: boolean;
    readonly presets: readonly LibrarySavedFilterRecord[];
  };
}

export async function saveLibraryFilterPreset(body: {
  readonly directoryId: string;
  readonly name: string;
  readonly query: LibrarySavedFilterQuery;
  readonly overwrite?: boolean;
  readonly batchId?: string | null;
  readonly backfillBatchId?: string | null;
}): Promise<{
  readonly ok: boolean;
  readonly preset: LibrarySavedFilterRecord;
  readonly overwritten: boolean;
  readonly presets: readonly LibrarySavedFilterRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/reader/presets', body)) as {
    readonly ok: boolean;
    readonly preset: LibrarySavedFilterRecord;
    readonly overwritten: boolean;
    readonly presets: readonly LibrarySavedFilterRecord[];
  };
}

export async function updateLibraryFilterPreset(body: {
  readonly directoryId: string;
  readonly id: string;
  readonly name?: string;
  readonly query?: LibrarySavedFilterQuery;
  readonly batchId?: string | null;
  readonly backfillBatchId?: string | null;
}): Promise<{
  readonly ok: boolean;
  readonly preset: LibrarySavedFilterRecord;
  readonly presets: readonly LibrarySavedFilterRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/reader/presets/update', body)) as {
    readonly ok: boolean;
    readonly preset: LibrarySavedFilterRecord;
    readonly presets: readonly LibrarySavedFilterRecord[];
  };
}

export async function deleteLibraryFilterPreset(
  directoryId: string,
  id: string,
): Promise<{
  readonly ok: boolean;
  readonly deleted: boolean;
  readonly presets: readonly LibrarySavedFilterRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/reader/presets/delete', {
    directoryId,
    id,
  })) as {
    readonly ok: boolean;
    readonly deleted: boolean;
    readonly presets: readonly LibrarySavedFilterRecord[];
  };
}

export async function fetchLibraryReadingSession(directoryId: string): Promise<{
  readonly ok: boolean;
  readonly session: LibraryReadingSessionRecord | null;
}> {
  const qs = new URLSearchParams({ directoryId });
  return (await requireClient().get(PLUGIN_ID, `/library/reader/session?${qs.toString()}`)) as {
    readonly ok: boolean;
    readonly session: LibraryReadingSessionRecord | null;
  };
}

export async function saveLibraryReadingSession(body: {
  readonly directoryId: string;
  readonly scope: 'all' | 'page' | 'bookmarks';
  readonly pageId: string | null;
  readonly pageBindingSignature?: string;
  readonly viewMode: 'list' | 'gallery' | 'copy';
  readonly query: LibrarySavedFilterQuery;
  readonly offset: number;
  readonly anchorPostRowId: string | null;
  readonly anchorPostId?: string;
  readonly anchorPageId?: string | null;
  readonly anchorSubBindingSignature?: string;
  readonly anchorOffsetTop?: number;
  readonly lightbox?: LibraryReadingLightboxAnchor | null;
  readonly clientUpdatedAtMs: number;
  readonly summaryLabel?: string;
}): Promise<{
  readonly ok: boolean;
  readonly saved: boolean;
  readonly ignoredStale: boolean;
  readonly session: LibraryReadingSessionRecord | null;
}> {
  const normalizedBody = {
    ...body,
    viewMode: body.viewMode === 'list' ? 'list' : 'gallery',
  };
  return (await requireClient().post(PLUGIN_ID, '/library/reader/session', normalizedBody)) as {
    readonly ok: boolean;
    readonly saved: boolean;
    readonly ignoredStale: boolean;
    readonly session: LibraryReadingSessionRecord | null;
  };
}

export async function clearLibraryReadingSession(
  directoryId: string,
  clearedAtMs?: number,
): Promise<{
  readonly ok: boolean;
  readonly cleared: boolean;
  readonly ignoredStale?: boolean;
  readonly session: LibraryReadingSessionRecord | null;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/reader/session/clear', {
    directoryId,
    ...(typeof clearedAtMs === 'number' && Number.isFinite(clearedAtMs)
      ? { clearedAtMs: Math.trunc(clearedAtMs) }
      : {}),
  })) as {
    readonly ok: boolean;
    readonly cleared: boolean;
    readonly ignoredStale?: boolean;
    readonly session: LibraryReadingSessionRecord | null;
  };
}

/**
 * Pure React text-node literal highlighter. NEVER uses dangerouslySetInnerHTML or HTML strings.
 * Uses the exact same findLiteralMatchRanges() semantics as the SQLite server query engine.
 */
export function HighlightedLiteralText({
  text,
  query,
  activeLocalIndex = -1,
  caseSensitive = false,
  onMarkRef,
}: {
  readonly text: string;
  readonly query: string;
  readonly activeLocalIndex?: number;
  readonly caseSensitive?: boolean;
  readonly onMarkRef?: (localIndex: number, el: HTMLElement | null) => void;
}): ReactElement {
  const trimmed = query.trim();
  if (!trimmed || !text) {
    return <>{text}</>;
  }
  const ranges = findLiteralMatchRanges(text, trimmed, caseSensitive);
  if (ranges.length === 0) {
    return <>{text}</>;
  }
  const nodes: ReactElement[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i];
    if (!r) continue;
    if (r.start > cursor) {
      nodes.push(<Fragment key={`t-${i}`}>{text.slice(cursor, r.start)}</Fragment>);
    }
    const isActive = i === activeLocalIndex;
    nodes.push(
      <mark
        key={`m-${i}`}
        ref={onMarkRef ? (el) => onMarkRef(i, el) : undefined}
        className={`pl-hl ${isActive ? 'is-active' : ''}`}
        data-hl-idx={i}
      >
        {text.slice(r.start, r.end)}
      </mark>,
    );
    cursor = r.end;
  }
  if (cursor < text.length) {
    nodes.push(<Fragment key="t-tail">{text.slice(cursor)}</Fragment>);
  }
  return <>{nodes}</>;
}

export interface SearchMatchedPostFields {
  readonly searchHit?: LibraryPostSearchHit;
  readonly contentTextZh: string;
  readonly contentText: string;
  readonly audioTextZh: string;
  readonly ocrTextZh: string;
}

export function getMatchedSearchFieldRawText(post: SearchMatchedPostFields, query: string): string {
  const hit = post.searchHit;
  if (!hit || hit.isMetadataOnly) return '';
  let raw = '';
  switch (hit.primaryField as string) {
    case 'content_zh':
      raw = post.contentTextZh;
      break;
    case 'content_orig':
    case 'content_raw':
      raw = post.contentText;
      break;
    case 'audio_zh':
      raw = post.audioTextZh;
      break;
    case 'ocr_zh':
      raw = post.ocrTextZh;
      break;
    default:
      return hit.snippet;
  }
  if (!raw) return hit.snippet;
  const trimmedQuery = query.trim();
  if (trimmedQuery && !hasLiteralMatch(raw, trimmedQuery)) {
    return hit.snippet || raw;
  }
  return raw;
}

export function quickFilterLabel(
  f: 'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate',
): string {
  switch (f) {
    case 'missing_audio':
      return '缺音频';
    case 'missing_zh':
      return '缺中文';
    case 'high_likes_zh':
      return '高赞中文';
    case 'bookmarked':
      return '已收藏';
    case 'duplicate':
      return '重复行';
    default:
      return '全部';
  }
}

export function LibraryPostsEmptyState({
  scopeMode,
  indexedPageCount,
  followedOnly,
  followedTotal,
  followedIndexed,
  followedUnindexed,
  followedUnlinked,
  trimmedSearch,
  platformFilter,
  activeCombinedCount,
  isBatchView,
  groupConfirmedAppendTotal,
  unmatchedGroupCount,
  onReturnFromGroupResults,
  onToggleFollowedOnly,
  onBackToDirectory,
  onClearAllFilters,
}: {
  readonly scopeMode: 'page' | 'all' | 'bookmarks' | 'overview' | 'instant';
  readonly indexedPageCount: number;
  readonly followedOnly: boolean;
  readonly followedTotal: number;
  readonly followedIndexed: number;
  readonly followedUnindexed: number;
  readonly followedUnlinked: number;
  readonly trimmedSearch: string;
  readonly platformFilter: string;
  readonly activeCombinedCount: number;
  readonly isBatchView: boolean;
  readonly groupConfirmedAppendTotal: number | null;
  readonly unmatchedGroupCount: number;
  readonly onReturnFromGroupResults?: () => void;
  readonly onToggleFollowedOnly?: () => void;
  readonly onBackToDirectory: () => void;
  readonly onClearAllFilters?: () => void;
}): ReactElement {
  return (
    <div className="pl-empty" data-testid="pl-posts-empty-state">
      {groupConfirmedAppendTotal !== null ? (
        <>
          <h2 data-testid="pl-empty-group-results">
            {groupConfirmedAppendTotal === 0
              ? '本次导新共新增 0 条贴文'
              : '当前筛选条件下无匹配的本次新增贴文'}
          </h2>
          <p>
            {groupConfirmedAppendTotal === 0
              ? '各目标页均已完成检查，本次没有可追加的新贴文（不会退回全库列表）。'
              : unmatchedGroupCount > 0
                ? '已确认新增的贴文目前位于上方「待定位」清单中，请同步子表镜像或核对绑定。'
                : '可清空搜索/筛选条件，或返回原常导组继续操作。'}
          </p>
          {onReturnFromGroupResults ? (
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-empty-group-results-return-btn"
              onClick={onReturnFromGroupResults}
            >
              返回原组 / 原位置
            </button>
          ) : null}
        </>
      ) : followedOnly && followedTotal === 0 ? (
        <>
          <h2 data-testid="pl-empty-zero-follow">尚未关注任何专页</h2>
          <p>可在专页目录或全部贴文中点击星标关注专页，关注仅影响本地筛选，不会触发同步或采集。</p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            {onToggleFollowedOnly ? (
              <button type="button" className="pl-btn" onClick={onToggleFollowedOnly}>
                取消只看关注
              </button>
            ) : null}
            <button type="button" className="pl-btn pl-btn-primary" onClick={onBackToDirectory}>
              返回专页目录
            </button>
          </div>
        </>
      ) : followedOnly && followedTotal > 0 && followedIndexed === 0 ? (
        <>
          <h2 data-testid="pl-empty-followed-unindexed">已关注专页尚未建立本地索引</h2>
          <p>
            当前已关注 {followedTotal} 个专页（其中待读取 {followedUnindexed} 个、未关联子表{' '}
            {followedUnlinked} 个）。关注不会自动触发远端读取，请按需在目录中打开子表。
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            {onToggleFollowedOnly ? (
              <button type="button" className="pl-btn" onClick={onToggleFollowedOnly}>
                取消只看关注
              </button>
            ) : null}
            <button type="button" className="pl-btn pl-btn-primary" onClick={onBackToDirectory}>
              返回专页目录
            </button>
          </div>
        </>
      ) : scopeMode === 'all' && indexedPageCount === 0 ? (
        <>
          <h2>尚无已索引的专页子表</h2>
          <p>请先在「专页目录」点击进入任意专页，或点击右上角「索引子表」。</p>
          <button type="button" className="pl-btn pl-btn-primary" onClick={onBackToDirectory}>
            返回专页目录
          </button>
        </>
      ) : scopeMode === 'instant' && !trimmedSearch && !platformFilter ? (
        <>
          <h2 data-testid="pl-empty-instant">还没有即时采集记录</h2>
          <p>点击右上角「+ 即时采链接」，粘贴任意平台贴文或主页链接即可即时采集并入库。</p>
        </>
      ) : scopeMode === 'bookmarks' &&
        !trimmedSearch &&
        !platformFilter &&
        activeCombinedCount === 0 &&
        !isBatchView ? (
        <>
          <h2 data-testid="pl-empty-bookmarks">还没有整贴收藏</h2>
          <p>
            在专页列表、全部贴文或灯箱中点击收藏即可存入本地画板，个人收藏仅保存在本机，不会修改表格。
          </p>
        </>
      ) : (
        <>
          <h2 data-testid="pl-empty-no-match">当前筛选条件下没有匹配的贴文</h2>
          <p>可以调整关键词、命中字段或清空筛选条件后继续浏览。</p>
          {onClearAllFilters ? (
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-empty-clear-filters-btn"
              onClick={onClearAllFilters}
            >
              清空筛选条件
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

export type AllPostsSubMode = 'single' | 'overview' | 'instant';

export function mapInstantPostToLibraryRecord(post: PostRecord, index: number): LibraryPostRecord {
  const cleanId = post.postId.trim();
  const rowId = `instant:${post.platform}:${cleanId || post.postUrl || String(index + 1)}`;
  const hasZh = Boolean(post.contentTextTranslated.trim());
  const hasAudio = Boolean(post.audioTextTranslated.trim() || post.audioText.trim());
  return {
    id: rowId,
    directoryId: 'instant',
    pageId: `instant_page:${post.platform}:${post.authorId || post.authorName || 'unknown'}`,
    accountScope: '',
    subBindingSignature: '',
    subSpreadsheetId: '',
    subSheetGid: null,
    subSheetTitle: '即时采集',
    sheetRowNumber: index + 1,
    platform: post.platform,
    postId: cleanId,
    canonicalPostKey: cleanId || post.postUrl || rowId,
    identityKind: cleanId ? 'exact_id' : post.postUrl ? 'url_candidate' : 'row_only',
    matchStatus: cleanId ? 'unique' : 'unreliable_no_id',
    postUrl: post.postUrl,
    publishedAtText: formatYmdHm(post.publishedAtEpochMs),
    publishedAtEpochMs: post.publishedAtEpochMs,
    imageUrl: post.hostedImageUrl || post.imageUrls[0] || '',
    hasThumb: Boolean(post.hostedImageUrl || post.imageUrls[0]),
    likesCount: post.likesCount,
    commentsCount: post.commentsCount,
    sharesCount: post.sharesCount,
    viewsCount: post.viewsCount,
    contentText: post.contentText,
    contentTextZh: post.contentTextTranslated,
    ocrText: post.ocrText,
    ocrTextZh: post.ocrTextTranslated,
    audioText: post.audioText,
    audioTextZh: post.audioTextTranslated,
    postType: post.postType,
    originType: post.originType,
    editedStatus: post.editedStatus,
    authorId: post.authorId,
    topicCategory: '',
    reviewNotes: '',
    audioState: hasAudio
      ? 'ready'
      : /video|reel/i.test(post.postType || '')
        ? 'missing'
        : 'unknown',
    hasZhCopy: hasZh,
    isDuplicateRow: false,
    duplicateGroupSize: 1,
    rowFingerprint: rowId,
    updatedAtMs: post.publishedAtEpochMs ?? Date.now(),
    bookmarked: false,
    pageName: post.authorName || '即时采集',
    pageNameZh: '',
    pageHasAvatar: false,
    directoryName: '即时采集',
    directoryKind: 'post_list',
    isRead: false,
    readAtMs: null,
  };
}

export function buildInstantLibraryPayload(params: {
  readonly rawPosts: readonly PostRecord[];
  readonly search: string;
  readonly platform: PlatformId | '';
  readonly filter: LibraryPostsQuickFilter;
  readonly sort: LibraryPostsSort;
  readonly offset: number;
  readonly limit?: number;
  readonly randomSeed?: number;
}): LibraryPostsPayload {
  const mapped = params.rawPosts.map((p, idx) => mapInstantPostToLibraryRecord(p, idx));
  const q = params.search.trim().toLowerCase();
  const filtered = mapped.filter((p) => {
    if (params.platform && p.platform !== params.platform) return false;
    if (params.filter === 'missing_audio' && p.audioState !== 'missing') return false;
    if (params.filter === 'missing_zh' && p.hasZhCopy) return false;
    if (params.filter === 'high_likes_zh' && (!p.hasZhCopy || (p.likesCount ?? 0) < 100)) {
      return false;
    }
    if (params.filter === 'bookmarked' && !p.bookmarked) return false;
    if (q) {
      const hay =
        `${p.contentTextZh}\n${p.contentText}\n${p.audioTextZh}\n${p.ocrTextZh}\n${p.pageName}\n${p.postId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  if (params.sort === 'likes_desc') {
    sorted.sort((a, b) => (b.likesCount ?? -1) - (a.likesCount ?? -1));
  } else if (params.sort === 'comments_desc') {
    sorted.sort((a, b) => (b.commentsCount ?? -1) - (a.commentsCount ?? -1));
  } else if (params.sort === 'random') {
    const seed = params.randomSeed ?? 1;
    sorted.sort((a, b) => {
      const ha = ((a.sheetRowNumber * 2654435761 + seed) >>> 0) % 10007;
      const hb = ((b.sheetRowNumber * 2654435761 + seed) >>> 0) % 10007;
      return ha - hb;
    });
  } else if (params.sort === 'row_asc') {
    sorted.sort((a, b) => a.sheetRowNumber - b.sheetRowNumber);
  } else if (params.sort === 'row_desc') {
    sorted.sort((a, b) => b.sheetRowNumber - a.sheetRowNumber);
  } else {
    sorted.sort((a, b) => (b.publishedAtEpochMs ?? 0) - (a.publishedAtEpochMs ?? 0));
  }

  const lim = params.limit ?? 60;
  const pageSlice = sorted.slice(params.offset, params.offset + lim);
  return {
    posts: pageSlice,
    total: sorted.length,
    offset: params.offset,
    limit: lim,
    queryMode: q ? 'like' : 'none',
    queryMs: 1,
    indexedPageCount: 1,
    totalLinkedPageCount: 1,
    totalPageCount: 1,
    unreadCount: filtered.length,
    facets: {
      totalAll: mapped.length,
      missingAudio: mapped.filter((p) => p.audioState === 'missing').length,
      missingZh: mapped.filter((p) => !p.hasZhCopy).length,
      highLikesZh: mapped.filter((p) => p.hasZhCopy && (p.likesCount ?? 0) >= 100).length,
      bookmarked: 0,
      duplicate: 0,
    },
    page: null,
  };
}

export function formatInstantPostsExport(
  posts: readonly LibraryPostRecord[],
  format: 'tsv' | 'csv' | 'json',
): string {
  if (format === 'json') {
    return JSON.stringify(
      posts.map((p) => ({
        platform: p.platform,
        postId: p.postId,
        postUrl: p.postUrl,
        authorName: p.pageName,
        publishedAt: p.publishedAtText,
        likesCount: p.likesCount,
        commentsCount: p.commentsCount,
        contentTextZh: p.contentTextZh,
        contentText: p.contentText,
        audioTextZh: p.audioTextZh,
      })),
      null,
      2,
    );
  }
  const sep = format === 'tsv' ? '\t' : ',';
  const escapeCell = (v: string): string => {
    const clean = v.replace(/\r?\n/g, ' ');
    if (format === 'csv' && /[",\n]/.test(clean)) {
      return `"${clean.replace(/"/g, '""')}"`;
    }
    return clean;
  };
  const header = ['平台', '作者', '贴文ID', '链接', '发布时间', '点赞', '留言', '中文文案', '原文']
    .map(escapeCell)
    .join(sep);
  const rows = posts.map((p) =>
    [
      p.platform,
      p.pageName,
      p.postId,
      p.postUrl,
      p.publishedAtText,
      String(p.likesCount ?? ''),
      String(p.commentsCount ?? ''),
      p.contentTextZh,
      p.contentText,
    ]
      .map(escapeCell)
      .join(sep),
  );
  return [header, ...rows].join('\n');
}

export function buildExtendedPostsViewKey(params: {
  readonly accountScopePrefix: string | null;
  readonly directoryId: string | null;
  readonly route: 'directory' | 'page' | 'all' | 'bookmarks';
  readonly subMode: AllPostsSubMode;
  readonly overviewLibIds: readonly string[];
  readonly readState: LibraryReadStateFilter;
  readonly randomSeed: number;
  readonly pageId: string | null;
  readonly filter: string;
  readonly sort: string;
  readonly platform: string;
  readonly search: string;
  readonly searchField: string;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly offset: number;
  readonly batchId: string | null;
  readonly backfillBatchId: string | null;
  readonly groupJobId: string | null;
}): string {
  const base = buildPostsViewKey({
    accountScopePrefix: params.accountScopePrefix,
    directoryId: params.directoryId,
    route: params.route,
    pageId: params.pageId,
    filter: params.filter,
    sort: params.sort,
    platform: params.platform,
    search: params.search,
    searchField: params.searchField,
    pageIds: params.combinedFilters.pageIds,
    followedOnly: params.combinedFilters.followedOnly,
    datePreset: params.combinedFilters.datePreset,
    dateFromYmd: params.combinedFilters.dateFromYmd,
    dateToYmd: params.combinedFilters.dateToYmd,
    minLikes: params.combinedFilters.minLikes,
    minComments: params.combinedFilters.minComments,
    hasZh: params.combinedFilters.hasZh,
    hasAudioZh: params.combinedFilters.hasAudioZh,
    hasOcrZh: params.combinedFilters.hasOcrZh,
    offset: params.offset,
    batchId: params.batchId,
    backfillBatchId: params.backfillBatchId,
    groupJobId: params.groupJobId,
  });
  const libsPart =
    params.route === 'all' && params.subMode === 'overview' && params.overviewLibIds.length > 0
      ? [...params.overviewLibIds].sort().join(',')
      : '';
  const seedPart = params.sort === 'random' ? String(params.randomSeed) : '';
  return `${base}|sm:${params.subMode}|rs:${params.readState}|seed:${seedPart}|libs:${libsPart}`;
}

export function applyNamedBoardPostFilter(
  payload: LibraryPostsPayload | null,
  route: 'directory' | 'page' | 'all' | 'bookmarks',
  activeBoardId: string | null,
  boardItems: readonly CollectionItemSummaryRecord[],
): LibraryPostsPayload | null {
  if (!payload || route !== 'bookmarks' || !activeBoardId || activeBoardId === 'all') {
    return payload;
  }
  const allowedIds = new Set(boardItems.map((it) => it.sourceRecordId).filter(Boolean));
  const filtered = payload.posts.filter((p) => allowedIds.has(p.id));
  return {
    ...payload,
    posts: filtered,
    total: filtered.length,
  };
}
