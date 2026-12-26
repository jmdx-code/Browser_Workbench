import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { PlatformId } from './types.js';
import {
  locateLibraryPost,
  type LibraryPageRecord,
  type LibraryPostRecord,
} from './library-api.js';
import {
  buildLocatePostStub,
  captureVisiblePostAnchor,
  type LibraryRoute,
  type LoadedPostsState,
  type PendingLocateState,
  type ViewReturnSnapshot,
} from './library-app-helpers.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  type LibraryCombinedFilterState,
  type LibrarySearchField,
} from './library-reading-api.js';
import type { WriteBatchRecord } from './library-write-api.js';

export interface ActiveTargetSnapshotRef {
  accountScopePrefix: string | null;
  activeDirId: string | null;
  route: LibraryRoute;
  activePageId: string | null;
  postFilter: PostsFilterKind;
  postSort: PostsSortKind;
  postPlatform: PlatformId | '';
  postSearch: string;
  searchField: LibrarySearchField;
  combinedFilters: LibraryCombinedFilterState;
  postOffset: number;
}

export function useLibraryLocate(params: {
  readonly route: LibraryRoute;
  readonly activePage: LibraryPageRecord | null;
  readonly activePageId: string | null;
  readonly viewMode: 'list' | 'gallery';
  readonly postFilter: PostsFilterKind;
  readonly postSort: PostsSortKind;
  readonly postPlatform: PlatformId | '';
  readonly postSearch: string;
  readonly searchField: LibrarySearchField;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly postOffset: number;
  readonly selectedIds: ReadonlySet<string>;
  readonly newlyAddedBatchId: string | null;
  readonly backfillBatchId: string | null;
  readonly returnViewSnapshot: ViewReturnSnapshot | null;
  readonly postsScrollRef: MutableRefObject<HTMLDivElement | null>;
  readonly activeTargetRef: MutableRefObject<ActiveTargetSnapshotRef>;
  readonly pendingLocateRef: MutableRefObject<PendingLocateState | null>;
  readonly locateSeqRef: MutableRefObject<number>;
  readonly lastClickedPostIdRef: MutableRefObject<string | null>;
  readonly setReturnViewSnapshot: Dispatch<SetStateAction<ViewReturnSnapshot | null>>;
  readonly setLoadedPosts: Dispatch<SetStateAction<LoadedPostsState | null>>;
  readonly setSelectedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setPreviewPostId: Dispatch<SetStateAction<string | null>>;
  readonly setPrecheckState: Dispatch<
    SetStateAction<{
      readonly mode: 'selected' | 'spec';
      readonly fieldGroup: 'audio' | 'copy' | 'both';
    } | null>
  >;
  readonly setShowTasks: Dispatch<SetStateAction<boolean>>;
  readonly setNewlyAddedBatchId: Dispatch<SetStateAction<string | null>>;
  readonly setBackfillBatchId: Dispatch<SetStateAction<string | null>>;
  readonly setActivePageId: Dispatch<SetStateAction<string | null>>;
  readonly setLastVisitedPageId: Dispatch<SetStateAction<string | null>>;
  readonly setRoute: Dispatch<SetStateAction<LibraryRoute>>;
  readonly setViewMode: Dispatch<SetStateAction<'list' | 'gallery'>>;
  readonly setPostFilter: Dispatch<SetStateAction<PostsFilterKind>>;
  readonly setPostSearch: Dispatch<SetStateAction<string>>;
  readonly setSearchField: Dispatch<SetStateAction<LibrarySearchField>>;
  readonly setCombinedFilters: Dispatch<SetStateAction<LibraryCombinedFilterState>>;
  readonly setPostPlatform: Dispatch<SetStateAction<PlatformId | ''>>;
  readonly setPostSort: Dispatch<SetStateAction<PostsSortKind>>;
  readonly setPostOffset: Dispatch<SetStateAction<number>>;
  readonly setLocatedPostId: Dispatch<SetStateAction<string | null>>;
  readonly setLocateRequestNonce: Dispatch<SetStateAction<number>>;
  readonly queueAnchorRestore: (anchor: {
    readonly anchorPostRowId: string | null;
    readonly anchorOffsetTop: number;
    readonly fallbackScrollTop: number;
    readonly startedAtMs: number;
  }) => void;
  readonly notify: (msg: string) => void;
}) {
  const {
    route,
    activePage,
    activePageId,
    viewMode,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    combinedFilters,
    postOffset,
    selectedIds,
    newlyAddedBatchId,
    backfillBatchId,
    returnViewSnapshot,
    postsScrollRef,
    activeTargetRef,
    pendingLocateRef,
    locateSeqRef,
    lastClickedPostIdRef,
    setReturnViewSnapshot,
    setLoadedPosts,
    setSelectedIds,
    setPreviewPostId,
    setPrecheckState,
    setShowTasks,
    setNewlyAddedBatchId,
    setBackfillBatchId,
    setActivePageId,
    setLastVisitedPageId,
    setRoute,
    setViewMode,
    setPostFilter,
    setPostSearch,
    setSearchField,
    setCombinedFilters,
    setPostPlatform,
    setPostSort,
    setPostOffset,
    setLocatedPostId,
    setLocateRequestNonce,
    queueAnchorRestore,
    notify,
  } = params;

  const handleLocateRendered = useCallback(
    (postId: string) => {
      const pending = pendingLocateRef.current;
      if (!pending || pending.postId !== postId || pending.confirmed) return;
      pending.confirmed = true;
      const pageNum = Math.floor(pending.offset / 60) + 1;
      notify(
        `已定位至「${pending.pageName}」原表第 ${pending.sheetRowNumber} 行（第 ${pageNum} 页）`,
      );
    },
    [notify, pendingLocateRef],
  );

  const captureCurrentViewSnapshot = useCallback((): ViewReturnSnapshot => {
    const label =
      route === 'directory'
        ? '专页目录'
        : route === 'page'
          ? `${activePage?.pageName || activePage?.pageNameZh || '当前专页'} · ${viewMode === 'gallery' ? '画廊' : '列表'}`
          : route === 'bookmarks'
            ? '我的收藏'
            : `全部贴文 · ${viewMode === 'gallery' ? '画廊' : '列表'}`;
    const anchor = captureVisiblePostAnchor(postsScrollRef.current);
    return {
      route,
      activePageId,
      viewMode,
      postFilter,
      postSort,
      postPlatform,
      postSearch,
      searchField,
      combinedFilters,
      postOffset,
      scrollTop: anchor.scrollTop,
      anchorPostRowId: anchor.anchorPostRowId,
      anchorOffsetTop: anchor.anchorOffsetTop,
      selectedIds: [...selectedIds],
      newlyAddedBatchId,
      backfillBatchId,
      label,
    };
  }, [
    route,
    activePage,
    activePageId,
    viewMode,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    combinedFilters,
    postOffset,
    selectedIds,
    newlyAddedBatchId,
    backfillBatchId,
    postsScrollRef,
  ]);

  const handleLocateInSubSheet = useCallback(
    async (post: LibraryPostRecord) => {
      const dirId = post.directoryId || activeTargetRef.current.activeDirId;
      if (!dirId) return;
      if (!returnViewSnapshot && activeTargetRef.current.route !== 'directory') {
        setReturnViewSnapshot(captureCurrentViewSnapshot());
      }
      setPreviewPostId(null);
      const seq = (locateSeqRef.current += 1);
      try {
        const located = await locateLibraryPost({
          directoryId: dirId,
          pageId: post.pageId,
          postRowId: post.id,
          sort: 'row_desc',
          limit: 60,
        });
        if (seq !== locateSeqRef.current) return;
        if (!located.found) {
          notify('本地索引中未找到该贴文，请先刷新子表后再定位');
          return;
        }
        const switchingPage =
          activeTargetRef.current.route !== 'page' ||
          activeTargetRef.current.activePageId !== post.pageId;
        if (switchingPage) {
          setLoadedPosts(null);
          setSelectedIds(new Set());
          lastClickedPostIdRef.current = null;
          setPrecheckState(null);
        }
        setNewlyAddedBatchId(null);
        setBackfillBatchId(null);
        pendingLocateRef.current = {
          postId: post.id,
          pageId: post.pageId,
          pageName: post.pageName || post.pageNameZh || '子表',
          sheetRowNumber: located.sheetRowNumber ?? post.sheetRowNumber,
          offset: located.offset,
          confirmed: false,
        };
        activeTargetRef.current = {
          ...activeTargetRef.current,
          route: 'page',
          activePageId: post.pageId,
          postFilter: 'all',
          postSearch: '',
          searchField: 'all',
          combinedFilters: EMPTY_COMBINED_FILTER_STATE,
          postPlatform: '',
          postSort: 'row_desc',
          postOffset: located.offset,
        };
        setActivePageId(post.pageId);
        setLastVisitedPageId(post.pageId);
        setRoute('page');
        setViewMode('list');
        setPostFilter('all');
        setPostSearch('');
        setSearchField('all');
        setCombinedFilters(EMPTY_COMBINED_FILTER_STATE);
        setPostPlatform('');
        setPostSort('row_desc');
        setPostOffset(located.offset);
        setLocatedPostId(post.id);
        setLocateRequestNonce((n) => n + 1);
      } catch (err) {
        if (seq !== locateSeqRef.current) return;
        notify(`定位失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [
      activeTargetRef,
      captureCurrentViewSnapshot,
      lastClickedPostIdRef,
      locateSeqRef,
      notify,
      pendingLocateRef,
      returnViewSnapshot,
      setActivePageId,
      setBackfillBatchId,
      setCombinedFilters,
      setLastVisitedPageId,
      setLoadedPosts,
      setLocateRequestNonce,
      setLocatedPostId,
      setNewlyAddedBatchId,
      setPostFilter,
      setPostOffset,
      setPostPlatform,
      setPostSearch,
      setPostSort,
      setPrecheckState,
      setPreviewPostId,
      setReturnViewSnapshot,
      setRoute,
      setSearchField,
      setSelectedIds,
      setViewMode,
    ],
  );

  const handleReturnPreviousView = useCallback(() => {
    const snap = returnViewSnapshot;
    setReturnViewSnapshot(null);
    if (!snap) {
      setNewlyAddedBatchId(null);
      setBackfillBatchId(null);
      return;
    }
    queueAnchorRestore({
      anchorPostRowId: snap.anchorPostRowId,
      anchorOffsetTop: snap.anchorOffsetTop,
      fallbackScrollTop: snap.scrollTop,
      startedAtMs: Date.now(),
    });
    setLoadedPosts(null);
    setLocatedPostId(null);
    pendingLocateRef.current = null;
    setRoute(snap.route);
    setActivePageId(snap.activePageId);
    setViewMode(snap.viewMode);
    setPostFilter(snap.postFilter);
    setPostSort(snap.postSort);
    setPostPlatform(snap.postPlatform);
    setPostSearch(snap.postSearch);
    setSearchField(snap.searchField);
    setCombinedFilters(snap.combinedFilters);
    setPostOffset(snap.postOffset);
    setNewlyAddedBatchId(snap.newlyAddedBatchId);
    setBackfillBatchId(snap.backfillBatchId);
    setSelectedIds(new Set(snap.selectedIds));
  }, [
    pendingLocateRef,
    queueAnchorRestore,
    returnViewSnapshot,
    setActivePageId,
    setBackfillBatchId,
    setCombinedFilters,
    setLoadedPosts,
    setLocatedPostId,
    setNewlyAddedBatchId,
    setPostFilter,
    setPostOffset,
    setPostPlatform,
    setPostSearch,
    setPostSort,
    setReturnViewSnapshot,
    setRoute,
    setSearchField,
    setSelectedIds,
    setViewMode,
  ]);

  const openBatchResultsView = useCallback(
    (kind: 'newly_added' | 'backfill', batch: WriteBatchRecord) => {
      if (
        !returnViewSnapshot &&
        (kind === 'backfill' || activeTargetRef.current.route !== 'directory')
      ) {
        setReturnViewSnapshot(captureCurrentViewSnapshot());
      }
      setShowTasks(false);
      setPreviewPostId(null);
      setPrecheckState(null);
      setLoadedPosts(null);
      setSelectedIds(new Set());
      setRoute('all');
      setActivePageId(null);
      setNewlyAddedBatchId(kind === 'newly_added' ? batch.id : null);
      setBackfillBatchId(kind === 'backfill' ? batch.id : null);
      setPostFilter('all');
      setPostPlatform('');
      setPostSearch('');
      setSearchField('all');
      setCombinedFilters(EMPTY_COMBINED_FILTER_STATE);
      setPostOffset(0);
    },
    [
      activeTargetRef,
      captureCurrentViewSnapshot,
      returnViewSnapshot,
      setActivePageId,
      setBackfillBatchId,
      setCombinedFilters,
      setLoadedPosts,
      setNewlyAddedBatchId,
      setPostFilter,
      setPostOffset,
      setPostPlatform,
      setPostSearch,
      setPrecheckState,
      setPreviewPostId,
      setReturnViewSnapshot,
      setRoute,
      setSearchField,
      setSelectedIds,
      setShowTasks,
    ],
  );

  const handleOpenNewlyAddedBatch = useCallback(
    (batch: WriteBatchRecord) => openBatchResultsView('newly_added', batch),
    [openBatchResultsView],
  );

  const handleOpenBackfillBatch = useCallback(
    (batch: WriteBatchRecord) => openBatchResultsView('backfill', batch),
    [openBatchResultsView],
  );

  const handleLocateBackfillRow = useCallback(
    async (target: {
      readonly pageId: string;
      readonly pageName: string;
      readonly sourceRecordId: string;
      readonly postId: string;
      readonly sheetRowNumber: number | null;
    }) => {
      const dirId = activeTargetRef.current.activeDirId;
      if (!dirId) return;
      if (!returnViewSnapshot) {
        setReturnViewSnapshot(captureCurrentViewSnapshot());
      }
      setShowTasks(false);
      await handleLocateInSubSheet(
        buildLocatePostStub({
          directoryId: dirId,
          pageId: target.pageId,
          pageName: target.pageName,
          platform: activePage?.platform ?? 'facebook',
          sourceRecordId: target.sourceRecordId,
          postId: target.postId,
          sheetRowNumber: target.sheetRowNumber,
        }),
      );
    },
    [
      activePage?.platform,
      activeTargetRef,
      captureCurrentViewSnapshot,
      handleLocateInSubSheet,
      returnViewSnapshot,
      setReturnViewSnapshot,
      setShowTasks,
    ],
  );

  return {
    handleLocateRendered,
    handleLocateInSubSheet,
    handleReturnPreviousView,
    handleOpenNewlyAddedBatch,
    handleOpenBackfillBatch,
    handleLocateBackfillRow,
  };
}
