import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import type { PlatformId } from './types.js';
import {
  avatarInitials,
  avatarToneForSeed,
  buildLibraryThumbUrl,
  formatCompactNumber,
  formatShortDate,
  formatTimeHm,
  formatViralMultiplierTooltip,
  isPostBookmarkable,
  platformDisplayName,
  primaryDisplayCopy,
  type LibraryDirectoryRecord,
  type LibraryPageRecord,
  type LibraryPostRecord,
  type LibraryPostsPayload,
  type LibraryReadStateFilter,
} from './library-api.js';
import {
  IconAlert,
  IconArrowLeft,
  IconBookmark,
  IconCheckCircle,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconGrid,
  IconHash,
  IconHeart,
  IconImagePlaceholder,
  IconList,
  IconRefresh,
  IconSave,
  IconSearch,
  IconSliders,
  IconSparkle,
  IconStar,
  IconWaveform,
  PlatformBadgeIcon,
} from './library-icons.js';
import { LibraryMasonry } from './library-masonry.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import type { QuickImportJobRecord } from './library-group-import-api.js';
import type { WriteBatchRecord } from './library-write-api.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
  HighlightedLiteralText,
  LibraryPostsEmptyState,
  buildWidthAwareSnippet,
  countActiveCombinedFilters,
  getMatchedSearchFieldRawText,
  quickFilterLabel,
  type LibraryCombinedFilterState,
  type LibraryFollowCoverage,
  type LibraryPostsSort,
  type LibrarySearchField,
} from './library-reading-api.js';

export type PostsFilterKind =
  'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate';

export type PostsSortKind = LibraryPostsSort;

export interface LibraryPostsViewProps {
  readonly scopeMode: 'page' | 'all' | 'bookmarks' | 'overview' | 'instant';
  readonly page: LibraryPageRecord | null;
  readonly activeDirectory?: LibraryDirectoryRecord | null;
  readonly directories?: readonly LibraryDirectoryRecord[];
  readonly selectedOverviewLibIds?: readonly string[];
  readonly payload: LibraryPostsPayload | null;
  readonly viewAligned: boolean;
  readonly loading: boolean;
  readonly syncingSubSheet: boolean;
  readonly accountScopePrefix: string | null;
  readonly viewMode: 'list' | 'gallery' | 'copy';
  readonly filter: PostsFilterKind;
  readonly readStateFilter?: LibraryReadStateFilter;
  readonly sort: PostsSortKind;
  readonly platformFilter: PlatformId | '';
  readonly search: string;
  readonly searchField?: LibrarySearchField;
  readonly combinedFilters?: LibraryCombinedFilterState;
  readonly followedPageIds?: ReadonlySet<string>;
  readonly followCoverage?: LibraryFollowCoverage;
  readonly savedPresetCount?: number;
  readonly selectedIds: ReadonlySet<string>;
  readonly locatedPostId: string | null;
  readonly locateRequestNonce: number;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly instantBatches?: ReadonlyArray<{
    readonly jobId: string;
    readonly label: string;
    readonly count: number;
  }>;
  readonly selectedInstantJobId?: string | null;
  readonly onBackToDirectory: () => void;
  readonly onOpenDirectoryPagesSubTab?: () => void;
  readonly onToggleOverviewLibId?: (dirId: string) => void;
  readonly onSelectInstantJobId?: (jobId: string | null) => void;
  readonly onOpenSaveInstantToLibrary?: (postIds: readonly string[]) => void;
  readonly onCopyAllInstantFormat?: (format: 'tsv' | 'csv' | 'json') => void;
  readonly onSyncPageSubSheet: () => void;
  readonly onChangeViewMode: (m: 'list' | 'gallery' | 'copy') => void;
  readonly onChangeFilter: (f: PostsFilterKind) => void;
  readonly onChangeReadStateFilter?: (next: LibraryReadStateFilter) => void;
  readonly onChangeSort: (s: PostsSortKind) => void;
  readonly onShuffleRandom?: () => void;
  readonly onMarkVisibleRead?: (postIds: readonly string[]) => void;
  readonly onTogglePostRead?: (post: LibraryPostRecord, nextRead: boolean) => void;
  readonly onCopyPostText?: (post: LibraryPostRecord) => void;
  readonly onChangePlatform: (p: PlatformId | '') => void;
  readonly onChangeSearch: (q: string) => void;
  readonly onChangeSearchField?: (f: LibrarySearchField) => void;
  readonly onToggleFollowedOnly?: () => void;
  readonly onToggleFollowPage?: (pageId: string, nextFollowed: boolean) => void;
  readonly onOpenMoreFilters?: () => void;
  readonly onOpenSavePreset?: () => void;
  readonly onOpenSavedFilters?: () => void;
  readonly onClearAllFilters?: () => void;
  readonly onToggleSelect: (postId: string, shiftKey: boolean) => void;
  readonly onToggleSelectAllVisible: () => void;
  readonly onClearSelection: () => void;
  readonly onKeepVisibleSelectionOnly: () => void;
  readonly onToggleBookmark: (post: LibraryPostRecord) => void;
  readonly onBatchBookmark: (bookmarked: boolean) => void;
  readonly onOpenPreview: (post: LibraryPostRecord) => void;
  readonly onOpenRowPrecheck: (mode: 'selected' | 'spec', fieldGroup?: BackfillFieldGroup) => void;
  readonly onShowReadOnlyUpdateTip: (pageName?: string) => void;
  readonly sandboxWritable?: boolean;
  readonly newlyAddedBatch?: WriteBatchRecord | null;
  readonly onClearNewlyAddedFilter?: () => void;
  readonly activeGroupResultJob?: QuickImportJobRecord | null;
  readonly onReturnFromGroupResults?: () => void;
  readonly backfillViewBatch?: WriteBatchRecord | null;
  readonly onClearBackfillView?: () => void;
  readonly returnViewLabel?: string | null;
  readonly onReturnPreviousView?: () => void;
  readonly onRequestSinglePageUpdate?: (page: LibraryPageRecord) => void;
  readonly onChangeOffset: (nextOffset: number) => void;
  readonly onLocateRendered: (postId: string) => void;
}

function ListThumb({
  post,
  accountScopePrefix,
}: {
  readonly post: LibraryPostRecord;
  readonly accountScopePrefix: string | null;
}): ReactElement {
  const [failed, setFailed] = useState(false);
  return (
    <div className="pl-list-thumb">
      {post.hasThumb && !failed ? (
        <img
          src={buildLibraryThumbUrl('post', post.id, accountScopePrefix)}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <IconImagePlaceholder />
      )}
    </div>
  );
}

export function LibraryPostsView({
  scopeMode,
  page,
  activeDirectory = null,
  directories = [],
  selectedOverviewLibIds = [],
  payload,
  viewAligned,
  loading,
  syncingSubSheet,
  accountScopePrefix,
  viewMode,
  filter,
  readStateFilter = 'all',
  sort,
  platformFilter,
  search,
  searchField = 'all',
  combinedFilters = EMPTY_COMBINED_FILTER_STATE,
  followedPageIds,
  followCoverage = EMPTY_FOLLOW_COVERAGE,
  savedPresetCount = 0,
  selectedIds,
  locatedPostId,
  locateRequestNonce,
  searchInputRef,
  scrollContainerRef,
  instantBatches = [],
  selectedInstantJobId = null,
  onBackToDirectory,
  onOpenDirectoryPagesSubTab,
  onToggleOverviewLibId,
  onSelectInstantJobId,
  onOpenSaveInstantToLibrary,
  onCopyAllInstantFormat,
  onSyncPageSubSheet,
  onChangeViewMode,
  onChangeFilter,
  onChangeReadStateFilter,
  onChangeSort,
  onShuffleRandom,
  onMarkVisibleRead,
  onTogglePostRead,
  onCopyPostText,
  onChangePlatform,
  onChangeSearch,
  onChangeSearchField,
  onToggleFollowedOnly,
  onToggleFollowPage,
  onOpenMoreFilters,
  onOpenSavePreset,
  onOpenSavedFilters,
  onClearAllFilters,
  onToggleSelect,
  onToggleSelectAllVisible,
  onClearSelection,
  onKeepVisibleSelectionOnly,
  onToggleBookmark,
  onBatchBookmark,
  onOpenPreview,
  onOpenRowPrecheck,
  onShowReadOnlyUpdateTip,
  sandboxWritable = false,
  newlyAddedBatch = null,
  onClearNewlyAddedFilter,
  activeGroupResultJob = null,
  onReturnFromGroupResults,
  backfillViewBatch = null,
  onClearBackfillView,
  returnViewLabel = null,
  onReturnPreviousView,
  onRequestSinglePageUpdate,
  onChangeOffset,
  onLocateRendered,
}: LibraryPostsViewProps): ReactElement {
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const confirmedLocateKeyRef = useRef<string>('');
  const [searchDraft, setSearchDraft] = useState(search);
  const [copyColWidthPx, setCopyColWidthPx] = useState<number>(260);
  const composingRef = useRef(false);

  useEffect(() => {
    if (!composingRef.current) {
      setSearchDraft(search);
    }
  }, [search]);

  const posts = payload?.posts ?? [];

  useEffect(() => {
    if (viewMode !== 'list') return;
    const listEl = listContainerRef.current;
    if (!listEl) return;
    const measure = () => {
      const col = listEl.querySelector<HTMLElement>('.pl-post-copy-col');
      const next =
        col && col.clientWidth > 0 ? col.clientWidth : Math.max(220, listEl.clientWidth - 460);
      if (next > 0) {
        setCopyColWidthPx((prev) => (Math.abs(prev - next) >= 6 ? next : prev));
      }
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(measure);
    ro.observe(listEl);
    return () => ro.disconnect();
  }, [viewMode, posts.length]);

  const listSnippetUnits = Math.max(16, Math.floor(Math.max(120, copyColWidthPx - 92) / 7.2));
  const listPrefixUnits = Math.min(16, Math.max(4, Math.floor(listSnippetUnits * 0.22)));
  const facets = payload?.facets ?? {
    totalAll: 0,
    missingAudio: 0,
    missingZh: 0,
    highLikesZh: 0,
    bookmarked: 0,
    duplicate: 0,
  };
  const searchFieldCounts = payload?.searchFieldCounts ?? EMPTY_SEARCH_FIELD_COUNTS;
  const effectiveFollowCoverage = payload?.followCoverage ?? followCoverage;
  const activeCombinedCount = countActiveCombinedFilters(combinedFilters);
  const isBatchView = Boolean(newlyAddedBatch || backfillViewBatch);
  const trimmedSearch = search.trim();

  useEffect(() => {
    if (!locatedPostId || !viewAligned || viewMode !== 'list') return;
    if (!posts.some((p) => p.id === locatedPostId)) return;
    const confirmKey = `${locatedPostId}:${locateRequestNonce}`;
    if (confirmedLocateKeyRef.current === confirmKey) return;
    const raf = requestAnimationFrame(() => {
      const el = rowRefs.current.get(locatedPostId);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'auto' });
        confirmedLocateKeyRef.current = confirmKey;
        onLocateRendered(locatedPostId);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [locatedPostId, locateRequestNonce, viewAligned, viewMode, posts, onLocateRendered]);

  const visibleIdSet = new Set(posts.map((p) => p.id));
  let visibleSelectedCount = 0;
  for (const id of selectedIds) {
    if (visibleIdSet.has(id)) visibleSelectedCount += 1;
  }
  const hiddenSelectedCount = selectedIds.size - visibleSelectedCount;
  const allVisibleSelected = posts.length > 0 && visibleSelectedCount === posts.length;

  const pageTitle = page ? page.pageName || page.pageNameZh || `第 ${page.sheetRowNumber} 行` : '';
  const totalCount = payload?.total ?? 0;
  const offset = payload?.offset ?? 0;
  const limit = payload?.limit ?? 60;

  return (
    <div className="pl-main" data-testid={`pl-posts-view-${scopeMode}`}>
      <div className="pl-mast">
        {scopeMode === 'page' && page ? (
          <div className="pl-heading-row">
            <div className="pl-title-wrap">
              <button
                type="button"
                className="pl-btn pl-btn-ghost pl-btn-icon"
                data-testid="pl-back-to-dir-btn"
                title="返回专页目录"
                onClick={onBackToDirectory}
              >
                <IconArrowLeft />
              </button>
              <div className="pl-avatar-wrap">
                <div
                  className="pl-avatar"
                  style={{ background: avatarToneForSeed(page.canonicalPageKey || pageTitle) }}
                >
                  {avatarInitials(pageTitle)}
                </div>
                <span className="pl-avatar-mini-plat" style={{ display: 'inline-flex' }}>
                  <PlatformBadgeIcon platform={page.platform} />
                </span>
              </div>
              <div style={{ minWidth: 0 }}>
                <h1 className="pl-h1">
                  <span
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {pageTitle}
                  </span>
                  <span className="pl-h1-count" data-testid="pl-page-posts-count">
                    {viewAligned ? facets.totalAll : page.cachedPostCount}
                  </span>
                </h1>
                <div className="pl-subline">
                  <span>{platformDisplayName(page.platform)}</span>
                  <span>/</span>
                  <span>
                    子表 ·{' '}
                    {page.subSheetTitle || (page.subSheetSpreadsheetId ? '待同步' : '未绑定')}
                  </span>
                  {page.subLastSyncedAtMs ? (
                    <>
                      <span>/</span>
                      <span>{formatTimeHm(page.subLastSyncedAtMs)} 读取</span>
                    </>
                  ) : null}
                  {page.subSheetUrl ? (
                    <a
                      href={page.subSheetUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="pl-ext-link"
                      title="打开 Google 子表"
                    >
                      打开子表 <IconExternalLink />
                    </a>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="pl-heading-actions">
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-sync-subsheet-btn"
                disabled={syncingSubSheet || !page.subSheetSpreadsheetId}
                title="仅只读刷新该专页子表快照，不会访问社交平台"
                onClick={onSyncPageSubSheet}
              >
                <IconRefresh spinning={syncingSubSheet} />
                <span>{syncingSubSheet ? '读取中...' : '读取子表'}</span>
              </button>

              <button
                type="button"
                className="pl-btn"
                data-testid="pl-open-row-spec-btn"
                disabled={!viewAligned || loading}
                onClick={() => onOpenRowPrecheck('spec', 'both')}
              >
                <IconHash />
                <span>指定行</span>
              </button>

              <button
                type="button"
                className="pl-btn pl-btn-primary"
                data-testid="pl-page-update-readonly-btn"
                title={
                  sandboxWritable && page.subSheetSpreadsheetId
                    ? '在测试副本中预览并更新该专页贴文'
                    : '阶段 1 只读体验，暂不触发远端写入'
                }
                onClick={() => {
                  if (sandboxWritable && page.subSheetSpreadsheetId && onRequestSinglePageUpdate) {
                    onRequestSinglePageUpdate(page);
                  } else {
                    onShowReadOnlyUpdateTip(pageTitle);
                  }
                }}
              >
                <IconRefresh />
                <span>更新贴文</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="pl-heading-row">
            <div>
              <h1 className="pl-h1">
                <span>
                  {backfillViewBatch
                    ? `本次回填 · ${backfillViewBatch.pageName}`
                    : newlyAddedBatch
                      ? `本次新增 · ${newlyAddedBatch.pageName}`
                      : scopeMode === 'bookmarks'
                        ? '我的本地收藏'
                        : scopeMode === 'overview'
                          ? '全部库总览'
                          : scopeMode === 'instant'
                            ? '即时采集'
                            : activeDirectory?.name || '全部贴文'}
                </span>
                <span className="pl-h1-count" data-testid="pl-all-posts-count">
                  {totalCount}
                </span>
                {typeof payload?.unreadCount === 'number' && payload.unreadCount > 0 ? (
                  <span className="pl-unread-badge" data-testid="pl-unread-count-badge">
                    未读 {payload.unreadCount}
                  </span>
                ) : null}
                {scopeMode === 'all' &&
                activeDirectory &&
                activeDirectory.libraryKind !== 'post_list' &&
                onOpenDirectoryPagesSubTab ? (
                  <div
                    className="pl-seg"
                    role="tablist"
                    aria-label="库内视图"
                    style={{ marginLeft: 8 }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected
                      className="pl-seg-btn is-active"
                      data-testid="pl-lib-subtab-posts"
                    >
                      贴文
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={false}
                      className="pl-seg-btn"
                      data-testid="pl-lib-subtab-pages"
                      onClick={onOpenDirectoryPagesSubTab}
                    >
                      专页列表
                    </button>
                  </div>
                ) : null}
              </h1>
              {backfillViewBatch && onClearBackfillView ? (
                <div
                  style={{
                    marginTop: 6,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                  data-testid="pl-backfill-view-banner"
                >
                  <span className="pl-pill-sandbox">
                    本次回填确认{' '}
                    {backfillViewBatch.backfillSummary?.confirmedPostCount ?? totalCount} 条{' · '}
                    {backfillViewBatch.backfillSummary?.confirmedCellCount ?? 0}{' '}
                    个空白格（不计入本次新增）
                  </span>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-clear-backfill-view-btn"
                    onClick={onClearBackfillView}
                  >
                    {returnViewLabel ? `返回原视图（${returnViewLabel}）` : '返回原视图'}
                  </button>
                </div>
              ) : activeGroupResultJob && onReturnFromGroupResults ? (
                <div
                  style={{
                    marginTop: 6,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                  data-testid="pl-group-results-banner"
                >
                  <span className="pl-pill-sandbox">
                    本次新增 · {activeGroupResultJob.groupNameSnapshot ?? '批量导新'} · 确认新增{' '}
                    {activeGroupResultJob.summary.confirmedAppendTotal} 条
                  </span>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-return-from-group-results-btn"
                    onClick={onReturnFromGroupResults}
                  >
                    返回原组 / 原位置
                  </button>
                </div>
              ) : newlyAddedBatch && onClearNewlyAddedFilter ? (
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="pl-pill-sandbox">
                    确认新增 {newlyAddedBatch.newlyAddedPostIds.length} 条
                  </span>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-clear-newly-added-btn"
                    onClick={onClearNewlyAddedFilter}
                  >
                    返回全部贴文
                  </button>
                </div>
              ) : null}
              <div className="pl-subline" data-testid="pl-indexed-scope-note">
                <span>
                  已索引 {payload?.indexedPageCount ?? 0} / {payload?.totalLinkedPageCount ?? 0}{' '}
                  个专页 · 目录共 {payload?.totalPageCount ?? 0} 个专页
                </span>
                {search.trim() && payload ? (
                  <>
                    <span>·</span>
                    <span>检索耗时 {payload.queryMs}ms</span>
                  </>
                ) : null}
              </div>
            </div>

            <div className="pl-heading-actions">
              {scopeMode === 'instant' && onCopyAllInstantFormat ? (
                <>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    onClick={() => onCopyAllInstantFormat('tsv')}
                  >
                    <IconCopy /> 复制 TSV
                  </button>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    onClick={() => onCopyAllInstantFormat('csv')}
                  >
                    复制 CSV
                  </button>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    onClick={() => onCopyAllInstantFormat('json')}
                  >
                    复制 JSON
                  </button>
                </>
              ) : null}
              {scopeMode === 'instant' && onOpenSaveInstantToLibrary && posts.length > 0 ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-primary pl-btn-sm"
                  data-testid="pl-instant-save-to-lib-btn"
                  onClick={() =>
                    onOpenSaveInstantToLibrary(
                      selectedIds.size > 0 ? [...selectedIds] : posts.map((p) => p.id),
                    )
                  }
                >
                  收进自建贴文库 ({selectedIds.size > 0 ? selectedIds.size : posts.length})
                </button>
              ) : null}
              {onMarkVisibleRead && posts.length > 0 ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  data-testid="pl-mark-page-read-btn"
                  title="将当前页可见贴文全部标为已读 (快捷键 E)"
                  onClick={() => onMarkVisibleRead(posts.map((p) => p.id))}
                >
                  <IconCheckCircle /> 本页标为已读
                </button>
              ) : null}
            </div>
          </div>
        )}

        {scopeMode === 'overview' && directories.length > 1 && onToggleOverviewLibId ? (
          <div className="pl-filter-pills-row" data-testid="pl-overview-lib-pills">
            <button
              type="button"
              className={`pl-pill-chip ${selectedOverviewLibIds.length === 0 ? 'is-active' : ''}`}
              onClick={() => onToggleOverviewLibId('')}
            >
              全部库
            </button>
            {directories.map((dir) => {
              const active = selectedOverviewLibIds.includes(dir.id);
              return (
                <button
                  key={dir.id}
                  type="button"
                  className={`pl-pill-chip ${active ? 'is-active' : ''}`}
                  onClick={() => onToggleOverviewLibId(dir.id)}
                >
                  <span
                    style={{
                      maxWidth: 170,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={dir.name}
                  >
                    {dir.name}
                  </span>
                  <span style={{ opacity: 0.7, flexShrink: 0 }}>{dir.totalCachedPosts}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {scopeMode === 'instant' && instantBatches.length > 0 && onSelectInstantJobId ? (
          <div className="pl-filter-pills-row" data-testid="pl-instant-batch-pills">
            <button
              type="button"
              className={`pl-pill-chip ${!selectedInstantJobId ? 'is-active' : ''}`}
              onClick={() => onSelectInstantJobId(null)}
            >
              全部批次
            </button>
            {instantBatches.map((b) => (
              <button
                key={b.jobId}
                type="button"
                className={`pl-pill-chip ${selectedInstantJobId === b.jobId ? 'is-active' : ''}`}
                onClick={() => onSelectInstantJobId(b.jobId)}
              >
                <span>{b.label}</span>
                <span style={{ opacity: 0.7 }}>{b.count}</span>
              </button>
            ))}
          </div>
        ) : null}

        {scopeMode === 'page' && !backfillViewBatch && returnViewLabel && onReturnPreviousView ? (
          <div className="pl-banner" data-testid="pl-return-prev-view-banner">
            <span>当前为原行定位结果</span>
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-return-prev-view-btn"
              onClick={onReturnPreviousView}
            >
              返回原视图（{returnViewLabel}）
            </button>
          </div>
        ) : null}

        {scopeMode === 'page' && page?.subLastSyncError ? (
          <div className="pl-banner pl-banner-warn" data-testid="pl-page-sync-error-banner">
            <span>
              <IconAlert /> 子表最近一次同步失败：{page.subLastSyncError}
              {page.subLastSyncedAtMs
                ? `（已保留 ${formatTimeHm(page.subLastSyncedAtMs)} 的上次快照）`
                : ''}
            </span>
          </div>
        ) : null}

        {activeGroupResultJob && (payload?.unmatchedGroupResults?.length ?? 0) > 0 ? (
          <div
            className="pl-banner pl-banner-warn"
            data-testid="pl-group-unmatched-results-banner"
            style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}
          >
            <div>
              <IconAlert /> 以下 {payload?.unmatchedGroupResults?.length ?? 0}{' '}
              条已确认新增贴文暂未在当前本地镜像匹配（待定位，不会误跳到其他贴文）：
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11.5 }}>
              {(payload?.unmatchedGroupResults ?? []).slice(0, 12).map((u) => (
                <span key={`${u.pageId}:${u.postId}`} className="pl-pill-mini is-warn">
                  {u.pageName} · {u.postId}（
                  {u.reason === 'binding_drifted'
                    ? '子表已改绑'
                    : u.reason === 'mirror_not_synced'
                      ? '镜像待同步'
                      : '待定位'}
                  ）
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div className="pl-tools" data-testid="pl-posts-toolbar-row1">
          <label className="pl-search-box">
            <IconSearch />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="pl-posts-search-input"
              placeholder={
                scopeMode === 'page'
                  ? '搜中文、原文、音频、画面、行号'
                  : '搜正文、音频、画面、专页名、ID'
              }
              value={searchDraft}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                const val = e.currentTarget.value;
                setSearchDraft(val);
                onChangeSearch(val);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setSearchDraft(val);
                if (!composingRef.current) {
                  onChangeSearch(val);
                }
              }}
            />
            {searchDraft ? (
              <button
                type="button"
                className="pl-search-clear-btn"
                data-testid="pl-posts-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchDraft('');
                  onChangeSearch('');
                }}
              >
                <IconClose />
              </button>
            ) : (
              <span className="pl-kbd">/</span>
            )}
          </label>

          {scopeMode !== 'page' ? (
            <select
              className="pl-select pl-select-compact"
              data-testid="pl-posts-platform-select"
              value={platformFilter}
              onChange={(e) => onChangePlatform(e.target.value as PlatformId | '')}
            >
              <option value="">全部平台</option>
              <option value="facebook">Facebook</option>
              <option value="instagram">Instagram</option>
              <option value="youtube">YouTube</option>
              <option value="tiktok">TikTok</option>
            </select>
          ) : null}

          <select
            className="pl-select pl-select-sort"
            data-testid="pl-posts-sort-select"
            value={sort}
            onChange={(e) => onChangeSort(e.target.value as PostsSortKind)}
          >
            <option value="unread_first">未读优先 · 高潜推荐</option>
            <option value="published_desc">最新发布</option>
            <option value="likes_desc">点赞最高</option>
            <option value="viral_desc">爆款倍率 × 中位</option>
            <option value="comments_desc">留言最高</option>
            <option value="random">随机探索</option>
            <option value="row_desc">原表行号降序</option>
            <option value="row_asc">原表行号升序</option>
          </select>

          {onShuffleRandom ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-posts-shuffle-btn"
              title="随机打乱换一批高潜贴文"
              onClick={onShuffleRandom}
            >
              <IconSparkle />
              <span>换一批</span>
            </button>
          ) : null}

          {scopeMode !== 'page' && onToggleFollowedOnly ? (
            <button
              type="button"
              className={`pl-btn pl-btn-sm ${combinedFilters.followedOnly ? 'pl-btn-active-soft' : ''}`}
              data-testid="pl-followed-only-btn"
              aria-pressed={combinedFilters.followedOnly}
              title={`仅看已关注专页（已关注 ${effectiveFollowCoverage.followedTotal} 个，其中已索引 ${effectiveFollowCoverage.followedIndexed} 个）`}
              onClick={onToggleFollowedOnly}
            >
              <IconStar filled={combinedFilters.followedOnly} />
              <span>只看关注</span>
            </button>
          ) : null}

          {onOpenMoreFilters ? (
            <button
              type="button"
              className={`pl-btn pl-btn-sm ${activeCombinedCount > 0 ? 'pl-btn-active-soft' : ''}`}
              data-testid="pl-more-filters-btn"
              onClick={onOpenMoreFilters}
            >
              <IconSliders />
              <span>更多筛选</span>
              {activeCombinedCount > 0 ? (
                <span className="pl-badge-count" data-testid="pl-more-filters-badge">
                  {activeCombinedCount}
                </span>
              ) : null}
            </button>
          ) : null}

          {onOpenSavedFilters ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-saved-filters-btn"
              onClick={onOpenSavedFilters}
            >
              <span>常用筛选</span>
              {savedPresetCount > 0 ? (
                <span className="pl-tab-count">{savedPresetCount}</span>
              ) : null}
            </button>
          ) : null}

          {onOpenSavePreset ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm pl-hide-narrow"
              data-testid="pl-save-preset-btn"
              disabled={isBatchView}
              title={isBatchView ? '批次视图禁止保存为常用筛选' : '保存当前查询与排序'}
              onClick={onOpenSavePreset}
            >
              <IconSave />
              <span>保存筛选</span>
            </button>
          ) : null}

          <div className="pl-grow" />

          <div className="pl-seg" role="group" aria-label="视图切换">
            <button
              type="button"
              data-testid="pl-view-gallery-btn"
              className={`pl-seg-btn ${viewMode === 'gallery' ? 'is-active' : ''}`}
              onClick={() => onChangeViewMode('gallery')}
            >
              <IconGrid /> 画廊
            </button>
            <button
              type="button"
              data-testid="pl-view-copy-btn"
              className={`pl-seg-btn ${viewMode === 'copy' ? 'is-active' : ''}`}
              onClick={() => onChangeViewMode('copy')}
            >
              文案
            </button>
            <button
              type="button"
              data-testid="pl-view-list-btn"
              className={`pl-seg-btn ${viewMode === 'list' ? 'is-active' : ''}`}
              onClick={() => onChangeViewMode('list')}
            >
              <IconList /> 列表
            </button>
          </div>
        </div>

        <div
          className="pl-tabs pl-tabs-reading"
          role="tablist"
          aria-label={trimmedSearch ? '搜索命中字段筛选' : '贴文快速筛选'}
          data-testid="pl-posts-toolbar-row2"
        >
          {trimmedSearch && onChangeSearchField ? (
            <>
              {(
                [
                  { id: 'all', label: '全部命中', count: searchFieldCounts.all },
                  { id: 'body', label: '正文', count: searchFieldCounts.body },
                  { id: 'audio', label: '音频译文', count: searchFieldCounts.audio },
                  { id: 'ocr', label: '画面文字', count: searchFieldCounts.ocr },
                ] as const
              ).map((sf) => (
                <button
                  key={sf.id}
                  type="button"
                  role="tab"
                  aria-selected={searchField === sf.id}
                  data-testid={`pl-search-field-${sf.id}`}
                  className={`pl-tab ${searchField === sf.id ? 'is-active' : ''}`}
                  onClick={() => onChangeSearchField(sf.id)}
                >
                  <span>{sf.label}</span>
                  <span className="pl-tab-count">{sf.count}</span>
                </button>
              ))}
              {searchFieldCounts.meta > 0 ? (
                <span className="pl-meta-count-hint" data-testid="pl-search-meta-count">
                  元数据命中 {searchFieldCounts.meta}
                </span>
              ) : null}
              {scopeMode !== 'bookmarks' && filter !== 'all' ? (
                <button
                  type="button"
                  className="pl-active-chip"
                  data-testid="pl-active-quick-filter-chip"
                  title="当前叠加了快捷筛选，点击解除"
                  onClick={() => onChangeFilter('all')}
                >
                  <span>快捷：{quickFilterLabel(filter)}</span>
                  <IconClose />
                </button>
              ) : null}
            </>
          ) : (
            <>
              {(scopeMode === 'bookmarks'
                ? ([{ id: 'bookmarked', label: '全部收藏', count: facets.bookmarked }] as const)
                : ([
                    { id: 'all', label: '全部', count: facets.totalAll },
                    { id: 'missing_audio', label: '缺音频', count: facets.missingAudio },
                    { id: 'missing_zh', label: '缺中文', count: facets.missingZh },
                    { id: 'high_likes_zh', label: '高赞中文', count: facets.highLikesZh },
                    { id: 'bookmarked', label: '已收藏', count: facets.bookmarked },
                    ...(facets.duplicate > 0
                      ? [{ id: 'duplicate' as const, label: '重复行', count: facets.duplicate }]
                      : []),
                  ] as const)
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === t.id && readStateFilter === 'all'}
                  data-testid={`pl-post-tab-${t.id}`}
                  className={`pl-tab ${filter === t.id && readStateFilter === 'all' ? 'is-active' : ''}`}
                  onClick={() => {
                    if (readStateFilter !== 'all') onChangeReadStateFilter?.('all');
                    onChangeFilter(t.id);
                  }}
                >
                  <span>{t.label}</span>
                  <span className="pl-tab-count">{t.count}</span>
                </button>
              ))}
              {scopeMode !== 'bookmarks' && onChangeReadStateFilter ? (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={readStateFilter === 'unread'}
                    data-testid="pl-read-tab-unread"
                    className={`pl-tab ${readStateFilter === 'unread' ? 'is-active' : ''}`}
                    onClick={() =>
                      onChangeReadStateFilter(readStateFilter === 'unread' ? 'all' : 'unread')
                    }
                  >
                    <span>未读</span>
                    {typeof payload?.unreadCount === 'number' ? (
                      <span className="pl-tab-count">{payload.unreadCount}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={readStateFilter === 'read'}
                    data-testid="pl-read-tab-read"
                    className={`pl-tab ${readStateFilter === 'read' ? 'is-active' : ''}`}
                    onClick={() =>
                      onChangeReadStateFilter(readStateFilter === 'read' ? 'all' : 'read')
                    }
                  >
                    <span>已读</span>
                  </button>
                </>
              ) : null}
            </>
          )}

          {combinedFilters.followedOnly && effectiveFollowCoverage.followedTotal > 0 ? (
            <span className="pl-follow-coverage-pill" data-testid="pl-follow-coverage-hint">
              已关注 {effectiveFollowCoverage.followedTotal}（已索引{' '}
              {effectiveFollowCoverage.followedIndexed}）
            </span>
          ) : null}

          {(activeCombinedCount > 0 || platformFilter || trimmedSearch) && onClearAllFilters ? (
            <button
              type="button"
              className="pl-btn pl-btn-ghost pl-btn-sm pl-clear-inline-btn"
              data-testid="pl-clear-all-filters-btn"
              onClick={onClearAllFilters}
            >
              清空条件
            </button>
          ) : null}
        </div>
      </div>

      {selectedIds.size > 0 ? (
        <div className="pl-selection-bar" data-testid="pl-selection-bar">
          <span>
            已选 <strong>{selectedIds.size}</strong> 条
            {hiddenSelectedCount > 0 ? `（含当前筛选外 ${hiddenSelectedCount} 条）` : ''}
          </span>
          {hiddenSelectedCount > 0 ? (
            <button type="button" className="pl-btn pl-btn-sm" onClick={onKeepVisibleSelectionOnly}>
              仅保留可见项
            </button>
          ) : null}
          {scopeMode === 'page' ? (
            <>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-selected-backfill-audio-btn"
                disabled={!viewAligned || loading}
                onClick={() => onOpenRowPrecheck('selected', 'audio')}
              >
                <IconWaveform /> 补音频
              </button>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-selected-backfill-zh-btn"
                disabled={!viewAligned || loading}
                onClick={() => onOpenRowPrecheck('selected', 'zh')}
              >
                补中文文案
              </button>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-selected-precheck-btn"
                disabled={!viewAligned || loading}
                onClick={() => onOpenRowPrecheck('selected', 'both')}
              >
                两者都补
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="pl-btn pl-btn-sm"
            disabled={!viewAligned || loading}
            onClick={() => onBatchBookmark(true)}
          >
            <IconBookmark filled /> 本地收藏
          </button>
          {onMarkVisibleRead ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-selected-mark-read-btn"
              disabled={!viewAligned || loading}
              onClick={() => {
                onMarkVisibleRead([...selectedIds]);
                onClearSelection();
              }}
            >
              <IconCheckCircle /> 标为已读
            </button>
          ) : null}
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-sm"
            onClick={onClearSelection}
          >
            清空选择
          </button>
        </div>
      ) : null}

      <div ref={scrollContainerRef} className="pl-scroll" data-testid="pl-posts-scroll">
        {loading && (!viewAligned || posts.length === 0) ? (
          <div style={{ padding: '48px 12px', textAlign: 'center', color: 'var(--pl-muted)' }}>
            <IconRefresh spinning /> 正在读取本地索引...
          </div>
        ) : scopeMode === 'page' && page && !page.subSheetSpreadsheetId ? (
          <div className="pl-empty">
            <h2>该专页尚未绑定子表</h2>
            <p>
              母表「话题导出」列为空或非有效 Google 表格链接。阶段 1
              为只读模式，请在母表绑定已有子表或切回旧版执行采集建表。
            </p>
          </div>
        ) : scopeMode === 'page' &&
          page &&
          page.subIndexedState === 'unindexed' &&
          posts.length === 0 ? (
          <div className="pl-empty">
            <h2>尚未读取该专页子表</h2>
            <p>点击下方按钮只读拉取子表建立本地索引，后续切换列表/画廊/搜索将 0 请求直出。</p>
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              disabled={syncingSubSheet}
              onClick={onSyncPageSubSheet}
            >
              <IconRefresh spinning={syncingSubSheet} />
              <span>{syncingSubSheet ? '正在读取子表...' : '立即读取子表'}</span>
            </button>
          </div>
        ) : posts.length === 0 ? (
          <LibraryPostsEmptyState
            scopeMode={scopeMode}
            indexedPageCount={payload?.indexedPageCount ?? 0}
            followedOnly={combinedFilters.followedOnly}
            followedTotal={effectiveFollowCoverage.followedTotal}
            followedIndexed={effectiveFollowCoverage.followedIndexed}
            followedUnindexed={effectiveFollowCoverage.followedUnindexed}
            followedUnlinked={effectiveFollowCoverage.followedUnlinked}
            trimmedSearch={trimmedSearch}
            platformFilter={platformFilter}
            activeCombinedCount={activeCombinedCount}
            isBatchView={isBatchView}
            groupConfirmedAppendTotal={
              activeGroupResultJob ? activeGroupResultJob.summary.confirmedAppendTotal : null
            }
            unmatchedGroupCount={payload?.unmatchedGroupResults?.length ?? 0}
            onReturnFromGroupResults={onReturnFromGroupResults}
            onToggleFollowedOnly={onToggleFollowedOnly}
            onBackToDirectory={onBackToDirectory}
            onClearAllFilters={onClearAllFilters}
          />
        ) : viewMode === 'gallery' || viewMode === 'copy' ? (
          <LibraryMasonry
            posts={posts}
            viewMode={viewMode}
            selectedIds={selectedIds}
            accountScopePrefix={accountScopePrefix}
            searchQuery={trimmedSearch}
            showFollowToggle={scopeMode !== 'page' && scopeMode !== 'instant'}
            showSourceLibraryTag={
              directories.length > 1 &&
              (scopeMode === 'overview' || scopeMode === 'bookmarks' || scopeMode === 'instant')
            }
            followedPageIds={followedPageIds}
            onToggleFollowPage={onToggleFollowPage}
            onToggleSelect={onToggleSelect}
            onToggleBookmark={onToggleBookmark}
            onToggleRead={onTogglePostRead}
            onCopyPostText={onCopyPostText}
            onOpenPreview={onOpenPreview}
          />
        ) : (
          <div ref={listContainerRef} data-testid="pl-posts-list">
            <div className="pl-post-head">
              <button
                type="button"
                className={`pl-check ${allVisibleSelected ? 'is-on' : ''}`}
                title="全选当前页可见项"
                onClick={onToggleSelectAllVisible}
              >
                {allVisibleSelected ? (
                  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className="pl-check-svg">
                    <path
                      d="M3.5 8.2L6.6 11.3L12.6 4.8"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : null}
              </button>
              <span style={{ textAlign: 'right', paddingRight: 4 }}>原表行</span>
              <span>贴文 / 中文文案</span>
              <span>发布日期</span>
              <span style={{ textAlign: 'right' }}>点赞</span>
              <span className="pl-post-col-comments" style={{ textAlign: 'right' }}>
                留言
              </span>
              <span>音频转写</span>
              <span />
            </div>

            {posts.map((post) => {
              const isSelected = selectedIds.has(post.id);
              const isLocated = locatedPostId === post.id;
              const display = primaryDisplayCopy(post);
              return (
                <div
                  key={post.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(post.id, el);
                    else rowRefs.current.delete(post.id);
                  }}
                  data-testid={`pl-post-row-${post.sheetRowNumber}`}
                  data-post-id={post.id}
                  className={`pl-post-row ${isSelected ? 'is-selected' : ''} ${isLocated ? 'is-located' : ''} ${post.isRead ? 'is-read' : ''}`}
                  onClick={() => {
                    if (viewAligned) onOpenPreview(post);
                  }}
                >
                  <div
                    onClick={(e: MouseEvent) => {
                      e.stopPropagation();
                      if (viewAligned) onToggleSelect(post.id, e.shiftKey);
                    }}
                  >
                    <button
                      type="button"
                      className={`pl-check ${isSelected ? 'is-on' : ''}`}
                      aria-label={`选择第 ${post.sheetRowNumber} 行`}
                      aria-pressed={isSelected}
                    >
                      {isSelected ? (
                        <svg
                          viewBox="0 0 16 16"
                          fill="none"
                          aria-hidden="true"
                          className="pl-check-svg"
                        >
                          <path
                            d="M3.5 8.2L6.6 11.3L12.6 4.8"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      ) : null}
                    </button>
                  </div>

                  <span className="pl-rownum">{post.sheetRowNumber}</span>

                  <div className="pl-post-main">
                    <ListThumb post={post} accountScopePrefix={accountScopePrefix} />
                    <div className="pl-post-copy-col">
                      {trimmedSearch && post.searchHit ? (
                        <div
                          className="pl-post-excerpt"
                          title={post.searchHit.snippet}
                          data-testid={`pl-post-hit-${post.sheetRowNumber}`}
                        >
                          {post.searchHit.isMetadataOnly ? (
                            <>
                              <span
                                className="pl-hit-source-pill pl-hit-source-meta"
                                data-testid={`pl-post-hit-source-${post.sheetRowNumber}`}
                              >
                                {post.searchHit.metaMatchLabels.join(' · ')}
                              </span>
                              <span>{display.text}</span>
                            </>
                          ) : (
                            <>
                              <span
                                className="pl-hit-source-pill"
                                data-testid={`pl-post-hit-source-${post.sheetRowNumber}`}
                              >
                                {post.searchHit.primaryFieldLabel}
                              </span>
                              <HighlightedLiteralText
                                text={buildWidthAwareSnippet(
                                  getMatchedSearchFieldRawText(post, trimmedSearch),
                                  trimmedSearch,
                                  listSnippetUnits,
                                  {
                                    prefixRatio: 0.22,
                                    maxPrefixUnits: listPrefixUnits,
                                  },
                                )}
                                query={trimmedSearch}
                              />
                            </>
                          )}
                        </div>
                      ) : (
                        <div className="pl-post-excerpt" title={display.text}>
                          {display.text}
                        </div>
                      )}
                      <div className="pl-post-tags">
                        {trimmedSearch &&
                        post.searchHit &&
                        !post.searchHit.isMetadataOnly &&
                        post.searchHit.matchCount > 1 ? (
                          <span className="pl-hit-more-count-tag">
                            共 {post.searchHit.matchCount} 处命中
                          </span>
                        ) : null}
                        {scopeMode !== 'page' ? (
                          <span className="pl-post-source-wrap">
                            <span>{post.pageName || post.pageNameZh}</span>
                            {onToggleFollowPage ? (
                              <button
                                type="button"
                                className={`pl-star-inline-btn ${
                                  (followedPageIds?.has(post.pageId) ?? Boolean(post.pageFollowed))
                                    ? 'is-on'
                                    : ''
                                }`}
                                data-testid={`pl-post-follow-btn-${post.sheetRowNumber}`}
                                title={
                                  (followedPageIds?.has(post.pageId) ?? Boolean(post.pageFollowed))
                                    ? '取消关注此专页'
                                    : '关注此专页（仅影响个人筛选）'
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const currently =
                                    followedPageIds?.has(post.pageId) ?? Boolean(post.pageFollowed);
                                  onToggleFollowPage(post.pageId, !currently);
                                }}
                              >
                                <IconStar
                                  filled={
                                    followedPageIds?.has(post.pageId) ?? Boolean(post.pageFollowed)
                                  }
                                />
                              </button>
                            ) : null}
                          </span>
                        ) : null}
                        {post.postType ? <span>{post.postType}</span> : null}
                        {post.viralMultiplier !== undefined &&
                        post.viralMultiplier !== null &&
                        post.viralMultiplier >= 2 ? (
                          <span
                            className={`pl-viral-badge ${post.viralMultiplier >= 5 ? 'is-hot' : 'is-warm'}`}
                            data-testid={`pl-post-viral-${post.sheetRowNumber}`}
                            title={formatViralMultiplierTooltip(post)}
                          >
                            {post.viralMultiplier.toFixed(1)}×
                          </span>
                        ) : null}
                        {!post.hasZhCopy ? <span className="pl-tag-amber">待补中文</span> : null}
                        {post.isDuplicateRow ? (
                          <span className="pl-tag-dup">重复 ID ({post.duplicateGroupSize})</span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <span style={{ fontSize: 12, color: 'var(--pl-text-2)' }}>
                    {formatShortDate(post.publishedAtText, post.publishedAtEpochMs)}
                  </span>

                  <span
                    className={`pl-likes-hero ${(post.likesCount ?? 0) >= 1000 ? 'is-hot' : ''}`}
                    style={{ justifyContent: 'flex-end' }}
                  >
                    <IconHeart />
                    <span className="pl-num-tab">{formatCompactNumber(post.likesCount)}</span>
                  </span>

                  <span
                    className="pl-post-col-comments"
                    style={{ textAlign: 'right', color: 'var(--pl-text-2)' }}
                  >
                    {formatCompactNumber(post.commentsCount)}
                  </span>

                  <span className="pl-state-cell">
                    {post.audioState === 'ready' ? (
                      <span className="pl-state-ok">
                        <IconCheckCircle /> 已转写
                      </span>
                    ) : post.audioState === 'missing' ? (
                      <span className="pl-state-warn">
                        <IconWaveform /> 待补齐
                      </span>
                    ) : post.audioState === 'not_applicable' ? (
                      <span className="pl-state-muted">—</span>
                    ) : (
                      <span className="pl-state-muted">未知</span>
                    )}
                  </span>

                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                      gap: 2,
                    }}
                  >
                    {onTogglePostRead ? (
                      <button
                        type="button"
                        className={`pl-read-btn ${post.isRead ? 'is-read' : ''}`}
                        data-testid={`pl-list-read-btn-${post.sheetRowNumber}`}
                        title={post.isRead ? '已读（点击恢复为未读）' : '标记为已读'}
                        aria-label={post.isRead ? '恢复为未读' : '标记为已读'}
                        aria-pressed={Boolean(post.isRead)}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePostRead(post, !post.isRead);
                        }}
                      >
                        <IconCheckCircle />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`pl-bm-btn ${post.bookmarked ? 'is-on' : ''}`}
                      style={
                        !post.bookmarked && !isPostBookmarkable(post)
                          ? { opacity: 0.45 }
                          : undefined
                      }
                      title={
                        post.bookmarked
                          ? '取消收藏'
                          : isPostBookmarkable(post)
                            ? '本地收藏'
                            : '缺少唯一可靠贴文 ID（无 ID 或重复 ID），暂不支持直接收藏'
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleBookmark(post);
                      }}
                    >
                      <IconBookmark filled={post.bookmarked} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {totalCount > limit ? (
          <div className="pl-pager" data-testid="pl-posts-pager">
            <span>
              第 {offset + 1} – {Math.min(offset + posts.length, totalCount)} 条，共 {totalCount} 条
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                disabled={offset <= 0}
                onClick={() => onChangeOffset(Math.max(0, offset - limit))}
              >
                上一页
              </button>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                disabled={offset + limit >= totalCount}
                onClick={() => onChangeOffset(offset + limit)}
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
