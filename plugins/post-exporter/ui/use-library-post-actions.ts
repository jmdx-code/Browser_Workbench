import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  batchToggleLibraryBookmark,
  toggleLibraryBookmark,
  type LibraryPostRecord,
  type LibraryPostsPayload,
} from './library-api.js';
import { applyBookmarkStateToPayload } from './library-query-guard.js';
import type { ActiveLibraryTargetSnapshot } from './use-library-sync-actions.js';
import type { PlatformId } from './types.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import type { LibraryCombinedFilterState, LibrarySearchField } from './library-reading-api.js';

export interface LoadedPostsSnapshot {
  readonly viewKey: string;
  readonly directoryId: string;
  readonly scopeMode: 'page' | 'all' | 'bookmarks';
  readonly pageId: string | null;
  readonly payload: LibraryPostsPayload;
}

export function useLibraryPostActions(params: {
  readonly activeDirId: string | null;
  readonly isPostsViewAligned: boolean;
  readonly postsPayload: LibraryPostsPayload | null;
  readonly selectedIds: ReadonlySet<string>;
  readonly setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  readonly lastClickedPostIdRef: MutableRefObject<string | null>;
  readonly setLoadedPosts: Dispatch<SetStateAction<LoadedPostsSnapshot | null>>;
  readonly activeTargetRef: MutableRefObject<ActiveLibraryTargetSnapshot>;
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
    activeDirId,
    isPostsViewAligned,
    postsPayload,
    selectedIds,
    setSelectedIds,
    lastClickedPostIdRef,
    setLoadedPosts,
    activeTargetRef,
    loadPosts,
    notify,
  } = params;

  const handleToggleSelect = useCallback(
    (postId: string, shiftKey: boolean) => {
      const visible = postsPayload?.posts ?? [];
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastClickedPostIdRef.current) {
          const a = visible.findIndex((p) => p.id === lastClickedPostIdRef.current);
          const b = visible.findIndex((p) => p.id === postId);
          if (a >= 0 && b >= 0) {
            const lo = Math.min(a, b);
            const hi = Math.max(a, b);
            for (let i = lo; i <= hi; i += 1) {
              const row = visible[i];
              if (row) next.add(row.id);
            }
            return next;
          }
        }
        if (next.has(postId)) next.delete(postId);
        else next.add(postId);
        return next;
      });
      lastClickedPostIdRef.current = postId;
    },
    [postsPayload, setSelectedIds, lastClickedPostIdRef],
  );

  const handleToggleSelectAllVisible = useCallback(() => {
    const visible = postsPayload?.posts ?? [];
    if (visible.length === 0) return;
    setSelectedIds((prev) => {
      const allOn = visible.every((p) => prev.has(p.id));
      const next = new Set(prev);
      if (allOn) {
        for (const p of visible) next.delete(p.id);
      } else {
        for (const p of visible) next.add(p.id);
      }
      return next;
    });
  }, [postsPayload, setSelectedIds]);

  const handleToggleBookmark = useCallback(
    async (post: LibraryPostRecord) => {
      if (!activeDirId || !isPostsViewAligned) return;
      const prevVal = post.bookmarked;
      const nextVal = !prevVal;
      const setTargetBookmark = (targetVal: boolean) => {
        setLoadedPosts((prev) =>
          prev
            ? {
                ...prev,
                payload: applyBookmarkStateToPayload(prev.payload, post.id, targetVal),
              }
            : prev,
        );
      };

      setTargetBookmark(nextVal);
      try {
        const res = await toggleLibraryBookmark(activeDirId, post.id, nextVal);
        if (res.bookmarked !== nextVal) {
          setTargetBookmark(prevVal);
          notify('该贴文缺少唯一可靠贴文 ID，暂不支持直接收藏');
        }
      } catch (err) {
        setTargetBookmark(prevVal);
        notify(err instanceof Error ? err.message : '收藏更新失败');
      }
    },
    [activeDirId, isPostsViewAligned, setLoadedPosts, notify],
  );

  const handleBatchBookmark = useCallback(
    async (bookmarked: boolean) => {
      const cur = activeTargetRef.current;
      if (!cur.activeDirId || selectedIds.size === 0 || !isPostsViewAligned) return;
      const ids = [...selectedIds];
      try {
        const res = await batchToggleLibraryBookmark(cur.activeDirId, ids, bookmarked);
        if (cur.route !== 'directory') {
          await loadPosts({
            accountScopePrefix: cur.accountScopePrefix,
            directoryId: cur.activeDirId,
            scopeMode: cur.route,
            ...(cur.route === 'page' && cur.activePageId ? { pageId: cur.activePageId } : {}),
            filter: cur.postFilter,
            sort: cur.postSort,
            platform: cur.postPlatform,
            search: cur.postSearch,
            searchField: cur.searchField,
            combinedFilters: cur.combinedFilters,
            offset: cur.postOffset,
          });
        }
        const skippedTotal =
          (res.skippedUnreliableCount ?? 0) +
          (res.skippedDuplicateCount ?? 0) +
          (res.skippedMissingCount ?? 0);
        if (skippedTotal > 0) {
          notify(
            `已本地收藏 ${res.affected} 条，已跳过 ${skippedTotal} 条无可靠 ID 或重复 ID 记录`,
          );
        } else {
          notify(`已本地收藏 ${res.affected} 条贴文（仅存本机 SQLite，0 表格请求）`);
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : '批量收藏失败');
      }
    },
    [activeTargetRef, selectedIds, isPostsViewAligned, loadPosts, notify],
  );

  return {
    handleToggleSelect,
    handleToggleSelectAllVisible,
    handleToggleBookmark,
    handleBatchBookmark,
  };
}
