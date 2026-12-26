import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import {
  activateLibraryDirectory,
  createPostLibraryApi,
  fetchInstantCrawlPostsApi,
  fetchLibraryBootstrap,
  fetchLibraryPages,
  fetchLibraryPosts,
  fetchLibraryTasks,
  markLibraryPostsReadApi,
  primaryDisplayCopy,
  recordLibraryPageVisit,
  saveInstantCrawlToLibraryApi,
  toggleLibraryBookmark,
  updateLibraryDirectoryApi,
  type InstantCrawlPostsPayload,
  type LibraryBootstrapPayload,
  type LibraryDirectoryRecord,
  type LibraryKind,
  type LibraryPageRecord,
  type LibraryPageStatusFilter,
  type LibraryPostRecord,
  type LibraryReadStateFilter,
  type LibraryRequestMetrics,
  type LibraryTasksPayload,
} from './library-api.js';
import {
  deriveDirectoryPagesStats,
  filterPagesForActiveGroup,
  mergeBootstrapPreservingPersonal,
  type LibraryRoute,
  type LoadedPostsState,
  type PendingLocateState,
  type ViewReturnSnapshot,
} from './library-app-helpers.js';
import type { QuickImportJobRecord } from './library-group-import-api.js';
import type { ViewQueryGuard } from './library-query-guard.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  applyNamedBoardPostFilter,
  buildExtendedPostsViewKey,
  buildInstantLibraryPayload,
  formatInstantPostsExport,
  mapInstantPostToLibraryRecord,
  type AllPostsSubMode,
  type LibraryCombinedFilterState,
  type LibrarySearchField,
} from './library-reading-api.js';
import type { PreflightModalLaunchContext } from './service-preflight.js';
import { getClient, type PlatformId } from './types.js';
import type { CollectionItemSummaryRecord } from './library-collections-api.js';
import type { CollectionViewQueryState } from './use-library-collections.js';
import type { LibraryGroupsImportController } from './use-library-groups-and-import.js';
import { useLibraryKeyboardShortcuts, useLibraryLiveSync } from './use-library-live-sync.js';
import type { ActiveLibraryTargetSnapshot } from './use-library-sync-actions.js';

export type LibraryExtendedRoute = LibraryRoute | 'overview' | 'instant';
export {
  applyNamedBoardPostFilter,
  buildExtendedPostsViewKey,
  buildInstantLibraryPayload,
  formatInstantPostsExport,
  mapInstantPostToLibraryRecord,
  type AllPostsSubMode,
};

export function useLibraryDataLoader(params: {
  readonly activeDirId: string | null;
  readonly dirRefreshNonce: number;
  readonly dirPagesGuardRef: MutableRefObject<ViewQueryGuard>;
  readonly postsQueryGuardRef: MutableRefObject<ViewQueryGuard>;
  readonly personalMutationGenRef: MutableRefObject<number>;
  readonly setBootstrap: Dispatch<SetStateAction<LibraryBootstrapPayload | null>>;
  readonly setRecentPages: Dispatch<SetStateAction<readonly LibraryPageRecord[]>>;
  readonly setMetrics: Dispatch<SetStateAction<LibraryRequestMetrics | null>>;
  readonly setActiveDirId: Dispatch<SetStateAction<string | null>>;
  readonly setRoute: Dispatch<SetStateAction<LibraryRoute>>;
  readonly setViewMode: Dispatch<SetStateAction<'list' | 'gallery'>>;
  readonly hasUserViewModeRef?: MutableRefObject<boolean>;
  readonly setTasksPayload: Dispatch<SetStateAction<LibraryTasksPayload | null>>;
  readonly setDirPages: Dispatch<SetStateAction<readonly LibraryPageRecord[]>>;
  readonly setLoadedPosts: Dispatch<SetStateAction<LoadedPostsState | null>>;
  readonly setPostsLoading: Dispatch<SetStateAction<boolean>>;
  readonly setDirRefreshNonce: Dispatch<SetStateAction<number>>;
  readonly setServiceSnapshot: Dispatch<SetStateAction<BrowserServiceMatrixSnapshot | null>>;
  readonly notify: (msg: string) => void;
}) {
  const {
    activeDirId,
    dirRefreshNonce,
    dirPagesGuardRef,
    postsQueryGuardRef,
    personalMutationGenRef,
    setBootstrap,
    setRecentPages,
    setMetrics,
    setActiveDirId,
    setRoute,
    setViewMode,
    hasUserViewModeRef,
    setTasksPayload,
    setDirPages,
    setLoadedPosts,
    setPostsLoading,
    setDirRefreshNonce,
    setServiceSnapshot,
    notify,
  } = params;
  const bootstrapReqSeqRef = useRef(0);
  const initialRouteCheckDoneRef = useRef(false);

  const loadBootstrap = useCallback(
    async (refreshAuth = false) => {
      const reqSeq = (bootstrapReqSeqRef.current += 1);
      const startMutGen = personalMutationGenRef.current;
      const data = await fetchLibraryBootstrap(refreshAuth);
      if (reqSeq !== bootstrapReqSeqRef.current) return data;
      setRecentPages(data.recentPages);
      setBootstrap((prev) =>
        mergeBootstrapPreservingPersonal(
          prev,
          data,
          personalMutationGenRef.current !== startMutGen,
        ),
      );
      setMetrics(data.metrics);
      setActiveDirId((prev) => {
        if (prev && data.directories.some((d) => d.id === prev)) return prev;
        return data.activeDirectoryId;
      });
      if (!initialRouteCheckDoneRef.current) {
        initialRouteCheckDoneRef.current = true;
        const active = data.directories.find((d) => d.id === data.activeDirectoryId);
        if (active?.libraryKind === 'post_list') {
          setRoute('all');
          if (!hasUserViewModeRef?.current) {
            setViewMode('gallery');
          }
        }
      }
      return data;
    },
    [
      hasUserViewModeRef,
      personalMutationGenRef,
      setActiveDirId,
      setBootstrap,
      setMetrics,
      setRecentPages,
      setRoute,
      setViewMode,
    ],
  );

  const loadTasks = useCallback(async () => {
    try {
      const data = await fetchLibraryTasks();
      setTasksPayload(data);
    } catch {
      // non-fatal
    }
  }, [setTasksPayload]);

  const loadDirectoryPages = useCallback(
    async (dirId: string) => {
      const token = dirPagesGuardRef.current.beginRequest(dirId);
      const res = await fetchLibraryPages({ directoryId: dirId });
      if (!dirPagesGuardRef.current.isCurrent(token)) return;
      setDirPages(res.pages);
    },
    [dirPagesGuardRef, setDirPages],
  );

  const loadPosts = useCallback(
    async (opts: {
      readonly accountScopePrefix: string | null;
      readonly directoryId: string;
      readonly scopeMode: 'page' | 'all' | 'bookmarks';
      readonly subMode?: AllPostsSubMode;
      readonly libraryIds?: readonly string[];
      readonly readState?: LibraryReadStateFilter;
      readonly randomSeed?: number;
      readonly pageId?: string;
      readonly filter: PostsFilterKind;
      readonly sort: PostsSortKind;
      readonly platform: PlatformId | '';
      readonly search: string;
      readonly searchField?: LibrarySearchField;
      readonly combinedFilters?: LibraryCombinedFilterState;
      readonly offset: number;
      readonly batchId?: string | null;
      readonly backfillBatchId?: string | null;
      readonly groupJobId?: string | null;
    }) => {
      const cf = opts.combinedFilters ?? EMPTY_COMBINED_FILTER_STATE;
      const sf: LibrarySearchField = opts.searchField ?? 'all';
      const viewKey = buildExtendedPostsViewKey({
        accountScopePrefix: opts.accountScopePrefix,
        directoryId: opts.directoryId,
        route: opts.scopeMode,
        subMode: opts.subMode ?? 'single',
        overviewLibIds: opts.libraryIds ?? [],
        readState: opts.readState ?? 'all',
        randomSeed: opts.randomSeed ?? 1,
        pageId: opts.scopeMode === 'page' ? (opts.pageId ?? null) : null,
        filter: opts.filter,
        sort: opts.sort,
        platform: opts.platform,
        search: opts.search,
        searchField: sf,
        combinedFilters: cf,
        offset: opts.offset,
        batchId: opts.batchId ?? null,
        backfillBatchId: opts.backfillBatchId ?? null,
        groupJobId: opts.groupJobId ?? null,
      });
      const token = postsQueryGuardRef.current.beginRequest(viewKey);
      setPostsLoading(true);
      try {
        const effectiveFilter: PostsFilterKind =
          opts.scopeMode === 'bookmarks' ? 'bookmarked' : opts.filter;
        const data = await fetchLibraryPosts({
          directoryId: opts.directoryId,
          ...(opts.libraryIds && opts.libraryIds.length > 0 ? { libraryIds: opts.libraryIds } : {}),
          ...(opts.scopeMode === 'page' && opts.pageId ? { pageId: opts.pageId } : {}),
          ...(opts.scopeMode !== 'page' && cf.pageIds.length > 0 ? { pageIds: cf.pageIds } : {}),
          ...(opts.scopeMode !== 'page' && opts.platform ? { platform: opts.platform } : {}),
          ...(opts.scopeMode !== 'page' && cf.followedOnly ? { followedOnly: true } : {}),
          ...(cf.datePreset !== 'all' ? { datePreset: cf.datePreset } : {}),
          ...(cf.datePreset === 'custom' && cf.dateFromYmd ? { dateFromYmd: cf.dateFromYmd } : {}),
          ...(cf.datePreset === 'custom' && cf.dateToYmd ? { dateToYmd: cf.dateToYmd } : {}),
          ...(cf.minLikes !== null ? { minLikes: cf.minLikes } : {}),
          ...(cf.minComments !== null ? { minComments: cf.minComments } : {}),
          ...(cf.hasZh ? { hasZh: true } : {}),
          ...(cf.hasAudioZh ? { hasAudioZh: true } : {}),
          ...(cf.hasOcrZh ? { hasOcrZh: true } : {}),
          ...(opts.batchId ? { batchId: opts.batchId } : {}),
          ...(opts.backfillBatchId ? { backfillBatchId: opts.backfillBatchId } : {}),
          ...(opts.groupJobId ? { groupJobId: opts.groupJobId } : {}),
          ...(opts.readState && opts.readState !== 'all' ? { readState: opts.readState } : {}),
          ...(opts.sort === 'random' && opts.randomSeed ? { randomSeed: opts.randomSeed } : {}),
          filter: effectiveFilter,
          search: opts.search,
          searchField: sf,
          sort: opts.sort,
          offset: opts.offset,
          limit: 60,
        });
        if (!postsQueryGuardRef.current.isCurrent(token)) return;
        setLoadedPosts({
          viewKey,
          directoryId: opts.directoryId,
          scopeMode: opts.scopeMode,
          pageId: opts.scopeMode === 'page' ? (opts.pageId ?? null) : null,
          payload: data,
        });
      } catch (err) {
        if (!postsQueryGuardRef.current.isCurrent(token)) return;
        notify(err instanceof Error ? err.message : '读取本地贴文索引失败');
      } finally {
        if (postsQueryGuardRef.current.isCurrent(token)) {
          setPostsLoading(false);
        }
      }
    },
    [notify, postsQueryGuardRef, setLoadedPosts, setPostsLoading],
  );

  const handleDirRefreshNeeded = useCallback(
    () => setDirRefreshNonce((n) => n + 1),
    [setDirRefreshNonce],
  );
  useLibraryLiveSync({
    loadBootstrap,
    loadTasks,
    notify,
    onServiceSnapshot: setServiceSnapshot,
    onDirectoryRefreshNeeded: handleDirRefreshNeeded,
  });

  useEffect(() => {
    if (!activeDirId) {
      dirPagesGuardRef.current.setActiveView('');
      setDirPages([]);
      return;
    }
    void loadDirectoryPages(activeDirId).catch(() => {});
  }, [activeDirId, dirRefreshNonce, dirPagesGuardRef, loadDirectoryPages, setDirPages]);

  return { loadBootstrap, loadTasks, loadDirectoryPages, loadPosts };
}

export function useLibraryKeyboardAndNav(params: {
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly route: LibraryRoute;
  readonly activeDirId: string | null;
  readonly dirPages: readonly LibraryPageRecord[];
  readonly followedPageIds: ReadonlySet<string>;
  readonly dirSearch: string;
  readonly dirPlatform: PlatformId | '';
  readonly dirStatus: LibraryPageStatusFilter;
  readonly setDirSearch: (v: string) => void;
  readonly setDirPlatform: (v: PlatformId | '') => void;
  readonly setDirStatus: (v: LibraryPageStatusFilter) => void;
  readonly dirScrollRef: RefObject<HTMLDivElement | null>;
  readonly setRestoreDirScrollTop: (v: number | null) => void;
  readonly setRestoreAnchorNonce: (fn: (n: number) => number) => void;
  readonly activeTargetRef: MutableRefObject<ActiveLibraryTargetSnapshot>;
  readonly pendingLocateRef: MutableRefObject<PendingLocateState | null>;
  readonly lastClickedPostIdRef: MutableRefObject<string | null>;
  readonly groupsImport: LibraryGroupsImportController;
  readonly setActiveDirId: (id: string | null) => void;
  readonly setRoute: (r: LibraryRoute) => void;
  readonly setActivePageId: (id: string | null) => void;
  readonly setLastVisitedPageId: (id: string | null) => void;
  readonly setDirPages: (pages: readonly LibraryPageRecord[]) => void;
  readonly setRecentPages: (pages: readonly LibraryPageRecord[]) => void;
  readonly setSelectedIds: (next: Set<string>) => void;
  readonly setPrecheckState: (v: null) => void;
  readonly setNewlyAddedBatchId: (v: string | null) => void;
  readonly setBackfillBatchId: (v: string | null) => void;
  readonly setReturnViewSnapshot: (v: ViewReturnSnapshot | null) => void;
  readonly setLocatedPostId: (v: string | null) => void;
  readonly setPreviewPostId: (v: string | null) => void;
  readonly setPostFilter: (f: PostsFilterKind) => void;
  readonly setPostSort: (s: PostsSortKind) => void;
  readonly setPostPlatform: (p: PlatformId | '') => void;
  readonly setPostSearch: (q: string) => void;
  readonly setSearchField: (sf: LibrarySearchField) => void;
  readonly setCombinedFilters: (cf: LibraryCombinedFilterState) => void;
  readonly setPostOffset: (n: number) => void;
  readonly setViewMode: (m: 'list' | 'gallery') => void;
  readonly setShowTasks: (v: boolean) => void;
  readonly controlledNav?: {
    readonly setAllPostsSubMode: Dispatch<SetStateAction<AllPostsSubMode>>;
    readonly setOverviewLibIds: Dispatch<SetStateAction<readonly string[]>>;
    readonly setReadStateFilter: Dispatch<SetStateAction<LibraryReadStateFilter>>;
    readonly setRandomSeed: Dispatch<SetStateAction<number>>;
    readonly setIsCopyMode: Dispatch<SetStateAction<boolean>>;
  };
  readonly flushReadingSessionNow: (reason: 'scroll' | 'action' | 'lightbox') => void;
  readonly markUserReadingAction: () => void;
  readonly resetReadingScopeData: () => void;
  readonly clearCollectionReturn: () => void;
  readonly loadBootstrap: (refreshAuth?: boolean) => Promise<LibraryBootstrapPayload>;
  readonly syncUnindexedPageOnOpen: (
    page: LibraryPageRecord,
    dirId: string | null,
  ) => Promise<void>;
  readonly previewOpen: boolean;
  readonly showMoreFilters: boolean;
  readonly showSavePreset: boolean;
  readonly showSavedFilters: boolean;
  readonly precheckOpen: boolean;
  readonly showSettings: boolean;
  readonly showTasks: boolean;
  readonly onClosePreview: () => void;
  readonly onCloseMoreFilters: () => void;
  readonly onCloseSavePreset: () => void;
  readonly onCloseSavedFilters: () => void;
  readonly onClosePrecheck: () => void;
  readonly onCloseSettings: () => void;
  readonly onCloseTasks: () => void;
  readonly visiblePostsRef: RefObject<readonly LibraryPostRecord[]>;
  readonly setLoadedPosts: (
    updater: (prev: LoadedPostsState | null) => LoadedPostsState | null,
  ) => void;
  readonly onRefreshPosts: () => void;
  readonly notify: (msg: string) => void;
}) {
  const {
    searchInputRef,
    route,
    dirPages,
    followedPageIds,
    dirSearch,
    dirPlatform,
    dirStatus,
    setDirSearch,
    setDirPlatform,
    setDirStatus,
    dirScrollRef,
    setRestoreDirScrollTop,
    setRestoreAnchorNonce,
    activeTargetRef,
    pendingLocateRef,
    lastClickedPostIdRef,
    groupsImport,
    setActiveDirId,
    setRoute,
    setActivePageId,
    setLastVisitedPageId,
    setDirPages,
    setRecentPages,
    setSelectedIds,
    setPrecheckState,
    setNewlyAddedBatchId,
    setBackfillBatchId,
    setReturnViewSnapshot,
    setLocatedPostId,
    setPreviewPostId,
    setPostFilter,
    setPostSort,
    setPostPlatform,
    setPostSearch,
    setSearchField,
    setCombinedFilters,
    setPostOffset,
    setViewMode,
    setShowTasks,
    controlledNav,
    flushReadingSessionNow,
    markUserReadingAction,
    resetReadingScopeData,
    clearCollectionReturn,
    loadBootstrap,
    syncUnindexedPageOnOpen,
    previewOpen,
    showMoreFilters,
    showSavePreset,
    showSavedFilters,
    precheckOpen,
    showSettings,
    showTasks,
    onClosePreview,
    onCloseMoreFilters,
    onCloseSavePreset,
    onCloseSavedFilters,
    onClosePrecheck,
    onCloseSettings,
    onCloseTasks,
    visiblePostsRef,
    setLoadedPosts,
    onRefreshPosts,
    notify,
  } = params;

  const [internalAllPostsSubMode, setInternalAllPostsSubMode] = useState<AllPostsSubMode>('single');
  const [internalOverviewLibIds, setInternalOverviewLibIds] = useState<readonly string[]>([]);
  const [internalReadStateFilter, setInternalReadStateFilter] =
    useState<LibraryReadStateFilter>('all');
  const [internalRandomSeed, setInternalRandomSeed] = useState<number>(1);
  const [internalIsCopyMode, setInternalIsCopyMode] = useState<boolean>(false);

  const allPostsSubMode = internalAllPostsSubMode;
  const overviewLibIds = internalOverviewLibIds;
  const readStateFilter = internalReadStateFilter;
  const randomSeed = internalRandomSeed;
  const isCopyMode = internalIsCopyMode;
  const setAllPostsSubMode = controlledNav?.setAllPostsSubMode ?? setInternalAllPostsSubMode;
  const setOverviewLibIds = controlledNav?.setOverviewLibIds ?? setInternalOverviewLibIds;
  const setReadStateFilter = controlledNav?.setReadStateFilter ?? setInternalReadStateFilter;
  const setRandomSeed = controlledNav?.setRandomSeed ?? setInternalRandomSeed;
  const setIsCopyMode = controlledNav?.setIsCopyMode ?? setInternalIsCopyMode;

  const [addLibraryOpen, setAddLibraryOpen] = useState(false);
  const [editingLibrary, setEditingLibrary] = useState<LibraryDirectoryRecord | null>(null);
  const [instantCrawlOpen, setInstantCrawlOpen] = useState(false);
  const [preflightContext, setPreflightContext] = useState<PreflightModalLaunchContext | null>(
    null,
  );
  const [instantData, setInstantData] = useState<InstantCrawlPostsPayload | null>(null);
  const [instantLoading, setInstantLoading] = useState(false);
  const [selectedInstantJobId, setSelectedInstantJobId] = useState<string | null>(null);
  const [saveInstantModalOpen, setSaveInstantModalOpen] = useState(false);
  const [saveInstantPostKeys, setSaveInstantPostKeys] = useState<readonly string[]>([]);
  const [savingInstantToLib, setSavingInstantToLib] = useState(false);

  useLibraryKeyboardShortcuts({
    searchInputRef,
    previewOpen,
    showMoreFilters,
    showSavePreset,
    showSavedFilters,
    precheckOpen,
    showSettings,
    showTasks,
    onClosePreview,
    onCloseMoreFilters,
    onCloseSavePreset,
    onCloseSavedFilters,
    onClosePrecheck,
    onCloseSettings,
    onCloseTasks,
  });

  const refreshInstantCrawl = useCallback(async (jobIdOverride?: string | null) => {
    if (!getClient()) return;
    setInstantLoading(true);
    try {
      const res = await fetchInstantCrawlPostsApi({
        ...(jobIdOverride ? { jobId: jobIdOverride } : {}),
        limit: 200,
      });
      setInstantData(res);
    } catch {
      // non-fatal when offline or unstubbed
    } finally {
      setInstantLoading(false);
    }
  }, []);

  const handleMarkPostsRead = useCallback(
    async (postIds: readonly string[], read: boolean) => {
      const cleanIds = [...new Set(postIds.filter(Boolean))];
      if (cleanIds.length === 0) return;
      const idSet = new Set(cleanIds);
      const nowMs = Date.now();
      let deltaUnread = 0;

      setLoadedPosts((prev) => {
        if (!prev) return prev;
        const nextPosts = prev.payload.posts.map((p) => {
          if (!idSet.has(p.id)) return p;
          const wasRead = Boolean(p.isRead);
          if (wasRead !== read) {
            deltaUnread += read ? -1 : 1;
          }
          return { ...p, isRead: read, readAtMs: read ? nowMs : null };
        });
        const nextUnread =
          typeof prev.payload.unreadCount === 'number'
            ? Math.max(0, prev.payload.unreadCount + deltaUnread)
            : undefined;
        return {
          ...prev,
          payload: {
            ...prev.payload,
            posts: nextPosts,
            ...(nextUnread !== undefined ? { unreadCount: nextUnread } : {}),
          },
        };
      });

      try {
        await markLibraryPostsReadApi({ postIds: cleanIds, read });
      } catch {
        // non-fatal in case endpoint is stubbed
      }
    },
    [setLoadedPosts],
  );

  const handleCopyPostText = useCallback(
    async (post: LibraryPostRecord) => {
      const display = primaryDisplayCopy(post);
      if (!display.text.trim()) return;
      try {
        await getClient()?.copyText(display.text);
      } catch {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(display.text);
        }
      }
      notify('已复制文案');
      if (!post.isRead) {
        void handleMarkPostsRead([post.id], true);
      }
    },
    [handleMarkPostsRead, notify],
  );

  const handleCopyAllInstantFormat = useCallback(
    async (posts: readonly LibraryPostRecord[], format: 'tsv' | 'csv' | 'json') => {
      const text = formatInstantPostsExport(posts, format);
      try {
        await getClient()?.copyText(text);
      } catch {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        }
      }
      notify(`已复制 ${posts.length} 条即时采集（${format.toUpperCase()}）`);
    },
    [notify],
  );

  const dirDerived = useMemo(
    () =>
      deriveDirectoryPagesStats({
        dirPages,
        followedPageIds,
        dirSearch,
        dirPlatform,
        dirStatus,
      }),
    [dirPages, followedPageIds, dirSearch, dirPlatform, dirStatus],
  );

  const displayedDirPages = useMemo(
    () =>
      groupsImport.activeGroup
        ? filterPagesForActiveGroup({
            dirPages,
            activeGroup: groupsImport.activeGroup,
            groupSubTab: groupsImport.groupSubTab,
            dirSearch,
            dirPlatform,
          })
        : dirDerived.filtered,
    [
      dirPages,
      groupsImport.activeGroup,
      groupsImport.groupSubTab,
      dirSearch,
      dirPlatform,
      dirDerived.filtered,
    ],
  );

  const resetPostsSubView = useCallback(() => {
    setLoadedPosts(() => null);
    setSelectedIds(new Set());
    lastClickedPostIdRef.current = null;
    setPreviewPostId(null);
    setPrecheckState(null);
    setPostFilter('all');
    setPostPlatform('');
    setPostSearch('');
    setSearchField('all');
    setCombinedFilters(EMPTY_COMBINED_FILTER_STATE);
    setPostOffset(0);
    setNewlyAddedBatchId(null);
    setBackfillBatchId(null);
    setReturnViewSnapshot(null);
    setLocatedPostId(null);
    pendingLocateRef.current = null;
  }, [
    lastClickedPostIdRef,
    pendingLocateRef,
    setBackfillBatchId,
    setCombinedFilters,
    setLoadedPosts,
    setLocatedPostId,
    setNewlyAddedBatchId,
    setPostFilter,
    setPostOffset,
    setPostPlatform,
    setPostSearch,
    setPrecheckState,
    setPreviewPostId,
    setReturnViewSnapshot,
    setSearchField,
    setSelectedIds,
  ]);

  const handleOpenNonPageRoute = useCallback(
    (
      nextRoute: 'all' | 'bookmarks',
      nextFilter?: PostsFilterKind,
      nextMode?: 'gallery' | 'copy',
      nextSort?: PostsSortKind,
      nextSubMode: AllPostsSubMode = 'single',
    ) => {
      flushReadingSessionNow('action');
      markUserReadingAction();
      setLoadedPosts(() => null);
      setPreviewPostId(null);
      setPrecheckState(null);
      setAllPostsSubMode(nextSubMode);
      setRoute(nextRoute);
      setSelectedIds(new Set());
      setNewlyAddedBatchId(null);
      setBackfillBatchId(null);
      groupsImport.setActiveGroupResultJobId(null);
      setReturnViewSnapshot(null);
      clearCollectionReturn();
      if (nextFilter !== undefined) setPostFilter(nextFilter);
      if (nextMode === 'copy') {
        setIsCopyMode(true);
      } else if (nextMode) {
        setIsCopyMode(false);
        setViewMode(nextMode);
      }
      if (nextSort) setPostSort(nextSort);
      setPostOffset(0);
    },
    [
      clearCollectionReturn,
      flushReadingSessionNow,
      groupsImport,
      markUserReadingAction,
      setBackfillBatchId,
      setLoadedPosts,
      setNewlyAddedBatchId,
      setPostFilter,
      setPostOffset,
      setPostSort,
      setPrecheckState,
      setPreviewPostId,
      setReturnViewSnapshot,
      setRoute,
      setSelectedIds,
      setViewMode,
    ],
  );

  const handleSwitchDirectoryClean = useCallback(
    async (nextId: string, kindOverride?: LibraryKind) => {
      flushReadingSessionNow('action');
      await activateLibraryDirectory(nextId);
      resetPostsSubView();
      setDirPages([]);
      setRecentPages([]);
      setActiveDirId(nextId);
      setAllPostsSubMode('single');
      if (kindOverride === 'post_list') {
        setRoute('all');
      } else {
        setRoute('directory');
      }
      setActivePageId(null);
      setLastVisitedPageId(null);
      clearCollectionReturn();
      resetReadingScopeData();
      const boot = await loadBootstrap(false);
      const matched = boot.directories.find((d) => d.id === nextId);
      if (!kindOverride && matched?.libraryKind === 'post_list') {
        setRoute('all');
      }
    },
    [
      clearCollectionReturn,
      flushReadingSessionNow,
      loadBootstrap,
      resetPostsSubView,
      resetReadingScopeData,
      setActiveDirId,
      setActivePageId,
      setDirPages,
      setLastVisitedPageId,
      setRecentPages,
      setRoute,
      setViewMode,
    ],
  );

  const handleOpenGroupResults = useCallback(
    (job: QuickImportJobRecord) => {
      flushReadingSessionNow('action');
      groupsImport.setGroupResultReturnAnchor({
        activeGroupId: groupsImport.activeGroupId,
        groupSubTab: groupsImport.groupSubTab,
        dirSearch,
        dirPlatform,
        dirStatus,
        selectedPageIds: [...groupsImport.selectedPageIds],
        scrollTop: dirScrollRef.current?.scrollTop ?? 0,
      });
      resetPostsSubView();
      setAllPostsSubMode('single');
      setPostSort('published_desc');
      setIsCopyMode(false);
      setViewMode('gallery');
      setRoute('all');
      setShowTasks(false);
      groupsImport.setActiveGroupResultJobId(job.id);
    },
    [
      dirPlatform,
      dirScrollRef,
      dirSearch,
      dirStatus,
      flushReadingSessionNow,
      groupsImport,
      resetPostsSubView,
      setPostSort,
      setRoute,
      setShowTasks,
      setViewMode,
    ],
  );

  const handleReturnFromGroupResults = useCallback(() => {
    const anchor = groupsImport.groupResultReturnAnchor;
    groupsImport.setActiveGroupResultJobId(null);
    groupsImport.setGroupResultReturnAnchor(null);
    setLoadedPosts(() => null);
    setPreviewPostId(null);
    setRoute('directory');
    if (anchor) {
      groupsImport.setActiveGroupId(anchor.activeGroupId);
      groupsImport.setGroupSubTab(anchor.groupSubTab);
      setDirSearch(anchor.dirSearch);
      setDirPlatform(anchor.dirPlatform);
      setDirStatus(anchor.dirStatus);
      groupsImport.setSelectedPageIds(new Set(anchor.selectedPageIds));
      setRestoreDirScrollTop(anchor.scrollTop);
      setRestoreAnchorNonce((n) => n + 1);
    }
  }, [
    groupsImport,
    setDirPlatform,
    setDirSearch,
    setDirStatus,
    setLoadedPosts,
    setPreviewPostId,
    setRestoreAnchorNonce,
    setRestoreDirScrollTop,
    setRoute,
  ]);

  const handleReturnToDirectory = useCallback(() => {
    flushReadingSessionNow('action');
    const wasInSubView = activeTargetRef.current.route !== 'directory';
    activeTargetRef.current = { ...activeTargetRef.current, route: 'directory' };
    groupsImport.setActiveGroupResultJobId(null);
    setAllPostsSubMode('single');
    setRoute('directory');
    setLoadedPosts(() => null);
    setPreviewPostId(null);
    setPrecheckState(null);
    setNewlyAddedBatchId(null);
    setBackfillBatchId(null);
    setReturnViewSnapshot(null);
    setLocatedPostId(null);
    pendingLocateRef.current = null;
    if (wasInSubView) {
      setRestoreAnchorNonce((n) => n + 1);
    }
  }, [
    activeTargetRef,
    flushReadingSessionNow,
    groupsImport,
    pendingLocateRef,
    setBackfillBatchId,
    setLoadedPosts,
    setLocatedPostId,
    setNewlyAddedBatchId,
    setPrecheckState,
    setPreviewPostId,
    setRestoreAnchorNonce,
    setReturnViewSnapshot,
    setRoute,
  ]);

  const handleOpenPage = useCallback(
    async (page: LibraryPageRecord) => {
      flushReadingSessionNow('action');
      markUserReadingAction();
      const targetDirId = activeTargetRef.current.activeDirId;
      groupsImport.setActiveGroupResultJobId(null);
      if (
        activeTargetRef.current.activePageId !== page.id ||
        activeTargetRef.current.route !== 'page'
      ) {
        resetPostsSubView();
      }
      activeTargetRef.current = {
        ...activeTargetRef.current,
        route: 'page',
        activePageId: page.id,
        postFilter: 'all',
        postSearch: '',
        searchField: 'all',
        combinedFilters: EMPTY_COMBINED_FILTER_STATE,
        postOffset: 0,
      };
      setAllPostsSubMode('single');
      setActivePageId(page.id);
      setLastVisitedPageId(page.id);
      setRoute('page');

      if (targetDirId) {
        void recordLibraryPageVisit(targetDirId, page.id)
          .then((r) => {
            if (activeTargetRef.current.activeDirId === targetDirId) {
              setRecentPages(r.recentPages);
            }
          })
          .catch(() => {});
      }
      await syncUnindexedPageOnOpen(page, targetDirId);
    },
    [
      activeTargetRef,
      flushReadingSessionNow,
      groupsImport,
      markUserReadingAction,
      resetPostsSubView,
      setActivePageId,
      setLastVisitedPageId,
      setRecentPages,
      setRoute,
      syncUnindexedPageOnOpen,
    ],
  );

  const showReadOnlyUpdateTip = useCallback(
    (pageName?: string) => {
      notify(
        `${pageName ? `「${pageName}」：` : ''}当前处于阶段 1 只读贴文库体验，已禁用远端写入与采集；如需采集请点击右上角「工作台模式」。`,
      );
    },
    [notify],
  );

  const handleCreateLibrary = useCallback(
    async (input: {
      readonly kind: LibraryKind;
      readonly name: string;
      readonly spreadsheetUrl: string;
    }) => {
      const res = await createPostLibraryApi(input);
      await handleSwitchDirectoryClean(res.directory.id, res.directory.libraryKind ?? input.kind);
      notify(
        `已创建${input.kind === 'post_list' ? '自建贴文库' : '专页目录库'}「${res.directory.name}」`,
      );
    },
    [handleSwitchDirectoryClean, notify],
  );

  const handleOpenAddLibrary = useCallback(() => {
    setEditingLibrary(null);
    setAddLibraryOpen(true);
  }, []);

  const handleOpenEditLibrary = useCallback((dir: LibraryDirectoryRecord) => {
    setEditingLibrary(dir);
    setAddLibraryOpen(true);
  }, []);

  const handleCloseAddOrEditLibrary = useCallback(() => {
    setAddLibraryOpen(false);
    setEditingLibrary(null);
  }, []);

  const handleUpdateLibrary = useCallback(
    async (input: {
      readonly directoryId: string;
      readonly name: string;
      readonly spreadsheetUrl: string;
    }) => {
      const res = await updateLibraryDirectoryApi(input);
      await loadBootstrap(false);
      notify(
        res.linkChanged
          ? `已更新「${res.directory.name}」名称与表格链接（如需拉取新表请点「读表到本机」）`
          : `已更新库名称为「${res.directory.name}」`,
      );
    },
    [loadBootstrap, notify],
  );

  const handleOpenSaveInstantToLibrary = useCallback((postIds: readonly string[]) => {
    setSaveInstantPostKeys(postIds);
    setSaveInstantModalOpen(true);
  }, []);

  const handleConfirmSaveInstantToLibrary = useCallback(
    async (targetDirectoryId: string) => {
      if (!targetDirectoryId || savingInstantToLib) return;
      setSavingInstantToLib(true);
      try {
        const keySet = new Set(saveInstantPostKeys);
        const mapped = (instantData?.posts ?? []).map((p, idx) => ({
          raw: p,
          id: mapInstantPostToLibraryRecord(p, idx).id,
        }));
        const chosenPosts =
          keySet.size > 0
            ? mapped.filter((m) => keySet.has(m.id)).map((m) => m.raw)
            : (instantData?.posts ?? []);
        const res = await saveInstantCrawlToLibraryApi({
          targetDirectoryId,
          ...(selectedInstantJobId ? { jobId: selectedInstantJobId } : {}),
          posts: chosenPosts,
        });
        setSaveInstantModalOpen(false);
        notify(`已收进自建库（保存 ${res.savedCount} 条）`);
        onRefreshPosts();
      } catch (err) {
        notify(err instanceof Error ? err.message : '收进贴文库失败');
      } finally {
        setSavingInstantToLib(false);
      }
    },
    [
      instantData?.posts,
      notify,
      onRefreshPosts,
      saveInstantPostKeys,
      savingInstantToLib,
      selectedInstantJobId,
    ],
  );

  const instantBatches = useMemo(() => {
    const jobs = instantData?.jobs ?? [];
    return jobs.map((j) => ({
      jobId: j.id,
      label: `${j.platform.toUpperCase()} (${j.extractedPosts})`,
      count: j.extractedPosts,
    }));
  }, [instantData?.jobs]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (preflightContext) {
          ev.preventDefault();
          setPreflightContext(null);
          return;
        }
        if (saveInstantModalOpen) {
          ev.preventDefault();
          setSaveInstantModalOpen(false);
          return;
        }
        if (instantCrawlOpen) {
          ev.preventDefault();
          setInstantCrawlOpen(false);
          return;
        }
        if (addLibraryOpen) {
          ev.preventDefault();
          setAddLibraryOpen(false);
          setEditingLibrary(null);
          return;
        }
      }
      const target = ev.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      const currentVisible = visiblePostsRef.current ?? [];
      if (
        !isInput &&
        (ev.key === 'e' || ev.key === 'E') &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        route !== 'directory' &&
        currentVisible.length > 0
      ) {
        const unreadIds = currentVisible.filter((p) => !p.isRead).map((p) => p.id);
        if (unreadIds.length > 0) {
          ev.preventDefault();
          void handleMarkPostsRead(unreadIds, true);
          notify(`已将本页 ${unreadIds.length} 条标为已读`);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    addLibraryOpen,
    handleMarkPostsRead,
    instantCrawlOpen,
    notify,
    preflightContext,
    route,
    saveInstantModalOpen,
    visiblePostsRef,
  ]);

  return {
    allPostsSubMode,
    setAllPostsSubMode,
    overviewLibIds,
    setOverviewLibIds,
    readStateFilter,
    setReadStateFilter,
    randomSeed,
    setRandomSeed,
    isCopyMode,
    setIsCopyMode,
    dirDerived,
    displayedDirPages,
    resetPostsSubView,
    handleOpenNonPageRoute,
    handleSwitchDirectoryClean,
    handleOpenGroupResults,
    handleReturnFromGroupResults,
    handleReturnToDirectory,
    handleOpenPage,
    showReadOnlyUpdateTip,
    addLibraryOpen,
    setAddLibraryOpen,
    editingLibrary,
    handleOpenAddLibrary,
    handleOpenEditLibrary,
    handleCloseAddOrEditLibrary,
    handleUpdateLibrary,
    instantCrawlOpen,
    setInstantCrawlOpen,
    preflightContext,
    setPreflightContext,
    instantData,
    instantLoading,
    instantBatches,
    selectedInstantJobId,
    setSelectedInstantJobId,
    saveInstantModalOpen,
    setSaveInstantModalOpen,
    saveInstantPostKeys,
    savingInstantToLib,
    refreshInstantCrawl,
    handleMarkPostsRead,
    handleCopyPostText,
    handleCopyAllInstantFormat,
    handleCreateLibrary,
    handleOpenSaveInstantToLibrary,
    handleConfirmSaveInstantToLibrary,
  };
}

export function useLibraryPostsFetchEffect(params: {
  readonly currentViewKey: string;
  readonly postsRefreshNonce: number;
  readonly isInstantView: boolean;
  readonly accountScopePrefix: string | null;
  readonly queryDirectoryId: string | null;
  readonly route: LibraryRoute;
  readonly subMode: AllPostsSubMode;
  readonly overviewLibIds: readonly string[];
  readonly readStateFilter: LibraryReadStateFilter;
  readonly randomSeed: number;
  readonly activePageId: string | null;
  readonly postFilter: PostsFilterKind;
  readonly postSort: PostsSortKind;
  readonly postPlatform: PlatformId | '';
  readonly postSearch: string;
  readonly searchField: LibrarySearchField;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly postOffset: number;
  readonly newlyAddedBatchId: string | null;
  readonly backfillBatchId: string | null;
  readonly activeGroupResultJobId: string | null;
  readonly postsQueryGuardRef: MutableRefObject<ViewQueryGuard>;
  readonly setPostsLoading: Dispatch<SetStateAction<boolean>>;
  readonly loadPosts: (opts: {
    readonly accountScopePrefix: string | null;
    readonly directoryId: string;
    readonly scopeMode: 'page' | 'all' | 'bookmarks';
    readonly subMode?: AllPostsSubMode;
    readonly libraryIds?: readonly string[];
    readonly readState?: LibraryReadStateFilter;
    readonly randomSeed?: number;
    readonly pageId?: string;
    readonly filter: PostsFilterKind;
    readonly sort: PostsSortKind;
    readonly platform: PlatformId | '';
    readonly search: string;
    readonly searchField?: LibrarySearchField;
    readonly combinedFilters?: LibraryCombinedFilterState;
    readonly offset: number;
    readonly batchId?: string | null;
    readonly backfillBatchId?: string | null;
    readonly groupJobId?: string | null;
  }) => Promise<void>;
}) {
  const {
    currentViewKey,
    postsRefreshNonce,
    isInstantView,
    accountScopePrefix,
    queryDirectoryId,
    route,
    subMode,
    overviewLibIds,
    readStateFilter,
    randomSeed,
    activePageId,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    combinedFilters,
    postOffset,
    newlyAddedBatchId,
    backfillBatchId,
    activeGroupResultJobId,
    postsQueryGuardRef,
    setPostsLoading,
    loadPosts,
  } = params;

  useEffect(() => {
    postsQueryGuardRef.current.setActiveView(currentViewKey);
    if (isInstantView) return;
    if (!queryDirectoryId || route === 'directory' || (route === 'page' && !activePageId)) {
      setPostsLoading(false);
      return;
    }
    setPostsLoading(true);
    const timer = setTimeout(
      () => {
        void loadPosts({
          accountScopePrefix,
          directoryId: queryDirectoryId,
          scopeMode: route,
          subMode,
          ...(route === 'all' && subMode === 'overview' && overviewLibIds.length > 0
            ? { libraryIds: overviewLibIds }
            : {}),
          readState: readStateFilter,
          randomSeed,
          ...(route === 'page' && activePageId ? { pageId: activePageId } : {}),
          filter: postFilter,
          sort: postSort,
          platform: postPlatform,
          search: postSearch,
          searchField,
          combinedFilters,
          offset: postOffset,
          batchId: newlyAddedBatchId,
          backfillBatchId,
          groupJobId: activeGroupResultJobId,
        });
      },
      postSearch.trim() ? 140 : 0,
    );
    return () => clearTimeout(timer);
  }, [
    currentViewKey,
    postsRefreshNonce,
    isInstantView,
    accountScopePrefix,
    queryDirectoryId,
    route,
    subMode,
    overviewLibIds,
    readStateFilter,
    randomSeed,
    activePageId,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    combinedFilters,
    postOffset,
    newlyAddedBatchId,
    backfillBatchId,
    activeGroupResultJobId,
    postsQueryGuardRef,
    setPostsLoading,
    loadPosts,
  ]);
}

export function useLibraryBookmarkHandlers(params: {
  readonly activeDirId: string | null;
  readonly queryDirectoryId: string | null;
  readonly route: LibraryRoute;
  readonly collections: {
    readonly query: CollectionViewQueryState;
    readonly folders: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly lastUsedBoardId: string | null;
    readonly showSaveBoardToast: (toast: {
      readonly itemSummary: CollectionItemSummaryRecord | null;
      readonly boardId: string | null;
      readonly boardName: string;
    }) => void;
    readonly ensurePostCollectionItem?: (
      directoryId: string,
      sourceRecordId: string,
    ) => Promise<CollectionItemSummaryRecord | null>;
    readonly setFolderMembership?: (
      folderId: string,
      itemId: string,
      member: boolean,
    ) => Promise<CollectionItemSummaryRecord | null>;
    readonly loadItems: (q: CollectionViewQueryState) => Promise<void>;
    readonly refreshSummary: () => Promise<void>;
  };
  readonly rawHandleToggleBookmark: (p: LibraryPostRecord) => Promise<void>;
  readonly rawHandleBatchBookmark: (bm: boolean) => Promise<void>;
  readonly handleMarkPostsRead: (postIds: readonly string[], read: boolean) => Promise<void>;
  readonly setPostsRefreshNonce: Dispatch<SetStateAction<number>>;
  readonly notify: (msg: string) => void;
}) {
  const {
    activeDirId,
    queryDirectoryId,
    route,
    collections,
    rawHandleToggleBookmark,
    rawHandleBatchBookmark,
    handleMarkPostsRead,
    setPostsRefreshNonce,
    notify,
  } = params;

  const handleToggleBookmark = useCallback(
    async (p: LibraryPostRecord) => {
      if (p.directoryId === 'instant') {
        notify('即时采集结果请先点「收进自建贴文库」后再收藏到画板');
        return;
      }
      const targetDir = p.directoryId || activeDirId;
      if (p.directoryId && p.directoryId !== queryDirectoryId && targetDir) {
        try {
          await toggleLibraryBookmark(targetDir, p.id, !p.bookmarked);
          setPostsRefreshNonce((n) => n + 1);
        } catch (err) {
          notify(err instanceof Error ? err.message : '收藏操作失败');
          return;
        }
      } else {
        await rawHandleToggleBookmark(p);
      }

      if (!p.bookmarked) {
        const board = collections.folders.find((f) => f.id === collections.lastUsedBoardId);
        let itemSummary: CollectionItemSummaryRecord | null = null;
        if (targetDir && collections.ensurePostCollectionItem) {
          try {
            itemSummary = await collections.ensurePostCollectionItem(targetDir, p.id);
            if (itemSummary && board && collections.setFolderMembership) {
              itemSummary =
                (await collections.setFolderMembership(board.id, itemSummary.id, true)) ??
                itemSummary;
            }
          } catch {
            // non-fatal if collection endpoint is unavailable in isolated test
          }
        }
        collections.showSaveBoardToast({
          itemSummary,
          boardId: board?.id ?? null,
          boardName: board?.name ?? '全部收藏',
        });
      }
      if (!p.isRead) {
        void handleMarkPostsRead([p.id], true);
      }
      if (
        route === 'bookmarks' &&
        collections.query.itemType === 'post' &&
        collections.query.postViewMode === 'studio'
      ) {
        void collections.loadItems(collections.query);
      } else {
        void collections.refreshSummary();
      }
    },
    [
      activeDirId,
      collections,
      handleMarkPostsRead,
      notify,
      queryDirectoryId,
      rawHandleToggleBookmark,
      route,
      setPostsRefreshNonce,
    ],
  );

  const handleBatchBookmark = useCallback(
    async (bm: boolean) => {
      await rawHandleBatchBookmark(bm);
      if (
        route === 'bookmarks' &&
        collections.query.itemType === 'post' &&
        collections.query.postViewMode === 'studio'
      ) {
        void collections.loadItems(collections.query);
      } else {
        void collections.refreshSummary();
      }
    },
    [rawHandleBatchBookmark, collections, route],
  );

  return { handleToggleBookmark, handleBatchBookmark };
}
