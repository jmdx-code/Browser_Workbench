import { useCallback, useEffect, useRef, useState } from 'react';
import { locateLibraryPost } from './library-api.js';
import { findLiteralMatchRanges } from './library-reading-api.js';
import type {
  CollectionCopyFieldKey,
  CollectionItemDetailRecord,
} from './library-collections-api.js';
import type {
  CollectionReturnSnapshot,
  CollectionViewQueryState,
} from './use-library-collections.js';

export interface ActiveCollectionLocateMeta {
  readonly postRowId: string;
  readonly field: CollectionCopyFieldKey | null;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly exactText: string | null;
  readonly notice: string | null;
}

export function useCollectionNavigation(params: {
  readonly activeDirId: string | null;
  readonly route: 'directory' | 'page' | 'all' | 'bookmarks';
  readonly collectionQuery: CollectionViewQueryState;
  readonly collectionItemsCount: number;
  readonly collectionsLoading: boolean;
  readonly collectionsScrollRef: React.RefObject<HTMLDivElement | null>;
  readonly setCollectionQuery: React.Dispatch<React.SetStateAction<CollectionViewQueryState>>;
  readonly closeCollectionDetail: () => void;
  readonly onNavigateToLocatedPost: (input: {
    readonly pageId: string;
    readonly pageName: string;
    readonly postId: string;
    readonly sheetRowNumber: number;
    readonly offset: number;
  }) => void;
  readonly onReturnToBookmarksRoute: () => void;
  readonly onNotify: (msg: string) => void;
}) {
  const {
    activeDirId,
    route,
    collectionQuery,
    collectionItemsCount,
    collectionsLoading,
    collectionsScrollRef,
    setCollectionQuery,
    closeCollectionDetail,
    onNavigateToLocatedPost,
    onReturnToBookmarksRoute,
    onNotify,
  } = params;

  const [returnSnapshot, setReturnSnapshot] = useState<CollectionReturnSnapshot | null>(null);
  const [locateMeta, setLocateMeta] = useState<ActiveCollectionLocateMeta | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const locateSeqRef = useRef(0);
  const navGenRef = useRef(0);
  const latestContextRef = useRef({ activeDirId, route });
  latestContextRef.current = { activeDirId, route };

  // Case 14: switching directory invalidates ANY in-flight locate and clears stale return snapshot & scroll!
  useEffect(() => {
    navGenRef.current += 1;
    locateSeqRef.current += 1;
    pendingScrollTopRef.current = null;
    setReturnSnapshot(null);
    setLocateMeta(null);
  }, [activeDirId]);

  // Restore saved scrollTop when returning to "我的收藏" after items load
  useEffect(() => {
    if (route !== 'bookmarks' || collectionsLoading) return;
    const targetTop = pendingScrollTopRef.current;
    if (targetTop === null) return;
    const el = collectionsScrollRef.current;
    if (!el) return;
    pendingScrollTopRef.current = null;
    const apply = () => {
      if (collectionsScrollRef.current) {
        collectionsScrollRef.current.scrollTop = targetTop;
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(apply);
    } else {
      apply();
    }
  }, [route, collectionsLoading, collectionItemsCount, collectionsScrollRef]);

  const handleLocateFromCollection = useCallback(
    async (detail: CollectionItemDetailRecord) => {
      if (!detail.canLocateInLibrary) {
        onNotify(detail.sourceStatusMessage || '当前条目无法在本地贴文库中定位');
        return;
      }
      const startDir = latestContextRef.current.activeDirId;
      const dirId = detail.directoryId || startDir;
      if (!dirId || !detail.pageId) return;

      const startGen = navGenRef.current;
      const seq = ++locateSeqRef.current;

      const snapshot: CollectionReturnSnapshot = {
        query: { ...collectionQuery },
        scrollTop: collectionsScrollRef.current?.scrollTop ?? 0,
        openedItemId: detail.id,
        sourcePostId: detail.sourceRecordId,
        label: `我的收藏 · ${
          detail.itemType === 'copy' ? '文案' : detail.itemType === 'visual' ? '画面' : '整贴'
        }`,
      };

      try {
        const located = await locateLibraryPost({
          directoryId: dirId,
          pageId: detail.pageId,
          postRowId: detail.sourceRecordId,
          sort: 'row_desc',
          limit: 60,
        });
        // Case 14: reject late locate if directory/scope changed or another navigation superseded it!
        if (
          seq !== locateSeqRef.current ||
          startGen !== navGenRef.current ||
          latestContextRef.current.activeDirId !== startDir
        ) {
          return;
        }
        if (!located.found) {
          onNotify('本地索引中未找到该贴文（未触发表格同步），已停留在当前收藏视图');
          return;
        }

        // Case 15: preserve EXACT UTF-16 [startOffset, endOffset] for unchanged text,
        // or unique re-located range when text changed with 1 unambiguous match!
        let startOffset: number | null = null;
        let endOffset: number | null = null;
        let exactText: string | null = null;
        let notice: string | null = null;

        if (detail.itemType === 'copy' && detail.sourceField) {
          if (!detail.sourceChanged && !detail.isFullField && detail.snapshotFullText) {
            startOffset = detail.startOffset;
            endOffset = detail.endOffset;
            exactText = detail.snapshotFullText.slice(detail.startOffset, detail.endOffset);
          } else if (
            detail.sourceChanged &&
            detail.canLocateExactTextInCurrent &&
            !detail.isFullField &&
            detail.snapshotFullText &&
            detail.currentFieldText
          ) {
            const slice = detail.snapshotFullText.slice(detail.startOffset, detail.endOffset);
            const matches = findLiteralMatchRanges(detail.currentFieldText, slice, true);
            if (matches.length === 1 && matches[0]) {
              startOffset = matches[0].start;
              endOffset = matches[0].end;
              exactText = slice;
            } else {
              notice = '该字段内容已变更，已定位到对应字段（未强行高亮旧选段）';
            }
          } else if (detail.sourceChanged) {
            notice = '该字段内容已变更，已定位到对应字段（未强行高亮旧选段）';
          }
        }

        setReturnSnapshot(snapshot);
        setLocateMeta({
          postRowId: detail.sourceRecordId,
          field: detail.sourceField || null,
          startOffset,
          endOffset,
          exactText,
          notice,
        });
        closeCollectionDetail();
        onNavigateToLocatedPost({
          pageId: detail.pageId,
          pageName: detail.currentLivePageName || detail.pageName || '子表',
          postId: detail.sourceRecordId,
          sheetRowNumber: located.sheetRowNumber ?? detail.currentLiveRowNumber ?? 2,
          offset: located.offset,
        });
      } catch (err) {
        if (
          seq !== locateSeqRef.current ||
          startGen !== navGenRef.current ||
          latestContextRef.current.activeDirId !== startDir
        ) {
          return;
        }
        onNotify(`定位库内原贴失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [
      closeCollectionDetail,
      collectionQuery,
      collectionsScrollRef,
      onNavigateToLocatedPost,
      onNotify,
    ],
  );

  const handleReturnToCollection = useCallback(() => {
    const snap = returnSnapshot;
    locateSeqRef.current += 1;
    setReturnSnapshot(null);
    setLocateMeta(null);
    if (!snap) return;
    pendingScrollTopRef.current = snap.scrollTop;
    setCollectionQuery(snap.query);
    onReturnToBookmarksRoute();
  }, [returnSnapshot, setCollectionQuery, onReturnToBookmarksRoute]);

  const clearCollectionReturn = useCallback(() => {
    locateSeqRef.current += 1;
    navGenRef.current += 1;
    setReturnSnapshot(null);
    setLocateMeta(null);
    pendingScrollTopRef.current = null;
  }, []);

  return {
    returnSnapshot,
    locateMeta,
    handleLocateFromCollection,
    handleReturnToCollection,
    clearCollectionReturn,
  };
}
