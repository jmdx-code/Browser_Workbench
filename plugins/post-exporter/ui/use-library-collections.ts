import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiCreateCollectionFolder,
  apiDeleteCollectionFolder,
  apiDeleteCollectionItem,
  apiRenameCollectionFolder,
  apiSaveCopyClip,
  apiSaveVisualItem,
  apiSetCollectionFolderMembership,
  apiSetPostCollection,
  apiUpdateCollectionNote,
  fetchCollectionFolders,
  fetchCollectionItemDetail,
  fetchCollectionItems,
  fetchCollectionSummary,
  type CollectionArchivedDirectorySummary,
  type CollectionCountsByType,
  type CollectionFolderRecord,
  type CollectionItemDetailRecord,
  type CollectionItemSummaryRecord,
  type CollectionItemType,
  type CollectionSortKind,
  type SaveCopyClipApiInput,
  type SaveVisualApiInput,
} from './library-collections-api.js';

export type WholePostCollectionViewMode = 'posts' | 'studio';

export interface CollectionViewQueryState {
  readonly itemType: CollectionItemType;
  readonly postViewMode?: WholePostCollectionViewMode;
  readonly archivedDirectoryId: string | null;
  readonly folderId: string; // '' = all, 'unfiled' = unfiled, else folderId
  readonly search: string;
  readonly dateFromYmd: string;
  readonly dateToYmd: string;
  readonly sort: CollectionSortKind;
  readonly offset: number;
}

export interface CollectionReturnSnapshot {
  readonly query: CollectionViewQueryState;
  readonly scrollTop: number;
  readonly openedItemId: string | null;
  readonly sourcePostId: string;
  readonly label: string;
}

export const DEFAULT_COLLECTION_QUERY: CollectionViewQueryState = {
  itemType: 'post',
  postViewMode: 'posts',
  archivedDirectoryId: null,
  folderId: '',
  search: '',
  dateFromYmd: '',
  dateToYmd: '',
  sort: 'collected_desc',
  offset: 0,
};

const EMPTY_COUNTS: CollectionCountsByType = {
  post: 0,
  copy: 0,
  visual: 0,
  unresolvedPost: 0,
  archivedTotal: 0,
};

const PAGE_LIMIT = 60;

export interface SaveBoardToastState {
  readonly itemSummary: CollectionItemSummaryRecord | null;
  readonly boardId: string | null;
  readonly boardName: string;
}

export function useLibraryCollections(params: {
  readonly activeDirectoryId: string | null;
  readonly useGlobalScope?: boolean;
  readonly accountScopePrefix: string | null;
  readonly isBookmarksRoute: boolean;
  readonly onNotify: (msg: string) => void;
  readonly onWholePostChanged?: () => void;
}) {
  const {
    activeDirectoryId,
    useGlobalScope = false,
    accountScopePrefix,
    isBookmarksRoute,
    onNotify,
    onWholePostChanged,
  } = params;
  const scopedDirId = useGlobalScope ? 'all' : activeDirectoryId;

  const [query, setQuery] = useState<CollectionViewQueryState>(DEFAULT_COLLECTION_QUERY);
  const [counts, setCounts] = useState<CollectionCountsByType>(EMPTY_COUNTS);
  const [folders, setFolders] = useState<readonly CollectionFolderRecord[]>([]);
  const [unfiledCount, setUnfiledCount] = useState(0);
  const [archivedDirectories, setArchivedDirectories] = useState<
    readonly CollectionArchivedDirectorySummary[]
  >([]);
  const [items, setItems] = useState<readonly CollectionItemSummaryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [activeDetail, setActiveDetail] = useState<CollectionItemDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [folderModalItem, setFolderModalItem] = useState<CollectionItemSummaryRecord | null>(null);
  const [folderManagerOpen, setFolderManagerOpen] = useState(false);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const [lastUsedBoardId, setLastUsedBoardId] = useState<string | null>(null);
  const [saveBoardToast, setSaveBoardToast] = useState<SaveBoardToastState | null>(null);
  const saveToastTimerRef = useRef<number | null>(null);

  const dismissSaveBoardToast = useCallback(() => {
    if (saveToastTimerRef.current !== null) {
      window.clearTimeout(saveToastTimerRef.current);
      saveToastTimerRef.current = null;
    }
    setSaveBoardToast(null);
  }, []);

  const showSaveBoardToast = useCallback((next: SaveBoardToastState) => {
    if (saveToastTimerRef.current !== null) {
      window.clearTimeout(saveToastTimerRef.current);
    }
    setSaveBoardToast(next);
    saveToastTimerRef.current = window.setTimeout(() => {
      saveToastTimerRef.current = null;
      setSaveBoardToast(null);
    }, 3200);
  }, []);

  // Monotonic guards prevent stale responses from overwriting newer scope/type/filter state (Cases 12, 13, 17).
  const scopeKey = `${accountScopePrefix ?? 'none'}::${scopedDirId ?? 'none'}`;
  const scopeGenRef = useRef(0);
  const listReqSeqRef = useRef(0);
  const summaryReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);

  const latestRef = useRef({
    scopeKey,
    accountScopePrefix,
    activeDirectoryId: scopedDirId,
    useGlobalScope,
    isBookmarksRoute,
    query,
  });
  latestRef.current = {
    scopeKey,
    accountScopePrefix,
    activeDirectoryId: scopedDirId,
    useGlobalScope,
    isBookmarksRoute,
    query,
  };

  useEffect(() => {
    scopeGenRef.current += 1;
    listReqSeqRef.current += 1;
    summaryReqSeqRef.current += 1;
    detailReqSeqRef.current += 1;
    setQuery(DEFAULT_COLLECTION_QUERY);
    setCounts(EMPTY_COUNTS);
    setFolders([]);
    setUnfiledCount(0);
    setArchivedDirectories([]);
    setItems([]);
    setTotal(0);
    setErrorMsg(null);
    setActiveDetail(null);
    setFolderModalItem(null);
    setFolderManagerOpen(false);
    setActiveBoardId(null);
  }, [scopeKey]);

  useEffect(() => () => dismissSaveBoardToast(), [dismissSaveBoardToast]);

  const isSameScope = (startGen: number, startDir: string | null): boolean =>
    startGen === scopeGenRef.current && startDir === latestRef.current.activeDirectoryId;

  const applySummaryPayload = (res: {
    readonly counts?: CollectionCountsByType;
    readonly folders?: readonly CollectionFolderRecord[];
    readonly unfiledCount?: number;
    readonly archivedDirectories?: readonly CollectionArchivedDirectorySummary[];
  }) => {
    setCounts(res.counts ?? EMPTY_COUNTS);
    setFolders(Array.isArray(res.folders) ? res.folders : []);
    setUnfiledCount(typeof res.unfiledCount === 'number' ? res.unfiledCount : 0);
    setArchivedDirectories(Array.isArray(res.archivedDirectories) ? res.archivedDirectories : []);
  };

  const refreshSummary = useCallback(async (itemTypeOverride?: CollectionItemType) => {
    const snap = latestRef.current;
    if (!snap.accountScopePrefix) return;
    const targetDir = snap.query.archivedDirectoryId ?? snap.activeDirectoryId ?? '';
    const archived = Boolean(snap.query.archivedDirectoryId);
    const targetType = itemTypeOverride ?? snap.query.itemType;

    const gen = scopeGenRef.current;
    const sumSeq = ++summaryReqSeqRef.current;
    try {
      let res = snap.useGlobalScope
        ? await fetchCollectionFolders({
            directoryId: targetDir || 'all',
            archived,
            itemType: targetType,
          })
        : await fetchCollectionSummary({
            directoryId: targetDir,
            archived,
            itemType: targetType,
          });
      if (snap.useGlobalScope && !Array.isArray(res.folders)) {
        res = await fetchCollectionSummary({
          directoryId: targetDir || 'all',
          archived,
          itemType: targetType,
        });
      }
      if (gen !== scopeGenRef.current || sumSeq !== summaryReqSeqRef.current) return;
      applySummaryPayload(res);
    } catch {
      // non-fatal summary refresh failure
    }
  }, []);

  const loadItems = useCallback(async (qOverride?: CollectionViewQueryState) => {
    const snap = latestRef.current;
    if (!snap.accountScopePrefix) {
      setItems([]);
      setTotal(0);
      return;
    }
    const q = qOverride ?? snap.query;
    const targetDir = q.archivedDirectoryId ?? snap.activeDirectoryId;
    const gen = scopeGenRef.current;
    const listSeq = ++listReqSeqRef.current;
    const sumSeq = ++summaryReqSeqRef.current;

    if (!targetDir) {
      // Case 11 / C07: even with NO active directory, still query account-level summary for archived directories!
      setItems([]);
      setTotal(0);
      setLoading(true);
      setErrorMsg(null);
      try {
        const sum = await fetchCollectionSummary({
          directoryId: '',
          archived: false,
          itemType: q.itemType,
        });
        if (gen !== scopeGenRef.current || sumSeq !== summaryReqSeqRef.current) return;
        applySummaryPayload(sum);
      } catch (err) {
        if (gen !== scopeGenRef.current || listSeq !== listReqSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (gen === scopeGenRef.current && listSeq === listReqSeqRef.current) {
          setLoading(false);
        }
      }
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    try {
      const useOldPostsView =
        q.itemType === 'post' &&
        !q.archivedDirectoryId &&
        (q.postViewMode ?? 'posts') === 'posts' &&
        !q.folderId;
      if (useOldPostsView) {
        let sum = snap.useGlobalScope
          ? await fetchCollectionFolders({
              directoryId: targetDir || 'all',
              archived: false,
              itemType: 'post',
            })
          : await fetchCollectionSummary({
              directoryId: targetDir,
              archived: false,
              itemType: 'post',
            });
        if (snap.useGlobalScope && !Array.isArray(sum.folders)) {
          sum = await fetchCollectionSummary({
            directoryId: targetDir || 'all',
            archived: false,
            itemType: 'post',
          });
        }
        if (gen !== scopeGenRef.current || sumSeq !== summaryReqSeqRef.current) return;
        applySummaryPayload(sum);
        if (listSeq === listReqSeqRef.current) setLoading(false);
        return;
      }
      const res = await fetchCollectionItems({
        directoryId: targetDir,
        archived: Boolean(q.archivedDirectoryId),
        itemType: q.itemType,
        ...(q.folderId ? { folderId: q.folderId } : {}),
        ...(q.search.trim() ? { search: q.search.trim() } : {}),
        ...(q.dateFromYmd ? { dateFromYmd: q.dateFromYmd } : {}),
        ...(q.dateToYmd ? { dateToYmd: q.dateToYmd } : {}),
        sort: q.sort,
        offset: q.offset,
        limit: PAGE_LIMIT,
      });
      if (gen !== scopeGenRef.current) return;
      if (listSeq === listReqSeqRef.current) {
        setItems(Array.isArray(res.items) ? res.items : []);
        setTotal(typeof res.total === 'number' ? res.total : 0);
      }
      if (sumSeq === summaryReqSeqRef.current) {
        applySummaryPayload(res);
      }
    } catch (err) {
      if (gen !== scopeGenRef.current || listSeq !== listReqSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (gen === scopeGenRef.current && listSeq === listReqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // When NOT on bookmarks route, keep lightweight summary loaded (also covers 0 active dirs -> archived entry!)
  useEffect(() => {
    if (!accountScopePrefix || isBookmarksRoute) return;
    void refreshSummary(query.itemType);
  }, [accountScopePrefix, scopedDirId, isBookmarksRoute, query.itemType, refreshSummary]);

  // When ON bookmarks route, loadItems handles BOTH summary and list atomically under a unified seq (Case 13!).
  useEffect(() => {
    if (!isBookmarksRoute || !accountScopePrefix) return;
    void loadItems(query);
  }, [isBookmarksRoute, accountScopePrefix, scopedDirId, query, loadItems]);

  const updateQuery = useCallback((patch: Partial<CollectionViewQueryState>) => {
    // Invalidate any in-flight list/summary requests immediately on tab/filter/archived change
    summaryReqSeqRef.current += 1;
    listReqSeqRef.current += 1;
    setQuery((prev) => ({
      ...prev,
      ...patch,
      offset: patch.offset !== undefined ? patch.offset : 0,
    }));
  }, []);

  const openItemDetail = useCallback(
    async (itemId: string) => {
      const startGen = scopeGenRef.current;
      const startDir = latestRef.current.activeDirectoryId;
      const reqSeq = ++detailReqSeqRef.current;
      setDetailLoading(true);
      try {
        const res = await fetchCollectionItemDetail(itemId);
        if (!isSameScope(startGen, startDir) || reqSeq !== detailReqSeqRef.current) return;
        setActiveDetail(res.item);
      } catch (err) {
        if (!isSameScope(startGen, startDir) || reqSeq !== detailReqSeqRef.current) return;
        onNotify(`加载收藏详情失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (isSameScope(startGen, startDir) && reqSeq === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [onNotify],
  );

  const closeItemDetail = useCallback(() => {
    detailReqSeqRef.current += 1;
    setActiveDetail(null);
  }, []);

  const saveCopyClip = useCallback(
    async (input: Omit<SaveCopyClipApiInput, 'directoryId'>) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return null;
      const startGen = scopeGenRef.current;
      const res = await apiSaveCopyClip({ ...input, directoryId: startDir });
      if (!isSameScope(startGen, startDir)) return null;
      const cur = latestRef.current;
      if (cur.isBookmarksRoute && cur.query.itemType === 'copy' && !cur.query.archivedDirectoryId) {
        await loadItems(cur.query);
      } else {
        await refreshSummary(cur.query.itemType);
      }
      return res;
    },
    [loadItems, refreshSummary],
  );

  const saveVisualItem = useCallback(
    async (input: Omit<SaveVisualApiInput, 'directoryId'>) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return null;
      const startGen = scopeGenRef.current;
      try {
        const res = await apiSaveVisualItem({ ...input, directoryId: startDir });
        if (!isSameScope(startGen, startDir)) return null;
        const cur = latestRef.current;
        if (
          cur.isBookmarksRoute &&
          cur.query.itemType === 'visual' &&
          !cur.query.archivedDirectoryId
        ) {
          await loadItems(cur.query);
        } else {
          await refreshSummary(cur.query.itemType);
        }
        setActiveDetail((prev) => {
          if (prev && prev.id === res.item.id) {
            void openItemDetail(res.item.id);
          }
          return prev;
        });
        return res;
      } catch (err) {
        if (isSameScope(startGen, startDir)) {
          const cur = latestRef.current;
          if (
            cur.isBookmarksRoute &&
            cur.query.itemType === 'visual' &&
            !cur.query.archivedDirectoryId
          ) {
            void loadItems(cur.query).catch(() => {});
          } else {
            void refreshSummary(cur.query.itemType).catch(() => {});
          }
          if (input.upgradeItemId) {
            const msg = err instanceof Error ? err.message : String(err);
            const targetId = input.upgradeItemId;
            if (msg.includes('COLLECTION_ITEM_DELETED') || msg.includes('已被取消')) {
              setActiveDetail((prev) => (prev && prev.id === targetId ? null : prev));
            } else {
              setActiveDetail((prev) => {
                if (prev && prev.id === targetId) {
                  void openItemDetail(targetId).catch(() => {});
                }
                return prev;
              });
            }
          }
        }
        throw err;
      }
    },
    [loadItems, openItemDetail, refreshSummary],
  );

  const updateNote = useCallback(async (itemId: string, note: string) => {
    const startGen = scopeGenRef.current;
    const startDir = latestRef.current.activeDirectoryId;
    const res = await apiUpdateCollectionNote(itemId, note);
    if (!isSameScope(startGen, startDir)) return res.item;
    setItems((prev) => prev.map((it) => (it.id === itemId ? res.item : it)));
    setActiveDetail((prev) =>
      prev && prev.id === itemId ? { ...prev, note: res.item.note } : prev,
    );
    return res.item;
  }, []);

  const deleteItem = useCallback(
    async (itemId: string) => {
      const startGen = scopeGenRef.current;
      const startDir = latestRef.current.activeDirectoryId;
      const res = await apiDeleteCollectionItem(itemId);
      // Case 12: if directory/account changed while delete was in-flight, NEVER mutate new scope or re-query old scope!
      if (!isSameScope(startGen, startDir)) return res;
      setItems((prev) => prev.filter((it) => it.id !== itemId));
      setActiveDetail((prev) => (prev && prev.id === itemId ? null : prev));
      if (res.itemType === 'post') {
        onWholePostChanged?.();
      }
      await loadItems(latestRef.current.query);
      return res;
    },
    [loadItems, onWholePostChanged],
  );

  const createFolder = useCallback(
    async (name: string) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return null;
      const startGen = scopeGenRef.current;
      const res = await apiCreateCollectionFolder(startDir, name);
      if (!isSameScope(startGen, startDir)) return null;
      await refreshSummary(latestRef.current.query.itemType);
      return res.folder;
    },
    [refreshSummary],
  );

  const renameFolder = useCallback(
    async (folderId: string, name: string) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return null;
      const startGen = scopeGenRef.current;
      const res = await apiRenameCollectionFolder(startDir, folderId, name);
      if (!isSameScope(startGen, startDir)) return null;
      await loadItems(latestRef.current.query);
      return res.folder;
    },
    [loadItems],
  );

  const deleteFolder = useCallback(
    async (folderId: string) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return false;
      const startGen = scopeGenRef.current;
      const res = await apiDeleteCollectionFolder(startDir, folderId);
      if (!isSameScope(startGen, startDir)) return false;
      const curQ = latestRef.current.query;
      if (curQ.folderId === folderId) {
        setQuery((prev) => ({ ...prev, folderId: '', offset: 0 }));
      } else {
        await loadItems(curQ);
      }
      return res.deleted;
    },
    [loadItems],
  );

  const setFolderMembership = useCallback(
    async (folderId: string, itemId: string, member: boolean) => {
      const startDir = latestRef.current.activeDirectoryId;
      if (!startDir) return null;
      const startGen = scopeGenRef.current;
      const res = await apiSetCollectionFolderMembership({
        directoryId: startDir,
        folderId,
        itemId,
        member,
      });
      if (!isSameScope(startGen, startDir)) return null;
      if (member) {
        setLastUsedBoardId(folderId);
      }
      setItems((prev) => prev.map((it) => (it.id === itemId ? res.item : it)));
      setFolderModalItem((prev) => (prev && prev.id === itemId ? res.item : prev));
      setActiveDetail((prev) =>
        prev && prev.id === itemId
          ? { ...prev, folderIds: res.item.folderIds, folderNames: res.item.folderNames }
          : prev,
      );
      const cur = latestRef.current;
      if (cur.isBookmarksRoute && cur.query.folderId) {
        await loadItems(cur.query);
      } else {
        await refreshSummary(cur.query.itemType);
      }
      return res.item;
    },
    [loadItems, refreshSummary],
  );

  const ensurePostCollectionItem = useCallback(
    async (
      directoryId: string,
      sourceRecordId: string,
    ): Promise<CollectionItemSummaryRecord | null> => {
      const targetDir = directoryId || latestRef.current.activeDirectoryId;
      if (!targetDir) return null;
      const res = await apiSetPostCollection({
        directoryId: targetDir,
        sourceRecordId,
        bookmarked: true,
      });
      return res?.item ?? null;
    },
    [],
  );

  return {
    query,
    setQuery,
    updateQuery,
    counts,
    folders,
    unfiledCount,
    archivedDirectories,
    items,
    total,
    pageLimit: PAGE_LIMIT,
    loading,
    errorMsg,
    activeDetail,
    detailLoading,
    folderModalItem,
    setFolderModalItem,
    folderManagerOpen,
    setFolderManagerOpen,
    activeBoardId,
    setActiveBoardId,
    lastUsedBoardId,
    setLastUsedBoardId,
    saveBoardToast,
    showSaveBoardToast,
    dismissSaveBoardToast,
    refreshSummary,
    loadItems,
    openItemDetail,
    closeItemDetail,
    saveCopyClip,
    saveVisualItem,
    updateNote,
    deleteItem,
    createFolder,
    renameFolder,
    deleteFolder,
    setFolderMembership,
    ensurePostCollectionItem,
  };
}
