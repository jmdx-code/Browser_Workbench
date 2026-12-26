import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { getClient, type PlatformId } from './types.js';
import {
  buildLibraryThumbUrl,
  deleteLibraryDirectory,
  fetchLibraryMetrics,
  type LibraryBootstrapPayload,
  type LibraryPageRecord,
  type LibraryPageStatusFilter,
  type LibraryPostRecord,
  type LibraryReadStateFilter,
  type LibraryRequestMetrics,
  type LibraryTasksPayload,
} from './library-api.js';
import { createViewQueryGuard } from './library-query-guard.js';
import { LibraryAppBar } from './library-app-bar.js';
import { LibraryDirectoryView } from './library-directory-view.js';
import { LibraryAppOverlays, LibraryUnauthorizedGate } from './library-app-overlays.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import {
  EMPTY_PRE_INDEX_STATUS,
  captureVisiblePostAnchor,
  deriveWriteBatchHudState,
  readSavedLibraryViewPrefs,
  writeSavedLibraryViewPrefs,
  type LibraryRoute,
  type LoadedPostsState,
  type PendingLocateState,
  type SavedLibraryViewPrefs,
  type ViewReturnSnapshot,
} from './library-app-helpers.js';
import { LibraryBottomBar } from './library-bottom-bar.js';
import { pauseWriteBatchApi } from './library-write-api.js';
import { useLibraryGroupsAndImport } from './use-library-groups-and-import.js';
import { buildCollectionVisualThumbUrl, apiSetPostCollection } from './library-collections-api.js';
import { LibraryCollectionsView } from './library-collections-view.js';
import { useLibraryCollections } from './use-library-collections.js';
import { useCollectionNavigation } from './use-collection-navigation.js';
import { useLibraryLocate } from './use-library-locate.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  type LibraryCombinedFilterState,
  type LibrarySearchField,
} from './library-reading-api.js';
import { useLibraryReadingState, type LibraryReadingTarget } from './use-library-reading-state.js';
import { countOnlineReadyServices, useSettledWritePostsRefresh } from './use-library-live-sync.js';
import { useLibrarySyncActions } from './use-library-sync-actions.js';
import { useLibraryPostActions } from './use-library-post-actions.js';
import { LibrarySidebar } from './library-sidebar.js';
import {
  LibraryPostsView,
  type PostsFilterKind,
  type PostsSortKind,
} from './library-posts-view.js';
import type { PreflightModalLaunchContext } from './service-preflight.js';
import {
  applyNamedBoardPostFilter,
  buildExtendedPostsViewKey,
  buildInstantLibraryPayload,
  type AllPostsSubMode,
  useLibraryBookmarkHandlers,
  useLibraryDataLoader,
  useLibraryKeyboardAndNav,
  useLibraryPostsFetchEffect,
} from './use-library-keyboard-and-nav.js';

const SIDE_COLLAPSED_KEY = 'wb_post_library_side_collapsed_v1';

export interface LibraryAppProps {
  readonly onSwitchToLegacy: () => void;
}

export function LibraryApp({ onSwitchToLegacy }: LibraryAppProps): ReactElement {
  const [bootstrap, setBootstrap] = useState<LibraryBootstrapPayload | null>(null);
  const [recentPages, setRecentPages] = useState<readonly LibraryPageRecord[]>([]);
  const [activeDirId, setActiveDirId] = useState<string | null>(null);
  const [route, setRoute] = useState<LibraryRoute>('directory');
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [lastVisitedPageId, setLastVisitedPageId] = useState<string | null>(null);
  const [sideCollapsed, setSideCollapsed] = useState<boolean>(() => {
    try {
      return (
        typeof window !== 'undefined' && window.localStorage?.getItem(SIDE_COLLAPSED_KEY) === '1'
      );
    } catch {
      return false;
    }
  });

  const [dirPages, setDirPages] = useState<readonly LibraryPageRecord[]>([]);
  const [dirRefreshNonce, setDirRefreshNonce] = useState(0);
  const [restoreAnchorNonce, setRestoreAnchorNonce] = useState(0);
  const [dirSearch, setDirSearch] = useState('');
  const [dirPlatform, setDirPlatform] = useState<PlatformId | ''>('');
  const [dirStatus, setDirStatus] = useState<LibraryPageStatusFilter>('all');
  const [syncingDir, setSyncingDir] = useState(false);
  const [syncingPageId, setSyncingPageId] = useState<string | null>(null);

  const initialViewPrefsRef = useRef<SavedLibraryViewPrefs | null>(null);
  if (initialViewPrefsRef.current === null) {
    initialViewPrefsRef.current = readSavedLibraryViewPrefs();
  }
  const initialViewPrefs = initialViewPrefsRef.current;
  const hasUserViewModeRef = useRef<boolean>(initialViewPrefs.viewMode !== undefined);
  const hasUserSortRef = useRef<boolean>(initialViewPrefs.postSort !== undefined);

  const [loadedPosts, setLoadedPosts] = useState<LoadedPostsState | null>(null);
  const [postsLoading, setPostsLoading] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'gallery'>(
    initialViewPrefs.viewMode === 'gallery' ? 'gallery' : 'list',
  );
  const [postFilter, setPostFilter] = useState<PostsFilterKind>('all');
  const [postSort, setPostSort] = useState<PostsSortKind>(
    initialViewPrefs.postSort ?? 'published_desc',
  );
  const [postPlatform, setPostPlatform] = useState<PlatformId | ''>(
    initialViewPrefs.postPlatform ?? '',
  );
  const [postSearch, setPostSearch] = useState('');
  const [searchField, setSearchField] = useState<LibrarySearchField>('all');
  const [combinedFilters, setCombinedFilters] = useState<LibraryCombinedFilterState>(
    EMPTY_COMBINED_FILTER_STATE,
  );
  const [postOffset, setPostOffset] = useState(0);
  const [newlyAddedBatchId, setNewlyAddedBatchId] = useState<string | null>(null);
  const [backfillBatchId, setBackfillBatchId] = useState<string | null>(null);
  const [returnViewSnapshot, setReturnViewSnapshot] = useState<ViewReturnSnapshot | null>(null);
  const [postsRefreshNonce, setPostsRefreshNonce] = useState(0);
  const [updatingPageTarget, setUpdatingPageTarget] = useState<LibraryPageRecord | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const lastClickedPostIdRef = useRef<string | null>(null);
  const [locatedPostId, setLocatedPostId] = useState<string | null>(null);
  const [locateRequestNonce, setLocateRequestNonce] = useState(0);
  const pendingLocateRef = useRef<PendingLocateState | null>(null);
  const locateSeqRef = useRef(0);
  const postsQueryGuardRef = useRef(createViewQueryGuard(''));
  const dirPagesGuardRef = useRef(createViewQueryGuard(''));
  const postsScrollRef = useRef<HTMLDivElement | null>(null);
  const dirScrollRef = useRef<HTMLDivElement | null>(null);
  const collectionsScrollRef = useRef<HTMLDivElement | null>(null);
  const visiblePostsRef = useRef<readonly LibraryPostRecord[]>([]);
  const [restoreDirScrollTop, setRestoreDirScrollTop] = useState<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeTargetRef = useRef({
    accountScopePrefix: null as string | null,
    activeDirId: null as string | null,
    route: 'directory' as LibraryRoute,
    activePageId: null as string | null,
    postFilter: 'all' as PostsFilterKind,
    postSort: 'published_desc' as PostsSortKind,
    postPlatform: '' as PlatformId | '',
    postSearch: '',
    searchField: 'all' as LibrarySearchField,
    combinedFilters: EMPTY_COMBINED_FILTER_STATE,
    postOffset: 0,
  });

  const [previewPostId, setPreviewPostId] = useState<string | null>(null);
  const [precheckState, setPrecheckState] = useState<{
    readonly mode: 'selected' | 'spec';
    readonly fieldGroup: BackfillFieldGroup;
  } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showTasks, setShowTasks] = useState(false);
  const [tasksPayload, setTasksPayload] = useState<LibraryTasksPayload | null>(null);
  const [metrics, setMetrics] = useState<LibraryRequestMetrics | null>(null);
  const [serviceSnapshot, setServiceSnapshot] = useState<BrowserServiceMatrixSnapshot | null>(null);
  const [preflightBridge, setPreflightBridge] = useState<PreflightModalLaunchContext | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
    try {
      getClient()?.toast(msg);
    } catch {
      // ignore if outside iframe
    }
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 4200);
    return () => clearTimeout(t);
  }, [toastMsg]);

  useEffect(() => {
    try {
      window.localStorage?.setItem(SIDE_COLLAPSED_KEY, sideCollapsed ? '1' : '0');
    } catch {
      // ignore
    }
  }, [sideCollapsed]);

  const personalMutationGenRef = useRef(0);
  const markPersonalStateMutated = useCallback(() => {
    personalMutationGenRef.current += 1;
  }, []);

  const { loadBootstrap, loadTasks, loadDirectoryPages, loadPosts } = useLibraryDataLoader({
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
  });

  const activeDirectory = useMemo(
    () => bootstrap?.directories.find((d) => d.id === activeDirId) ?? null,
    [bootstrap, activeDirId],
  );

  const handleApplyReadingTarget = useCallback((target: LibraryReadingTarget) => {
    setLoadedPosts(null);
    setLocatedPostId(null);
    pendingLocateRef.current = null;
    setPrecheckState(null);
    setNewlyAddedBatchId(null);
    setBackfillBatchId(null);
    setReturnViewSnapshot(null);
    if (target.clearSelection) {
      setSelectedIds(new Set());
      lastClickedPostIdRef.current = null;
    }
    setRoute(target.route);
    setActivePageId(target.pageId);
    if (target.pageId) setLastVisitedPageId(target.pageId);
    if (target.viewMode && target.viewMode !== 'copy') setViewMode(target.viewMode);
    setPostFilter(target.filter);
    setPostSort(target.sort);
    setPostPlatform(target.platform);
    setPostSearch(target.search);
    setPostOffset(target.offset);
    setPreviewPostId(target.previewPostId ?? null);
  }, []);

  const handleReloadCurrentPostsIfFollowed = useCallback(
    () => setPostsRefreshNonce((n) => n + 1),
    [],
  );

  const groupsImport = useLibraryGroupsAndImport({
    accountScopePrefix: bootstrap?.accountScopePrefix ?? null,
    activeDirId,
    dirPages,
    sandboxWritable: Boolean(bootstrap?.sandbox?.activeDirectoryWritable),
    serviceSnapshot,
    onOpenPreflight: setPreflightBridge,
    onNotify: notify,
    onRefreshAfterWrite: () => {
      void loadTasks();
      void loadBootstrap(false);
      setDirRefreshNonce((n) => n + 1);
      setPostsRefreshNonce((n) => n + 1);
    },
  });

  const {
    handleSyncDirectory,
    handleSyncActivePage,
    handleConnectDirectory,
    syncUnindexedPageOnOpen,
    handleStartBatchIndex,
    handleStopBatchIndex,
  } = useLibrarySyncActions({
    activeTargetRef,
    setSyncingDir,
    setSyncingPageId,
    setMetrics,
    setActiveDirId,
    setRoute,
    loadBootstrap,
    loadTasks,
    loadDirectoryPages,
    loadPosts,
    notify,
  });

  const collections = useLibraryCollections({
    activeDirectoryId: activeDirId,
    useGlobalScope: true,
    accountScopePrefix: bootstrap?.accountScopePrefix ?? null,
    isBookmarksRoute: route === 'bookmarks',
    onNotify: notify,
    onWholePostChanged: () => {
      void loadBootstrap(false);
      setPostsRefreshNonce((n) => n + 1);
    },
  });

  const collectionNav = useCollectionNavigation({
    activeDirId,
    route,
    collectionQuery: collections.query,
    collectionItemsCount: collections.items.length,
    collectionsLoading: collections.loading,
    collectionsScrollRef,
    setCollectionQuery: collections.setQuery,
    closeCollectionDetail: collections.closeItemDetail,
    onNavigateToLocatedPost: ({ pageId, pageName, postId, sheetRowNumber, offset }) => {
      setLoadedPosts(null);
      setSelectedIds(new Set());
      lastClickedPostIdRef.current = null;
      groupsImport.setActiveGroupResultJobId(null);
      pendingLocateRef.current = {
        postId,
        pageId,
        pageName,
        sheetRowNumber,
        offset,
        confirmed: false,
      };
      activeTargetRef.current = {
        ...activeTargetRef.current,
        route: 'page',
        activePageId: pageId,
        postFilter: 'all',
        postSearch: '',
        searchField: 'all',
        combinedFilters: EMPTY_COMBINED_FILTER_STATE,
        postPlatform: '',
        postSort: 'row_desc',
        postOffset: offset,
      };
      setActivePageId(pageId);
      setLastVisitedPageId(pageId);
      setRoute('page');
      setViewMode('list');
      setPostSort('row_desc');
      setPostOffset(offset);
      setLocatedPostId(postId);
      setLocateRequestNonce((n) => n + 1);
      setPreviewPostId(postId);
    },
    onReturnToBookmarksRoute: () => {
      setPreviewPostId(null);
      setLocatedPostId(null);
      pendingLocateRef.current = null;
      setRoute('bookmarks');
      setPostFilter('bookmarked');
    },
    onNotify: notify,
  });

  const noopReading = useRef({
    flushReadingSessionNow: (_r: 'scroll' | 'action' | 'lightbox') => {},
    markUserReadingAction: () => {},
    resetScopeData: () => {},
    followedPageIds: new Set<string>(),
  });

  const [allPostsSubMode, setAllPostsSubMode] = useState<AllPostsSubMode>('single');
  const [overviewLibIds, setOverviewLibIds] = useState<readonly string[]>([]);
  const [readStateFilter, setReadStateFilter] = useState<LibraryReadStateFilter>(
    initialViewPrefs.readStateFilter ?? 'all',
  );
  const [randomSeed, setRandomSeed] = useState<number>(1);
  const [isCopyMode, setIsCopyMode] = useState<boolean>(initialViewPrefs.viewMode === 'copy');

  const effectivePostsDirectoryId =
    route === 'bookmarks' || (route === 'all' && allPostsSubMode === 'overview')
      ? 'all'
      : activeDirId;

  const currentViewKey = useMemo(
    () =>
      buildExtendedPostsViewKey({
        accountScopePrefix: bootstrap?.accountScopePrefix ?? null,
        directoryId: effectivePostsDirectoryId,
        route,
        subMode: allPostsSubMode,
        overviewLibIds,
        readState: readStateFilter,
        randomSeed,
        pageId: activePageId,
        filter: postFilter,
        sort: postSort,
        platform: postPlatform,
        search: postSearch,
        searchField,
        combinedFilters,
        offset: postOffset,
        batchId: newlyAddedBatchId,
        backfillBatchId,
        groupJobId: groupsImport.activeGroupResultJobId,
      }),
    [
      bootstrap?.accountScopePrefix,
      effectivePostsDirectoryId,
      route,
      allPostsSubMode,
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
      groupsImport.activeGroupResultJobId,
    ],
  );

  const nav = useLibraryKeyboardAndNav({
    searchInputRef,
    route,
    activeDirId,
    dirPages,
    followedPageIds: noopReading.current.followedPageIds,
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
    controlledNav: {
      setAllPostsSubMode,
      setOverviewLibIds,
      setReadStateFilter,
      setRandomSeed,
      setIsCopyMode,
    },
    flushReadingSessionNow: (r) => noopReading.current.flushReadingSessionNow(r),
    markUserReadingAction: () => noopReading.current.markUserReadingAction(),
    resetReadingScopeData: () => noopReading.current.resetScopeData(),
    clearCollectionReturn: collectionNav.clearCollectionReturn,
    loadBootstrap,
    syncUnindexedPageOnOpen,
    previewOpen: Boolean(previewPostId),
    showMoreFilters: false,
    showSavePreset: false,
    showSavedFilters: false,
    precheckOpen: Boolean(precheckState),
    showSettings,
    showTasks,
    onClosePreview: () => setPreviewPostId(null),
    onCloseMoreFilters: () => {},
    onCloseSavePreset: () => {},
    onCloseSavedFilters: () => {},
    onClosePrecheck: () => setPrecheckState(null),
    onCloseSettings: () => setShowSettings(false),
    onCloseTasks: () => setShowTasks(false),
    visiblePostsRef,
    setLoadedPosts,
    onRefreshPosts: () => setPostsRefreshNonce((n) => n + 1),
    notify,
  });

  useEffect(() => {
    if (preflightBridge) {
      nav.setPreflightContext(preflightBridge);
      setPreflightBridge(null);
    }
  }, [preflightBridge, nav]);

  const isInstantView = route === 'all' && allPostsSubMode === 'instant';
  const queryDirectoryId =
    route === 'bookmarks' || (route === 'all' && allPostsSubMode === 'overview')
      ? 'all'
      : activeDirId;

  const rawPostsPayload = useMemo(() => {
    if (isInstantView) {
      return buildInstantLibraryPayload({
        rawPosts: nav.instantData?.posts ?? [],
        search: postSearch,
        platform: postPlatform,
        filter: postFilter,
        sort: postSort,
        offset: postOffset,
        randomSeed,
      });
    }
    if (!loadedPosts || route === 'directory') return null;
    if (loadedPosts.directoryId !== queryDirectoryId || loadedPosts.scopeMode !== route) {
      return null;
    }
    if (route === 'page' && loadedPosts.pageId !== activePageId) return null;
    return loadedPosts.payload;
  }, [
    isInstantView,
    nav.instantData?.posts,
    randomSeed,
    postSearch,
    postPlatform,
    postFilter,
    postSort,
    postOffset,
    loadedPosts,
    route,
    queryDirectoryId,
    activePageId,
  ]);

  const postsPayload = useMemo(
    () =>
      applyNamedBoardPostFilter(
        rawPostsPayload,
        route,
        collections.activeBoardId,
        collections.items,
      ),
    [rawPostsPayload, route, collections.activeBoardId, collections.items],
  );

  const isPostsViewAligned = useMemo(() => {
    if (isInstantView) return !nav.instantLoading;
    return route !== 'directory' && loadedPosts !== null && loadedPosts.viewKey === currentViewKey;
  }, [isInstantView, nav.instantLoading, route, loadedPosts, currentViewKey]);

  const activePage = useMemo(() => {
    if (route !== 'page' || !activePageId) return null;
    const fromPayload =
      postsPayload?.page && postsPayload.page.id === activePageId ? postsPayload.page : null;
    const fromDir = dirPages.find((p) => p.id === activePageId) ?? null;
    const fromRecent = recentPages.find((p) => p.id === activePageId) ?? null;
    return fromPayload ?? fromDir ?? fromRecent ?? null;
  }, [route, activePageId, postsPayload, dirPages, recentPages]);

  const visiblePosts = postsPayload?.posts ?? [];
  visiblePostsRef.current = visiblePosts;
  const effectiveViewMode: 'list' | 'gallery' | 'copy' = isCopyMode ? 'copy' : viewMode;

  const globalBoardCovers = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const scopePrefix = bootstrap?.accountScopePrefix ?? null;
    const pushUrl = (url: string) => {
      const clean = url.trim();
      if (!clean || seen.has(clean) || out.length >= 3) return;
      seen.add(clean);
      out.push(clean);
    };
    for (const folder of collections.folders) {
      for (const c of folder.coverImages ?? []) {
        pushUrl(c);
      }
    }
    for (const item of collections.items) {
      if (item.itemType === 'visual' && item.hasVisualSource) {
        pushUrl(buildCollectionVisualThumbUrl(item.id, scopePrefix));
      } else if (item.sourceRecordId) {
        pushUrl(buildLibraryThumbUrl('post', item.sourceRecordId, scopePrefix));
      }
    }
    for (const p of rawPostsPayload?.posts ?? []) {
      if (p.bookmarked && p.hasThumb) {
        pushUrl(buildLibraryThumbUrl('post', p.id, scopePrefix));
      }
    }
    return out;
  }, [
    bootstrap?.accountScopePrefix,
    collections.folders,
    collections.items,
    rawPostsPayload?.posts,
  ]);

  const reading = useLibraryReadingState({
    bootstrap,
    activeDirId,
    route,
    activePageId,
    activePage,
    dirPages,
    viewMode: effectiveViewMode,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    setSearchField,
    combinedFilters,
    setCombinedFilters,
    postOffset,
    newlyAddedBatchId,
    backfillBatchId,
    isPostsViewAligned,
    visiblePosts,
    previewPostId,
    postsScrollRef,
    notify,
    onApplyReadingTarget: handleApplyReadingTarget,
    onReloadCurrentPostsIfFollowed: handleReloadCurrentPostsIfFollowed,
    onPersonalStateMutated: markPersonalStateMutated,
  });

  noopReading.current = {
    flushReadingSessionNow: reading.flushReadingSessionNow,
    markUserReadingAction: reading.markUserReadingAction,
    resetScopeData: () => {
      reading.setFollowedPageIdsList([]);
      reading.setSavedFilters([]);
      reading.setLastReadingSession(null);
    },
    followedPageIds: reading.followedPageIds,
  };

  activeTargetRef.current = {
    accountScopePrefix: bootstrap?.accountScopePrefix ?? null,
    activeDirId,
    route,
    activePageId,
    postFilter,
    postSort,
    postPlatform,
    postSearch,
    searchField,
    combinedFilters,
    postOffset,
  };

  useLibraryPostsFetchEffect({
    currentViewKey,
    postsRefreshNonce,
    isInstantView,
    accountScopePrefix: bootstrap?.accountScopePrefix ?? null,
    queryDirectoryId,
    route,
    subMode: allPostsSubMode,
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
    activeGroupResultJobId: groupsImport.activeGroupResultJobId,
    postsQueryGuardRef,
    setPostsLoading,
    loadPosts,
  });

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (reading.showMoreFilters) reading.setShowMoreFilters(false);
      else if (reading.showSavePreset) reading.setShowSavePreset(false);
      else if (reading.showSavedFilters) reading.setShowSavedFilters(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reading]);

  const selectedIdsList = useMemo(() => [...selectedIds].sort(), [selectedIds]);

  const handleChangeViewMode = useCallback(
    (nextMode: 'list' | 'gallery' | 'copy') => {
      if (nextMode === effectiveViewMode) return;
      const anchor = captureVisiblePostAnchor(postsScrollRef.current);
      reading.markUserReadingAction();
      reading.queueAnchorRestore({
        anchorPostRowId: anchor.anchorPostRowId,
        anchorOffsetTop: anchor.anchorOffsetTop,
        fallbackScrollTop: anchor.scrollTop,
        startedAtMs: Date.now(),
      });
      if (nextMode === 'copy') {
        setIsCopyMode(true);
      } else {
        setIsCopyMode(false);
        setViewMode(nextMode);
      }
      hasUserViewModeRef.current = true;
      writeSavedLibraryViewPrefs({ viewMode: nextMode });
    },
    [effectiveViewMode, reading],
  );

  const {
    handleToggleSelect,
    handleToggleSelectAllVisible,
    handleToggleBookmark: rawHandleToggleBookmark,
    handleBatchBookmark: rawHandleBatchBookmark,
  } = useLibraryPostActions({
    activeDirId: queryDirectoryId,
    isPostsViewAligned,
    postsPayload,
    selectedIds,
    setSelectedIds,
    lastClickedPostIdRef,
    setLoadedPosts,
    activeTargetRef,
    loadPosts,
    notify,
  });

  const { handleToggleBookmark, handleBatchBookmark } = useLibraryBookmarkHandlers({
    activeDirId,
    queryDirectoryId,
    route,
    collections,
    rawHandleToggleBookmark,
    rawHandleBatchBookmark,
    handleMarkPostsRead: nav.handleMarkPostsRead,
    setPostsRefreshNonce,
    notify,
  });

  const {
    handleLocateRendered,
    handleLocateInSubSheet,
    handleReturnPreviousView,
    handleOpenNewlyAddedBatch,
    handleOpenBackfillBatch,
    handleLocateBackfillRow,
  } = useLibraryLocate({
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
    setSelectedIds: (next) =>
      setSelectedIds((prev) => new Set(typeof next === 'function' ? next(prev) : next)),
    setPreviewPostId,
    setPrecheckState: (next) => {
      if (next === null) {
        setPrecheckState(null);
        return;
      }
      setPrecheckState((prev) => {
        if (typeof next !== 'function') {
          const fg: BackfillFieldGroup = next.fieldGroup === 'copy' ? 'zh' : next.fieldGroup;
          return { mode: next.mode, fieldGroup: fg };
        }
        const cur =
          prev && (prev.fieldGroup === 'audio' || prev.fieldGroup === 'both')
            ? { mode: prev.mode, fieldGroup: prev.fieldGroup }
            : null;
        const out = next(cur);
        if (!out) return null;
        const fg: BackfillFieldGroup = out.fieldGroup === 'copy' ? 'zh' : out.fieldGroup;
        return { mode: out.mode, fieldGroup: fg };
      });
    },
    setShowTasks,
    setNewlyAddedBatchId,
    setBackfillBatchId,
    setActivePageId,
    setLastVisitedPageId,
    setRoute,
    setViewMode: (next) => {
      setIsCopyMode(false);
      setViewMode(next);
    },
    setPostFilter,
    setPostSearch,
    setSearchField,
    setCombinedFilters,
    setPostPlatform,
    setPostSort,
    setPostOffset,
    setLocatedPostId,
    setLocateRequestNonce,
    queueAnchorRestore: reading.queueAnchorRestore,
    notify,
  });

  const previewIndex = previewPostId ? visiblePosts.findIndex((p) => p.id === previewPostId) : -1;
  const previewPost = previewIndex >= 0 ? (visiblePosts[previewIndex] ?? null) : null;
  const onlineServiceCount = useMemo(
    () => countOnlineReadyServices(serviceSnapshot),
    [serviceSnapshot],
  );

  const {
    activeTaskCount,
    writeBatches,
    quarantineRecords,
    activeWriteBatch,
    latestNewlyAddedBatch,
    latestBackfillBatch,
    newlyAddedBatch,
    backfillViewBatch,
    errorTaskCount,
    preIndex,
    sandboxStatus,
    sandboxWritable,
  } = useMemo(
    () => deriveWriteBatchHudState({ bootstrap, tasksPayload, newlyAddedBatchId, backfillBatchId }),
    [bootstrap, tasksPayload, newlyAddedBatchId, backfillBatchId],
  );

  useSettledWritePostsRefresh(
    Boolean(queryDirectoryId && route !== 'directory' && !isInstantView),
    Boolean(previewPostId),
    Boolean(tasksPayload || bootstrap),
    writeBatches,
    handleReloadCurrentPostsIfFollowed,
  );

  const postsScopeMode =
    route === 'all'
      ? allPostsSubMode === 'overview'
        ? 'overview'
        : allPostsSubMode === 'instant'
          ? 'instant'
          : 'all'
      : route === 'directory'
        ? 'all'
        : route;

  const activeViewLabel =
    route === 'bookmarks'
      ? '我的收藏'
      : postsScopeMode === 'overview'
        ? '全部库总览'
        : postsScopeMode === 'instant'
          ? '即时采集'
          : route === 'page' && activePage
            ? activePage.pageName || activePage.pageNameZh || '专页贴文'
            : activeDirectory?.name || '贴文库';

  const postsViewElement =
    route !== 'directory' ? (
      <LibraryPostsView
        scopeMode={postsScopeMode}
        page={activePage}
        activeDirectory={activeDirectory}
        directories={bootstrap?.directories ?? []}
        selectedOverviewLibIds={overviewLibIds}
        payload={postsPayload}
        viewAligned={isPostsViewAligned}
        loading={isInstantView ? nav.instantLoading : postsLoading}
        syncingSubSheet={
          route === 'page' && syncingPageId === activePageId && activePageId !== null
        }
        accountScopePrefix={bootstrap?.accountScopePrefix ?? null}
        viewMode={effectiveViewMode}
        filter={postFilter}
        readStateFilter={readStateFilter}
        sort={postSort}
        platformFilter={postPlatform}
        search={postSearch}
        searchField={searchField}
        combinedFilters={combinedFilters}
        followedPageIds={reading.followedPageIds}
        followCoverage={reading.followCoverage}
        savedPresetCount={reading.savedFilters.length}
        selectedIds={selectedIds}
        locatedPostId={locatedPostId}
        locateRequestNonce={locateRequestNonce}
        searchInputRef={searchInputRef}
        scrollContainerRef={postsScrollRef}
        instantBatches={nav.instantBatches}
        selectedInstantJobId={nav.selectedInstantJobId}
        onBackToDirectory={nav.handleReturnToDirectory}
        onOpenDirectoryPagesSubTab={() => setRoute('directory')}
        onToggleOverviewLibId={(dirId) => {
          setOverviewLibIds((prev) =>
            dirId === ''
              ? []
              : prev.includes(dirId)
                ? prev.filter((x) => x !== dirId)
                : [...prev, dirId],
          );
          setPostOffset(0);
        }}
        onSelectInstantJobId={(jid) => {
          nav.setSelectedInstantJobId(jid);
          void nav.refreshInstantCrawl(jid);
          setPostOffset(0);
        }}
        onOpenSaveInstantToLibrary={nav.handleOpenSaveInstantToLibrary}
        onCopyAllInstantFormat={(fmt) => void nav.handleCopyAllInstantFormat(visiblePosts, fmt)}
        onSyncPageSubSheet={() => void handleSyncActivePage()}
        onChangeViewMode={handleChangeViewMode}
        onChangeFilter={(f) => {
          reading.markUserReadingAction();
          setPostFilter(f);
          setPostOffset(0);
        }}
        onChangeReadStateFilter={(rs) => {
          reading.markUserReadingAction();
          setReadStateFilter(rs);
          writeSavedLibraryViewPrefs({ readStateFilter: rs });
          setPostOffset(0);
        }}
        onChangeSort={(s) => {
          reading.markUserReadingAction();
          setPostSort(s);
          hasUserSortRef.current = true;
          writeSavedLibraryViewPrefs({ postSort: s });
          setPostOffset(0);
        }}
        onShuffleRandom={() => {
          reading.markUserReadingAction();
          setPostSort('random');
          hasUserSortRef.current = true;
          writeSavedLibraryViewPrefs({ postSort: 'random' });
          setRandomSeed((s) => s + 1);
          setPostOffset(0);
        }}
        onMarkVisibleRead={(ids) => {
          void nav.handleMarkPostsRead(ids, true);
          notify(`已将本页 ${ids.length} 条标为已读`);
        }}
        onTogglePostRead={(p, nextRead) => void nav.handleMarkPostsRead([p.id], nextRead)}
        onCopyPostText={(p) => void nav.handleCopyPostText(p)}
        onChangePlatform={(p) => {
          reading.markUserReadingAction();
          setPostPlatform(p);
          writeSavedLibraryViewPrefs({ postPlatform: p });
          setPostOffset(0);
        }}
        onChangeSearch={(q) => {
          reading.markUserReadingAction();
          setPostSearch(q);
          if (!q.trim()) setSearchField('all');
          setPostOffset(0);
        }}
        onChangeSearchField={(sf) => {
          reading.markUserReadingAction();
          setSearchField(sf);
          setPostOffset(0);
        }}
        onToggleFollowedOnly={() => {
          reading.markUserReadingAction();
          setCombinedFilters((prev) => ({ ...prev, followedOnly: !prev.followedOnly }));
          setPostOffset(0);
        }}
        onToggleFollowPage={(pageId, nextFollowed) =>
          void reading.handleToggleFollowPage(pageId, nextFollowed)
        }
        onOpenMoreFilters={() => reading.setShowMoreFilters(true)}
        onOpenSavePreset={() => reading.setShowSavePreset(true)}
        onOpenSavedFilters={() => reading.setShowSavedFilters(true)}
        onClearAllFilters={() => {
          reading.markUserReadingAction();
          setPostSearch('');
          setSearchField('all');
          setPostPlatform('');
          setReadStateFilter('all');
          writeSavedLibraryViewPrefs({ postPlatform: '', readStateFilter: 'all' });
          setPostFilter(route === 'bookmarks' ? 'bookmarked' : 'all');
          setCombinedFilters(EMPTY_COMBINED_FILTER_STATE);
          setPostOffset(0);
        }}
        onToggleSelect={(id, shiftKey) => {
          if (isPostsViewAligned) handleToggleSelect(id, shiftKey);
        }}
        onToggleSelectAllVisible={() => {
          if (isPostsViewAligned) handleToggleSelectAllVisible();
        }}
        onClearSelection={() => setSelectedIds(new Set())}
        onKeepVisibleSelectionOnly={() => {
          const vis = new Set(visiblePosts.map((p) => p.id));
          setSelectedIds((prev) => new Set([...prev].filter((id) => vis.has(id))));
        }}
        onToggleBookmark={(p) => void handleToggleBookmark(p)}
        onBatchBookmark={(bm) => void handleBatchBookmark(bm)}
        onOpenPreview={(p) => {
          if (isPostsViewAligned) {
            reading.markUserReadingAction();
            reading.setLightboxInitialAnchor(null);
            setPreviewPostId(p.id);
          }
        }}
        onOpenRowPrecheck={(m, fg) => {
          if (isPostsViewAligned) {
            setPrecheckState({ mode: m, fieldGroup: fg ?? 'both' });
          }
        }}
        onShowReadOnlyUpdateTip={nav.showReadOnlyUpdateTip}
        sandboxWritable={sandboxWritable}
        newlyAddedBatch={newlyAddedBatch}
        onClearNewlyAddedFilter={handleReturnPreviousView}
        activeGroupResultJob={groupsImport.activeGroupResultJob}
        onReturnFromGroupResults={nav.handleReturnFromGroupResults}
        backfillViewBatch={backfillViewBatch}
        onClearBackfillView={handleReturnPreviousView}
        returnViewLabel={returnViewSnapshot?.label ?? null}
        onReturnPreviousView={handleReturnPreviousView}
        onRequestSinglePageUpdate={(p) => setUpdatingPageTarget(p)}
        onChangeOffset={(next) => {
          reading.markUserReadingAction();
          setPostOffset(next);
          if (postsScrollRef.current) postsScrollRef.current.scrollTop = 0;
        }}
        onLocateRendered={handleLocateRendered}
      />
    ) : null;

  const sidebarRoute =
    route === 'all'
      ? allPostsSubMode === 'overview'
        ? 'overview'
        : allPostsSubMode === 'instant'
          ? 'instant'
          : 'all'
      : route;

  return (
    <div className="pl-app" data-testid="post-library-app">
      <LibraryAppBar
        bootstrap={bootstrap}
        activeDirId={activeDirId}
        activeViewLabel={activeViewLabel}
        sandboxWritable={sandboxWritable}
        sandboxStatus={sandboxStatus}
        lastReadingSession={reading.lastReadingSession}
        resumingSession={reading.resumingSession}
        onlineServiceCount={onlineServiceCount}
        serviceSnapshot={serviceSnapshot}
        activeTaskCount={activeTaskCount}
        activeWriteBatch={activeWriteBatch}
        preIndex={preIndex}
        errorTaskCount={errorTaskCount}
        onResumeLastReading={() => void reading.handleResumeLastReading()}
        onClearLastReading={() => void reading.handleClearReadingSession()}
        onSwitchToLegacy={onSwitchToLegacy}
        onOpenSettings={() => {
          void fetchLibraryMetrics()
            .then((r) => setMetrics(r.metrics))
            .catch(() => {});
          setShowSettings(true);
        }}
        onOpenTasks={() => {
          void loadTasks();
          setShowTasks(true);
        }}
        onOpenInstantCrawl={() => nav.setInstantCrawlOpen(true)}
      />

      <div className="pl-workspace">
        <LibrarySidebar
          sideCollapsed={sideCollapsed}
          route={sidebarRoute}
          directories={bootstrap?.directories ?? []}
          activeDirId={activeDirId}
          activeDirectory={activeDirectory}
          instantCrawlCount={nav.instantData?.totalCount ?? 0}
          bookmarksCount={collections.counts.post}
          onReturnToDirectory={nav.handleReturnToDirectory}
          onSelectLibrary={(dir) => {
            if (dir.id === activeDirId) {
              setAllPostsSubMode('single');
              if (dir.libraryKind === 'post_list') {
                if (!hasUserViewModeRef.current) {
                  setIsCopyMode(false);
                  setViewMode('gallery');
                }
                setRoute('all');
              } else {
                setRoute('directory');
              }
              return;
            }
            void nav.handleSwitchDirectoryClean(dir.id, dir.libraryKind);
          }}
          onOpenAddLibrary={nav.handleOpenAddLibrary}
          onEditLibrary={nav.handleOpenEditLibrary}
          onOpenAllPosts={() =>
            nav.handleOpenNonPageRoute(
              'all',
              'all',
              hasUserViewModeRef.current ? undefined : 'gallery',
              hasUserSortRef.current ? undefined : 'unread_first',
              'overview',
            )
          }
          onOpenInstantFeed={() => {
            void nav.refreshInstantCrawl(nav.selectedInstantJobId);
            nav.handleOpenNonPageRoute(
              'all',
              'all',
              hasUserViewModeRef.current ? undefined : 'gallery',
              hasUserSortRef.current ? undefined : 'published_desc',
              'instant',
            );
          }}
          onOpenBookmarks={() => {
            collections.setActiveBoardId(null);
            collections.updateQuery({ folderId: '', offset: 0 });
            nav.handleOpenNonPageRoute(
              'bookmarks',
              'bookmarked',
              hasUserViewModeRef.current ? undefined : 'gallery',
            );
          }}
          onOpenSettings={() => {
            void fetchLibraryMetrics()
              .then((r) => setMetrics(r.metrics))
              .catch(() => {});
            setShowSettings(true);
          }}
          onToggleCollapse={() => setSideCollapsed((v) => !v)}
        />

        {bootstrap?.authState === 'unauthorized' ? (
          <LibraryUnauthorizedGate
            authError={bootstrap.authError}
            onRetry={() => void loadBootstrap(true)}
            onSwitchToLegacy={onSwitchToLegacy}
          />
        ) : route === 'directory' ? (
          <LibraryDirectoryView
            directory={activeDirectory}
            pages={nav.displayedDirPages}
            allPagesCount={dirPages.length}
            followedCount={nav.dirDerived.followedCount}
            followedPageIds={reading.followedPageIds}
            stale3dCount={nav.dirDerived.stale3dCount}
            errorCount={nav.dirDerived.errorCount}
            linkedCount={nav.dirDerived.linkedCount}
            unindexedCount={nav.dirDerived.unindexedCount}
            indexedCount={nav.dirDerived.indexedCount}
            unlinkedCount={nav.dirDerived.unlinkedCount}
            accountScopePrefix={bootstrap?.accountScopePrefix ?? null}
            candidates={bootstrap?.candidates ?? []}
            search={dirSearch}
            platformFilter={dirPlatform}
            statusFilter={dirStatus}
            syncingDirectory={syncingDir}
            syncingPageId={syncingPageId}
            preIndexStatus={preIndex ?? EMPTY_PRE_INDEX_STATUS}
            activeTasks={tasksPayload?.activeTasks ?? []}
            writeBatches={writeBatches}
            sandboxWritable={sandboxWritable}
            watchGroups={groupsImport.groups}
            activeGroup={groupsImport.activeGroup}
            groupSubTab={groupsImport.groupSubTab}
            checkByPageId={groupsImport.checkByPageId}
            selectedPageIds={groupsImport.selectedPageIds}
            lastVisitedPageId={lastVisitedPageId}
            restoreAnchorNonce={restoreAnchorNonce}
            restoreScrollTop={restoreDirScrollTop}
            dirScrollRef={dirScrollRef}
            searchInputRef={searchInputRef}
            onSearchChange={setDirSearch}
            onPlatformChange={setDirPlatform}
            onStatusChange={setDirStatus}
            onSelectWatchGroup={(gid) => {
              groupsImport.setActiveGroupId(gid);
              groupsImport.setGroupSubTab('all');
              setRestoreDirScrollTop(null);
            }}
            onOpenPostsSubTab={() =>
              nav.handleOpenNonPageRoute(
                'all',
                postFilter === 'bookmarked' ? 'all' : undefined,
                hasUserViewModeRef.current ? undefined : 'gallery',
                undefined,
                'single',
              )
            }
            onChangeGroupSubTab={groupsImport.setGroupSubTab}
            onToggleSelectPage={groupsImport.toggleSelectPage}
            onToggleSelectVisiblePages={groupsImport.toggleSelectVisiblePages}
            onSelectFollowedPages={() => groupsImport.selectFollowedPages(reading.followedPageIds)}
            onClearSelectedPages={groupsImport.clearSelectedPages}
            onOpenCreateGroup={groupsImport.openCreateGroupModal}
            onOpenEditGroup={groupsImport.openEditGroupModal}
            onOpenQuickImport={groupsImport.openQuickImportModal}
            onSyncDirectory={() => void handleSyncDirectory()}
            onOpenPage={(p) => void nav.handleOpenPage(p)}
            onConnectDirectory={handleConnectDirectory}
            onStartBatchIndex={handleStartBatchIndex}
            onStopBatchIndex={handleStopBatchIndex}
            onShowReadOnlyUpdateTip={nav.showReadOnlyUpdateTip}
            onToggleFollowPage={(pageId, nextFollowed) =>
              void reading.handleToggleFollowPage(pageId, nextFollowed)
            }
            onRequestSinglePageUpdate={(p) => setUpdatingPageTarget(p)}
          />
        ) : route === 'bookmarks' ? (
          <LibraryCollectionsView
            query={collections.query}
            counts={collections.counts}
            folders={collections.folders}
            unfiledCount={collections.unfiledCount}
            archivedDirectories={collections.archivedDirectories}
            items={collections.items}
            total={collections.total}
            pageLimit={collections.pageLimit}
            loading={collections.loading}
            errorMsg={collections.errorMsg}
            accountScopePrefix={bootstrap?.accountScopePrefix ?? null}
            unresolvedBookmarks={bootstrap?.unresolvedBookmarks ?? []}
            scrollBodyRef={collectionsScrollRef}
            onUpdateQuery={collections.updateQuery}
            onOpenDetail={(itemId) => void collections.openItemDetail(itemId)}
            onOpenFolderAssign={(it) => collections.setFolderModalItem(it)}
            onOpenFolderManager={() => collections.setFolderManagerOpen(true)}
            onRemoveUnresolvedBookmark={(postRowId) => {
              if (!activeDirId) return;
              void apiSetPostCollection({
                directoryId: activeDirId,
                sourceRecordId: postRowId,
                bookmarked: false,
              }).then(() => {
                void loadBootstrap(false);
                void collections.refreshSummary();
                notify('已移除该条待核对收藏');
              });
            }}
            onNotify={notify}
            hasActiveDirectory={Boolean(activeDirId || (bootstrap?.directories.length ?? 0) > 0)}
            activeBoardId={collections.activeBoardId}
            globalBoardCovers={globalBoardCovers}
            onSelectBoard={(boardId) => {
              collections.setActiveBoardId(boardId);
              collections.updateQuery({
                folderId: !boardId || boardId === 'all' ? '' : boardId,
                offset: 0,
              });
            }}
            wholePostChildren={postsViewElement}
          />
        ) : (
          <div
            style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}
          >
            {collectionNav.returnSnapshot ? (
              <div className="plc-return-bar" data-testid="plc-return-bar">
                <span>从「{collectionNav.returnSnapshot.label}」查看库内原贴</span>
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  data-testid="plc-return-btn"
                  onClick={collectionNav.handleReturnToCollection}
                >
                  返回我的收藏
                </button>
              </div>
            ) : null}
            {postsViewElement}
          </div>
        )}
      </div>

      <LibraryBottomBar
        activeDirectory={activeDirectory}
        preIndex={preIndex}
        activeWriteBatch={activeWriteBatch}
        activeGroupJob={groupsImport.activeRunningGroupJob}
        latestCompletedGroupJob={groupsImport.latestCompletedGroupJob}
        latestNewlyAddedBatch={latestNewlyAddedBatch}
        latestBackfillBatch={latestBackfillBatch}
        activeLegacyTaskCount={activeTaskCount}
        activeLegacyStageSummary={tasksPayload?.activeTasks[0]?.stageSummary ?? null}
        latestInstantCrawlCount={nav.instantData?.totalCount ?? 0}
        latestInstantJobId={nav.selectedInstantJobId}
        pendingIssueCount={errorTaskCount}
        metrics={metrics}
        toastMsg={toastMsg}
        serviceSnapshot={serviceSnapshot}
        onNotify={notify}
        onRefreshTasks={() => {
          void loadTasks();
          void groupsImport.loadQuickImportJobs();
        }}
        onPauseWriteBatch={(batchId) => {
          void pauseWriteBatchApi(batchId)
            .then(() => {
              notify('已发出软暂停请求');
              void loadTasks();
            })
            .catch((err) => notify(err instanceof Error ? err.message : String(err)));
        }}
        onOpenNewlyAdded={handleOpenNewlyAddedBatch}
        onOpenGroupResults={nav.handleOpenGroupResults}
        onOpenBackfilled={handleOpenBackfillBatch}
        onOpenInstantCrawlView={(jid) => {
          nav.setSelectedInstantJobId(jid ?? null);
          void nav.refreshInstantCrawl(jid ?? null);
          nav.handleOpenNonPageRoute('all', 'all', 'gallery', 'published_desc', 'instant');
        }}
        onOpenTasks={() => {
          void loadTasks();
          void groupsImport.loadQuickImportJobs();
          setShowTasks(true);
        }}
      />

      <LibraryAppOverlays
        bootstrap={bootstrap}
        activeDirId={activeDirId}
        activePage={activePage}
        isPostsViewAligned={isPostsViewAligned}
        visiblePosts={visiblePosts}
        previewPost={previewPost}
        previewIndex={previewIndex}
        searchQuery={postSearch}
        searchField={searchField}
        scopeMode={postsScopeMode}
        serviceSnapshot={serviceSnapshot}
        preflightContext={nav.preflightContext}
        onClosePreflight={() => nav.setPreflightContext(null)}
        onOpenPreflight={nav.setPreflightContext}
        addLibraryOpen={nav.addLibraryOpen}
        editingLibrary={nav.editingLibrary}
        onCloseAddLibrary={nav.handleCloseAddOrEditLibrary}
        onCreateLibrary={nav.handleCreateLibrary}
        onUpdateLibrary={nav.handleUpdateLibrary}
        onOpenEditLibrary={nav.handleOpenEditLibrary}
        instantCrawlOpen={nav.instantCrawlOpen}
        onCloseInstantCrawl={() => nav.setInstantCrawlOpen(false)}
        onOpenInstantView={(jid) => {
          nav.setInstantCrawlOpen(false);
          nav.setSelectedInstantJobId(jid ?? null);
          void nav.refreshInstantCrawl(jid ?? null);
          nav.handleOpenNonPageRoute('all', 'all', 'gallery', 'published_desc', 'instant');
        }}
        onInstantJobsSubmitted={() => {
          void loadTasks();
          void nav.refreshInstantCrawl(nav.selectedInstantJobId);
        }}
        saveInstantModalOpen={nav.saveInstantModalOpen}
        savingInstantToLib={nav.savingInstantToLib}
        saveInstantCount={nav.saveInstantPostKeys.length || visiblePosts.length}
        postListLibraries={(bootstrap?.directories ?? []).filter(
          (d) => d.libraryKind === 'post_list',
        )}
        onCloseSaveInstantModal={() => nav.setSaveInstantModalOpen(false)}
        onConfirmSaveInstantToLibrary={nav.handleConfirmSaveInstantToLibrary}
        reading={reading}
        collections={collections}
        onMarkRead={(ids, read) => void nav.handleMarkPostsRead(ids, read)}
        dirPages={dirPages}
        postPlatform={postPlatform}
        combinedFilters={combinedFilters}
        onApplyMoreFilters={(next) => {
          reading.markUserReadingAction();
          setPostPlatform(next.platform);
          setCombinedFilters(next.combined);
          setPostOffset(0);
          reading.setShowMoreFilters(false);
        }}
        precheckState={precheckState}
        selectedIdsList={selectedIdsList}
        showSettings={showSettings}
        showTasks={showTasks}
        updatingPageTarget={updatingPageTarget}
        sandboxStatus={sandboxStatus}
        tasksPayload={tasksPayload}
        writeBatches={writeBatches}
        groupsImport={groupsImport}
        onOpenGroupResults={nav.handleOpenGroupResults}
        onOpenTasksModal={() => {
          void loadTasks();
          void groupsImport.loadQuickImportJobs();
          setShowTasks(true);
        }}
        quarantineRecords={quarantineRecords}
        metrics={metrics}
        onClosePreview={() => {
          setPreviewPostId(null);
          reading.setLightboxInitialAnchor(null);
        }}
        onSelectPreviewPostId={setPreviewPostId}
        onToggleBookmark={(p) => void handleToggleBookmark(p)}
        onLocateInSubSheet={(p) => void handleLocateInSubSheet(p)}
        onClosePrecheck={() => setPrecheckState(null)}
        onBackfillStarted={() => {
          setPrecheckState(null);
          notify('已启动精准回填（可继续浏览选材，底栏与任务中心实时展示进度）');
          void loadTasks();
        }}
        onCloseSettings={() => setShowSettings(false)}
        onConnectDirectory={handleConnectDirectory}
        onActivateDirectory={nav.handleSwitchDirectoryClean}
        onDeleteDirectory={async (dirId) => {
          await deleteLibraryDirectory(dirId);
          await loadBootstrap(false);
          notify('已移除该目录本地镜像（不影响云端 Google 表格）');
        }}
        onRefreshMetrics={async () => {
          const res = await fetchLibraryMetrics();
          setMetrics(res.metrics);
        }}
        onServiceSnapshotChange={setServiceSnapshot}
        onCloseSinglePageUpdate={() => setUpdatingPageTarget(null)}
        onSinglePageUpdateStarted={() => {
          setUpdatingPageTarget(null);
          notify('已启动测试副本单页更新（可在目录行与底栏实时查看五阶段进度）');
          void loadTasks();
        }}
        onCloseTasks={() => setShowTasks(false)}
        onRefreshTasksAndBootstrap={() => {
          void loadTasks();
          void loadBootstrap(false);
          void groupsImport.loadGroups();
          void groupsImport.loadQuickImportJobs();
        }}
        onStopPreIndex={handleStopBatchIndex}
        onOpenNewlyAdded={handleOpenNewlyAddedBatch}
        onOpenBackfilled={handleOpenBackfillBatch}
        onLocateBackfillRow={(t) => void handleLocateBackfillRow(t)}
        onSwitchToLegacy={onSwitchToLegacy}
        onNotify={notify}
        collectionLocate={collectionNav.locateMeta}
        onLocateFromCollection={(it) => void collectionNav.handleLocateFromCollection(it)}
      />
    </div>
  );
}
