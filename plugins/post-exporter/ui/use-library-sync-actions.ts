import { useCallback, type MutableRefObject } from 'react';
import type { PlatformId } from './types.js';
import {
  connectLibraryDirectory,
  startBatchIndexPagesApi,
  stopBatchIndexPagesApi,
  syncLibraryDirectory,
  syncLibraryPageSubSheet,
  type LibraryBootstrapPayload,
  type LibraryPageRecord,
  type LibraryRequestMetrics,
} from './library-api.js';
import type { LibraryRoute } from './library-app-helpers.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import type { LibraryCombinedFilterState, LibrarySearchField } from './library-reading-api.js';

export interface ActiveLibraryTargetSnapshot {
  readonly accountScopePrefix: string | null;
  readonly activeDirId: string | null;
  readonly route: LibraryRoute;
  readonly activePageId: string | null;
  readonly postFilter: PostsFilterKind;
  readonly postSort: PostsSortKind;
  readonly postPlatform: PlatformId | '';
  readonly postSearch: string;
  readonly searchField: LibrarySearchField;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly postOffset: number;
}

export function useLibrarySyncActions(params: {
  readonly activeTargetRef: MutableRefObject<ActiveLibraryTargetSnapshot>;
  readonly setSyncingDir: (v: boolean) => void;
  readonly setSyncingPageId: (v: string | null | ((prev: string | null) => string | null)) => void;
  readonly setMetrics: (m: LibraryRequestMetrics) => void;
  readonly setActiveDirId: (id: string | null) => void;
  readonly setRoute: (r: LibraryRoute) => void;
  readonly loadBootstrap: (refreshAuth?: boolean) => Promise<LibraryBootstrapPayload>;
  readonly loadTasks?: () => Promise<void>;
  readonly loadDirectoryPages: (dirId: string) => Promise<void>;
  readonly loadPosts: (opts: {
    readonly accountScopePrefix: string | null;
    readonly directoryId: string;
    readonly scopeMode: 'page' | 'all' | 'bookmarks';
    readonly pageId?: string;
    readonly filter: PostsFilterKind;
    readonly sort: PostsSortKind;
    readonly platform: PlatformId | '';
    readonly search: string;
    readonly searchField?: LibrarySearchField;
    readonly combinedFilters?: LibraryCombinedFilterState;
    readonly offset: number;
  }) => Promise<void>;
  readonly notify: (msg: string) => void;
}) {
  const {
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
  } = params;

  const handleSyncDirectory = useCallback(async () => {
    const targetDirId = activeTargetRef.current.activeDirId;
    if (!targetDirId) return;
    setSyncingDir(true);
    try {
      const res = await syncLibraryDirectory(targetDirId);
      setMetrics(res.metrics);
      await loadBootstrap(false);
      if (activeTargetRef.current.activeDirId === targetDirId) {
        await loadDirectoryPages(targetDirId);
      }
      notify(`已只读同步目录表「${res.directory.sheetName}」（${res.directory.pageCount} 个专页）`);
    } catch (err) {
      await loadBootstrap(false).catch(() => {});
      notify(`同步目录失败（已保留上次快照）：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncingDir(false);
    }
  }, [activeTargetRef, setSyncingDir, setMetrics, loadBootstrap, loadDirectoryPages, notify]);

  const handleSyncActivePage = useCallback(async () => {
    const targetPageId = activeTargetRef.current.activePageId;
    const targetDirId = activeTargetRef.current.activeDirId;
    if (!targetPageId || !targetDirId) return;
    setSyncingPageId(targetPageId);
    try {
      const res = await syncLibraryPageSubSheet(targetPageId);
      setMetrics(res.metrics);
      if (activeTargetRef.current.activeDirId === targetDirId) {
        await loadDirectoryPages(targetDirId);
        await loadBootstrap(false);
      }
      if (res.staleDiscarded || !res.page) return;
      const cur = activeTargetRef.current;
      if (
        cur.route === 'page' &&
        cur.activePageId === targetPageId &&
        cur.activeDirId === targetDirId
      ) {
        await loadPosts({
          accountScopePrefix: cur.accountScopePrefix,
          directoryId: targetDirId,
          scopeMode: 'page',
          pageId: targetPageId,
          filter: cur.postFilter,
          sort: cur.postSort,
          platform: '',
          search: cur.postSearch,
          searchField: cur.searchField,
          combinedFilters: cur.combinedFilters,
          offset: cur.postOffset,
        });
        notify(`已只读刷新子表（去重 ${res.page.cachedUniquePostCount} 条）`);
      }
    } catch (err) {
      if (activeTargetRef.current.activeDirId === targetDirId) {
        await loadDirectoryPages(targetDirId).catch(() => {});
      }
      if (
        activeTargetRef.current.route === 'page' &&
        activeTargetRef.current.activePageId === targetPageId
      ) {
        notify(`子表同步失败（已保留旧快照）：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setSyncingPageId((prev) => (prev === targetPageId ? null : prev));
    }
  }, [
    activeTargetRef,
    setSyncingPageId,
    setMetrics,
    loadBootstrap,
    loadDirectoryPages,
    loadPosts,
    notify,
  ]);

  const handleConnectDirectory = useCallback(
    async (url: string, sheetName?: string) => {
      const res = await connectLibraryDirectory({
        spreadsheetUrlOrId: url,
        ...(sheetName ? { sheetName } : {}),
        syncNow: true,
      });
      setMetrics(res.metrics);
      setActiveDirId(res.directory.id);
      setRoute('directory');
      await loadBootstrap(false);
      await loadDirectoryPages(res.directory.id);
      notify(`已连接并同步目录「${res.directory.sheetName}」（${res.directory.pageCount} 个专页）`);
    },
    [setMetrics, setActiveDirId, setRoute, loadBootstrap, loadDirectoryPages, notify],
  );

  const syncUnindexedPageOnOpen = useCallback(
    async (page: LibraryPageRecord, targetDirId: string | null) => {
      if (!page.subSheetSpreadsheetId || page.subIndexedState !== 'unindexed') return;
      setSyncingPageId(page.id);
      try {
        const synced = await syncLibraryPageSubSheet(page.id);
        setMetrics(synced.metrics);
        if (synced.staleDiscarded || !synced.page) {
          if (targetDirId && activeTargetRef.current.activeDirId === targetDirId) {
            await loadDirectoryPages(targetDirId);
          }
          return;
        }
        if (targetDirId && activeTargetRef.current.activeDirId === targetDirId) {
          await loadDirectoryPages(targetDirId);
          await loadBootstrap(false);
        }
        const cur = activeTargetRef.current;
        if (
          cur.route === 'page' &&
          cur.activePageId === page.id &&
          cur.activeDirId === targetDirId &&
          targetDirId
        ) {
          await loadPosts({
            accountScopePrefix: cur.accountScopePrefix,
            directoryId: targetDirId,
            scopeMode: 'page',
            pageId: page.id,
            filter: cur.postFilter,
            sort: cur.postSort,
            platform: '',
            search: cur.postSearch,
            searchField: cur.searchField,
            combinedFilters: cur.combinedFilters,
            offset: cur.postOffset,
          });
          notify(
            `已读取「${page.pageName || page.pageNameZh}」子表（${synced.page.cachedUniquePostCount} 条）`,
          );
        }
      } catch (err) {
        const cur = activeTargetRef.current;
        if (cur.route === 'page' && cur.activePageId === page.id) {
          notify(`读取子表失败：${err instanceof Error ? err.message : String(err)}`);
        }
        if (targetDirId && cur.activeDirId === targetDirId) {
          await loadDirectoryPages(targetDirId).catch(() => {});
        }
      } finally {
        setSyncingPageId((prev) => (prev === page.id ? null : prev));
      }
    },
    [
      activeTargetRef,
      loadBootstrap,
      loadDirectoryPages,
      loadPosts,
      notify,
      setMetrics,
      setSyncingPageId,
    ],
  );

  const handleStartBatchIndex = useCallback(() => {
    const dirId = activeTargetRef.current.activeDirId;
    if (!dirId) return;
    void startBatchIndexPagesApi(dirId, 30).then(() => {
      void loadBootstrap(false);
      void loadTasks?.();
      notify('已启动后台只读索引（可随时停止，不影响当前浏览）');
    });
  }, [activeTargetRef, loadBootstrap, loadTasks, notify]);

  const handleStopBatchIndex = useCallback(() => {
    void stopBatchIndexPagesApi().then(() => {
      void loadBootstrap(false);
      void loadTasks?.();
      notify('已停止后台子表索引');
    });
  }, [loadBootstrap, loadTasks, notify]);

  return {
    handleSyncDirectory,
    handleSyncActivePage,
    handleConnectDirectory,
    syncUnindexedPageOnOpen,
    handleStartBatchIndex,
    handleStopBatchIndex,
  };
}
