import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { PlatformId } from './types.js';
import {
  locateLibraryPost,
  platformDisplayName,
  type LibraryBootstrapPayload,
  type LibraryPageRecord,
  type LibraryPostRecord,
} from './library-api.js';
import {
  applyVisiblePostAnchor,
  captureVisiblePostAnchor,
  type LibraryRoute,
} from './library-app-helpers.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  EMPTY_FOLLOW_COVERAGE,
  clearLibraryReadingSession,
  deleteLibraryFilterPreset,
  normalizeSavedFilterQuery,
  saveLibraryFilterPreset,
  saveLibraryReadingSession,
  toggleLibraryPageFollow,
  updateLibraryFilterPreset,
  type LibraryCombinedFilterState,
  type LibraryFollowCoverage,
  type LibraryReadingLightboxAnchor,
  type LibraryReadingSessionRecord,
  type LibrarySavedFilterQuery,
  type LibrarySavedFilterRecord,
  type LibrarySearchField,
} from './library-reading-api.js';

export interface PendingAnchorRestore {
  readonly anchorPostRowId: string | null;
  readonly anchorOffsetTop: number;
  readonly fallbackScrollTop: number;
  readonly startedAtMs: number;
  readonly openLightbox?: LibraryReadingLightboxAnchor | null;
}

export interface LibraryReadingTarget {
  readonly route: 'all' | 'page' | 'bookmarks';
  readonly pageId: string | null;
  readonly viewMode?: 'list' | 'gallery' | 'copy';
  readonly filter: PostsFilterKind;
  readonly sort: PostsSortKind;
  readonly platform: PlatformId | '';
  readonly search: string;
  readonly searchField: LibrarySearchField;
  readonly combined: LibraryCombinedFilterState;
  readonly offset: number;
  readonly previewPostId?: string | null;
  readonly clearSelection: boolean;
}

export interface UseLibraryReadingStateParams {
  readonly bootstrap: LibraryBootstrapPayload | null;
  readonly activeDirId: string | null;
  readonly route: LibraryRoute | 'overview' | 'instant';
  readonly activePageId: string | null;
  readonly activePage: LibraryPageRecord | null;
  readonly dirPages: readonly LibraryPageRecord[];
  readonly viewMode: 'list' | 'gallery' | 'copy';
  readonly postFilter: PostsFilterKind;
  readonly postSort: PostsSortKind;
  readonly postPlatform: PlatformId | '';
  readonly postSearch: string;
  readonly searchField: LibrarySearchField;
  readonly setSearchField: (f: LibrarySearchField) => void;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly setCombinedFilters: (
    next:
      | LibraryCombinedFilterState
      | ((prev: LibraryCombinedFilterState) => LibraryCombinedFilterState),
  ) => void;
  readonly postOffset: number;
  readonly newlyAddedBatchId: string | null;
  readonly backfillBatchId: string | null;
  readonly isPostsViewAligned: boolean;
  readonly visiblePosts: readonly LibraryPostRecord[];
  readonly previewPostId: string | null;
  readonly postsScrollRef: RefObject<HTMLDivElement | null>;
  readonly notify: (msg: string) => void;
  readonly onApplyReadingTarget: (target: LibraryReadingTarget) => void;
  readonly onReloadCurrentPostsIfFollowed: () => void;
  readonly onPersonalStateMutated?: () => void;
}

interface PendingReadingAction {
  readonly actionSeq: number;
  readonly scopeKey: string;
  readonly reason: 'scroll' | 'action' | 'lightbox';
  readonly actionAtMs: number;
}

interface AppliedBootstrapPersonalRefs {
  readonly scopeKey: string;
  readonly followedPageIds?: readonly string[];
  readonly followCoverage?: LibraryFollowCoverage;
  readonly savedFilters?: readonly LibrarySavedFilterRecord[];
  readonly lastReadingSession?: LibraryReadingSessionRecord | null;
}

export function useLibraryReadingState(params: UseLibraryReadingStateParams) {
  const {
    bootstrap,
    activeDirId,
    route,
    activePageId,
    activePage,
    dirPages,
    viewMode,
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
    onApplyReadingTarget,
    onReloadCurrentPostsIfFollowed,
    onPersonalStateMutated,
  } = params;

  const [followedPageIdsList, setFollowedPageIdsList] = useState<readonly string[]>([]);
  const [followCoverage, setFollowCoverage] =
    useState<LibraryFollowCoverage>(EMPTY_FOLLOW_COVERAGE);
  const [savedFilters, setSavedFilters] = useState<readonly LibrarySavedFilterRecord[]>([]);
  const [lastReadingSession, setLastReadingSession] = useState<LibraryReadingSessionRecord | null>(
    null,
  );
  const [resumingSession, setResumingSession] = useState(false);

  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [showSavePreset, setShowSavePreset] = useState(false);
  const [showSavedFilters, setShowSavedFilters] = useState(false);
  const [lightboxInitialAnchor, setLightboxInitialAnchor] =
    useState<LibraryReadingLightboxAnchor | null>(null);

  const pendingAnchorRef = useRef<PendingAnchorRestore | null>(null);
  const userManuallyScrolledRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionSeqRef = useRef<number>(0);
  const pendingActionRef = useRef<PendingReadingAction | null>(null);
  const lastFlushedActionSeqRef = useRef<number>(0);
  const lastClearedAtMsRef = useRef<number>(0);
  const lastSavedSessionTsRef = useRef<number>(0);
  const lightboxAnchorRef = useRef<LibraryReadingLightboxAnchor | null>(null);
  const lastAppliedBootstrapRef = useRef<AppliedBootstrapPersonalRefs | null>(null);
  const isBatchView = Boolean(newlyAddedBatchId || backfillBatchId);

  const scopeKey = `${bootstrap?.accountScopePrefix ?? ''}::${activeDirId ?? ''}`;
  const navKey = `${route}|${activePageId ?? ''}|${viewMode}|${postFilter}|${postSort}|${postPlatform}|${postSearch}|${searchField}|${JSON.stringify(combinedFilters)}`;
  const prevScopeKeyRef = useRef<string>(scopeKey);
  const prevNavKeyRef = useRef<string>(navKey);
  const scopeGenRef = useRef<number>(1);
  const followSeqRef = useRef<number>(0);
  const presetSeqRef = useRef<number>(0);
  const sessionSeqRef = useRef<number>(0);
  const resumeNavGenRef = useRef<number>(0);
  const activeResumeIdRef = useRef<number>(0);
  const applyingResumeRef = useRef<boolean>(false);

  // Synchronously invalidate all in-flight work and pending timers on directory/account switch
  // (including A -> B -> A round-trips) before any delayed promise resolves.
  if (prevScopeKeyRef.current !== scopeKey) {
    prevScopeKeyRef.current = scopeKey;
    scopeGenRef.current += 1;
    followSeqRef.current += 1;
    presetSeqRef.current += 1;
    sessionSeqRef.current += 1;
    resumeNavGenRef.current += 1;
    activeResumeIdRef.current += 1;
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingActionRef.current = null;
    pendingAnchorRef.current = null;
    lastAppliedBootstrapRef.current = null;
    lastClearedAtMsRef.current = 0;
    lastSavedSessionTsRef.current = 0;
  }

  if (prevNavKeyRef.current !== navKey) {
    prevNavKeyRef.current = navKey;
    if (!applyingResumeRef.current) {
      resumeNavGenRef.current += 1;
      activeResumeIdRef.current += 1;
    }
  }

  const followedPageIds = useMemo(() => new Set(followedPageIdsList), [followedPageIdsList]);

  useEffect(() => {
    if (!applyingResumeRef.current) {
      setResumingSession(false);
    }
  }, [scopeKey, navKey]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  // Field-level bootstrap sync: unrelated updates (e.g. recentPages-only clones) never replay
  // stale followedPageIds / savedFilters / lastReadingSession; new scope or fresh data still syncs.
  useEffect(() => {
    if (!bootstrap || (activeDirId !== null && bootstrap.activeDirectoryId !== activeDirId)) {
      setFollowedPageIdsList([]);
      setFollowCoverage(EMPTY_FOLLOW_COVERAGE);
      setSavedFilters([]);
      setLastReadingSession(null);
      lastAppliedBootstrapRef.current = null;
      return;
    }
    const prev = lastAppliedBootstrapRef.current;
    const isNewScope = !prev || prev.scopeKey !== scopeKey;
    if (
      isNewScope ||
      bootstrap.followedPageIds !== prev.followedPageIds ||
      bootstrap.followCoverage !== prev.followCoverage
    ) {
      setFollowedPageIdsList(bootstrap.followedPageIds ?? []);
      setFollowCoverage(bootstrap.followCoverage ?? EMPTY_FOLLOW_COVERAGE);
    }
    if (isNewScope || bootstrap.savedFilters !== prev.savedFilters) {
      setSavedFilters(bootstrap.savedFilters ?? []);
    }
    if (isNewScope || bootstrap.lastReadingSession !== prev.lastReadingSession) {
      const incoming = bootstrap.lastReadingSession ?? null;
      const staleAgainstClear =
        !isNewScope &&
        incoming !== null &&
        lastClearedAtMsRef.current > 0 &&
        incoming.clientUpdatedAtMs <= lastClearedAtMsRef.current;
      const staleAgainstLocalSave =
        !isNewScope &&
        incoming !== null &&
        lastSavedSessionTsRef.current > 0 &&
        incoming.clientUpdatedAtMs < lastSavedSessionTsRef.current;
      if (!staleAgainstClear && !staleAgainstLocalSave) {
        setLastReadingSession(incoming);
      }
    }
    lastAppliedBootstrapRef.current = {
      scopeKey,
      followedPageIds: bootstrap.followedPageIds,
      followCoverage: bootstrap.followCoverage,
      savedFilters: bootstrap.savedFilters,
      lastReadingSession: bootstrap.lastReadingSession,
    };
  }, [bootstrap, activeDirId, scopeKey]);

  const currentFilterQuery = useMemo<LibrarySavedFilterQuery>(() => {
    const scope = route === 'page' ? 'page' : route === 'bookmarks' ? 'bookmarks' : 'all';
    return normalizeSavedFilterQuery({
      scope,
      pageId: scope === 'page' ? activePageId : null,
      platform: scope === 'page' ? '' : postPlatform,
      filter: scope === 'bookmarks' ? 'bookmarked' : postFilter,
      sort: postSort,
      search: postSearch,
      searchField,
      pageIds: scope === 'page' ? [] : combinedFilters.pageIds,
      followedOnly: scope === 'page' ? false : combinedFilters.followedOnly,
      datePreset: combinedFilters.datePreset,
      dateFromYmd: combinedFilters.dateFromYmd,
      dateToYmd: combinedFilters.dateToYmd,
      minLikes: combinedFilters.minLikes,
      minComments: combinedFilters.minComments,
      hasZh: combinedFilters.hasZh,
      hasAudioZh: combinedFilters.hasAudioZh,
      hasOcrZh: combinedFilters.hasOcrZh,
    });
  }, [
    route,
    activePageId,
    postPlatform,
    postFilter,
    postSort,
    postSearch,
    searchField,
    combinedFilters,
  ]);

  const currentFilterChips = useMemo<readonly string[]>(() => {
    const q = currentFilterQuery;
    const chips: string[] = [];
    if (q.scope === 'page') {
      chips.push(`单页：${activePage?.pageName || activePage?.pageNameZh || '当前专页'}`);
    } else if (q.scope === 'bookmarks') {
      chips.push('范围：本地收藏');
    } else {
      chips.push('范围：全部贴文');
    }
    if (q.platform) chips.push(`平台：${platformDisplayName(q.platform)}`);
    if (q.followedOnly) chips.push('仅看已关注');
    if (q.pageIds.length > 0) chips.push(`指定来源 ${q.pageIds.length} 个`);
    if (q.datePreset === '7d') chips.push('发布时间：近 7 天');
    else if (q.datePreset === '30d') chips.push('发布时间：近 30 天');
    else if (q.datePreset === 'custom') {
      chips.push(`日期：${q.dateFromYmd || '不限'} ~ ${q.dateToYmd || '不限'}`);
    }
    if (q.minLikes !== null) chips.push(`点赞 ≥ ${q.minLikes}`);
    if (q.minComments !== null) chips.push(`留言 ≥ ${q.minComments}`);
    if (q.hasZh) chips.push('已有中文正文');
    if (q.hasAudioZh) chips.push('已有音频译文');
    if (q.hasOcrZh) chips.push('已有画面文字');
    if (q.filter !== 'all' && !(q.scope === 'bookmarks' && q.filter === 'bookmarked')) {
      chips.push(`快捷：${q.filter}`);
    }
    if (q.search) {
      chips.push(`关键词「${q.search}」(${q.searchField})`);
    }
    return chips;
  }, [currentFilterQuery, activePage]);

  const queueAnchorRestore = useCallback((restore: PendingAnchorRestore) => {
    userManuallyScrolledRef.current = false;
    pendingAnchorRef.current = restore;
  }, []);

  // Apply pending viewport anchor once view is aligned; also re-adjust for late-loading images
  // UNLESS the user scrolls manually (which cancels auto-correction immediately).
  useEffect(() => {
    const el = postsScrollRef.current;
    if (!el) return;
    const cancelOnManualScroll = () => {
      userManuallyScrolledRef.current = true;
      pendingAnchorRef.current = null;
    };
    el.addEventListener('wheel', cancelOnManualScroll, { passive: true });
    el.addEventListener('touchstart', cancelOnManualScroll, { passive: true });
    el.addEventListener('pointerdown', cancelOnManualScroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', cancelOnManualScroll);
      el.removeEventListener('touchstart', cancelOnManualScroll);
      el.removeEventListener('pointerdown', cancelOnManualScroll);
    };
  }, [postsScrollRef, route, viewMode]);

  useEffect(() => {
    const pending = pendingAnchorRef.current;
    if (!pending || !isPostsViewAligned || userManuallyScrolledRef.current) return;
    const el = postsScrollRef.current;
    if (!el) return;

    const runApply = () => {
      if (userManuallyScrolledRef.current || !pendingAnchorRef.current) return;
      isProgrammaticScrollRef.current = true;
      applyVisiblePostAnchor(
        el,
        pending.anchorPostRowId,
        pending.anchorOffsetTop,
        pending.fallbackScrollTop,
      );
      queueMicrotask(() => {
        isProgrammaticScrollRef.current = false;
      });
    };

    runApply();
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(runApply) : null;

    if (pending.openLightbox) {
      setLightboxInitialAnchor(pending.openLightbox);
    }

    // Allow late-loading images to correct an unfinished anchor for up to 1.5s,
    // immediately cancelled on any manual scroll.
    const onLateMediaLoad = (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (target?.tagName !== 'IMG') return;
      if (userManuallyScrolledRef.current) return;
      if (Date.now() - pending.startedAtMs > 1500) {
        pendingAnchorRef.current = null;
        return;
      }
      runApply();
    };
    el.addEventListener('load', onLateMediaLoad, true);
    const expireTimer = setTimeout(() => {
      if (pendingAnchorRef.current === pending) {
        pendingAnchorRef.current = null;
      }
    }, 1500);

    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      el.removeEventListener('load', onLateMediaLoad, true);
      clearTimeout(expireTimer);
    };
  }, [isPostsViewAligned, postsScrollRef, visiblePosts, viewMode]);

  const cancelSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const recordPendingAction = useCallback(
    (reason: 'scroll' | 'action' | 'lightbox', actionAtMs = Date.now()) => {
      const nextSeq = (actionSeqRef.current += 1);
      const next: PendingReadingAction = {
        actionSeq: nextSeq,
        scopeKey,
        reason,
        actionAtMs,
      };
      pendingActionRef.current = next;
      return next;
    },
    [scopeKey],
  );

  const flushReadingSessionNow = useCallback(
    (_explicitReason: 'scroll' | 'action' | 'lightbox' = 'action', overrideActionAtMs?: number) => {
      cancelSaveTimer();
      if (
        !activeDirId ||
        route === 'directory' ||
        route === 'overview' ||
        route === 'instant' ||
        isBatchView ||
        !isPostsViewAligned
      ) {
        return;
      }
      if (visiblePosts.length === 0) return;

      const pending = pendingActionRef.current;
      if (
        !pending ||
        pending.scopeKey !== scopeKey ||
        pending.actionSeq === lastFlushedActionSeqRef.current
      ) {
        return;
      }

      const actionAtMs =
        typeof overrideActionAtMs === 'number' && Number.isFinite(overrideActionAtMs)
          ? Math.trunc(overrideActionAtMs)
          : pending.actionAtMs;
      lastFlushedActionSeqRef.current = pending.actionSeq;
      pendingActionRef.current = null;

      const captured = captureVisiblePostAnchor(postsScrollRef.current);
      const anchorPost =
        (captured.anchorPostRowId
          ? visiblePosts.find((p) => p.id === captured.anchorPostRowId)
          : undefined) ??
        visiblePosts[0] ??
        null;
      if (!anchorPost) return;

      const scope = route;
      const lightboxState =
        previewPostId && visiblePosts.some((p) => p.id === previewPostId)
          ? (lightboxAnchorRef.current ?? {
              postRowId: previewPostId,
              fieldKey: null,
              matchIndex: 0,
            })
          : null;

      const summaryParts: string[] = [];
      if (scope === 'page') {
        summaryParts.push(activePage?.pageName || activePage?.pageNameZh || '单专页');
      } else if (scope === 'bookmarks') {
        summaryParts.push('本地收藏');
      } else {
        summaryParts.push('全部贴文');
      }
      if (postSearch.trim()) {
        summaryParts.push(`搜「${postSearch.trim().slice(0, 18)}」`);
      }
      summaryParts.push(viewMode === 'copy' ? '文案' : viewMode === 'gallery' ? '画廊' : '列表');
      const summaryLabel = summaryParts.join(' · ');

      const payload = {
        directoryId: activeDirId,
        scope,
        pageId: scope === 'page' ? activePageId : null,
        pageBindingSignature: scope === 'page' ? (activePage?.subBindingSignature ?? '') : '',
        viewMode: viewMode === 'copy' ? ('gallery' as const) : viewMode,
        query: currentFilterQuery,
        offset: postOffset,
        anchorPostRowId: anchorPost.id,
        anchorPostId: anchorPost.postId,
        anchorPageId: anchorPost.pageId,
        anchorSubBindingSignature: anchorPost.subBindingSignature,
        anchorOffsetTop: captured.anchorOffsetTop,
        lightbox: lightboxState,
        clientUpdatedAtMs: actionAtMs,
        summaryLabel,
      };

      onPersonalStateMutated?.();
      lastSavedSessionTsRef.current = Math.max(lastSavedSessionTsRef.current, actionAtMs);
      const reqScopeGen = scopeGenRef.current;
      const reqSessionSeq = (sessionSeqRef.current += 1);
      void saveLibraryReadingSession(payload)
        .then((res) => {
          if (scopeGenRef.current !== reqScopeGen || sessionSeqRef.current !== reqSessionSeq) {
            return;
          }
          if (res.session) {
            lastSavedSessionTsRef.current = Math.max(
              lastSavedSessionTsRef.current,
              res.session.clientUpdatedAtMs,
            );
            setLastReadingSession(res.session);
          } else if (res.ignoredStale) {
            setLastReadingSession(null);
          }
        })
        .catch(() => {});
    },
    [
      cancelSaveTimer,
      activeDirId,
      route,
      isBatchView,
      isPostsViewAligned,
      visiblePosts,
      scopeKey,
      postsScrollRef,
      previewPostId,
      activePage,
      activePageId,
      postSearch,
      viewMode,
      currentFilterQuery,
      postOffset,
      onPersonalStateMutated,
    ],
  );

  const flushReadingSessionRef = useRef(flushReadingSessionNow);
  flushReadingSessionRef.current = flushReadingSessionNow;

  const scheduleUnifiedFlush = useCallback(
    (delayMs: number) => {
      cancelSaveTimer();
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        flushReadingSessionRef.current();
      }, delayMs);
    },
    [cancelSaveTimer],
  );

  // Unified debounced save after user scroll settles (never polls; merges with earlier view action using latest timestamp!)
  useEffect(() => {
    const el = postsScrollRef.current;
    if (!el || route === 'directory' || isBatchView || !isPostsViewAligned) return;
    const onScroll = () => {
      if (isProgrammaticScrollRef.current) return;
      recordPendingAction('scroll', Date.now());
      scheduleUnifiedFlush(700);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (pendingActionRef.current?.reason === 'scroll') {
        cancelSaveTimer();
      }
    };
  }, [
    postsScrollRef,
    route,
    isBatchView,
    isPostsViewAligned,
    recordPendingAction,
    scheduleUnifiedFlush,
    cancelSaveTimer,
  ]);

  // Save session shortly after user deliberately enters/changes reading view (consumable pending action; never on passive re-renders)
  useEffect(() => {
    if (route === 'directory' || isBatchView || !isPostsViewAligned || visiblePosts.length === 0) {
      return;
    }
    const pending = pendingActionRef.current;
    if (
      !pending ||
      pending.scopeKey !== scopeKey ||
      pending.actionSeq === lastFlushedActionSeqRef.current ||
      pending.reason !== 'action'
    ) {
      return;
    }
    scheduleUnifiedFlush(350);
    return () => {
      if (pendingActionRef.current?.reason === 'action') {
        cancelSaveTimer();
      }
    };
  }, [
    route,
    activePageId,
    viewMode,
    currentFilterQuery,
    postOffset,
    previewPostId,
    isBatchView,
    isPostsViewAligned,
    visiblePosts.length,
    scopeKey,
    scheduleUnifiedFlush,
    cancelSaveTimer,
  ]);

  const markUserReadingAction = useCallback(() => {
    recordPendingAction('action', Date.now());
    resumeNavGenRef.current += 1;
    activeResumeIdRef.current += 1;
    setResumingSession(false);
  }, [recordPendingAction]);

  const handleLightboxReadingAnchorChange = useCallback(
    (anchor: LibraryReadingLightboxAnchor) => {
      lightboxAnchorRef.current = anchor;
      recordPendingAction('lightbox', Date.now());
      scheduleUnifiedFlush(450);
    },
    [recordPendingAction, scheduleUnifiedFlush],
  );

  const handleToggleFollowPage = useCallback(
    async (pageId: string, nextFollowed: boolean) => {
      if (!activeDirId) return;
      const reqScopeGen = scopeGenRef.current;
      const reqSeq = (followSeqRef.current += 1);
      const prevIds = followedPageIdsList;
      const optimistic = nextFollowed
        ? [...new Set([...prevIds, pageId])]
        : prevIds.filter((id) => id !== pageId);
      setFollowedPageIdsList(optimistic);
      onPersonalStateMutated?.();
      try {
        const res = await toggleLibraryPageFollow(activeDirId, pageId, nextFollowed);
        if (scopeGenRef.current !== reqScopeGen || followSeqRef.current !== reqSeq) return;
        setFollowedPageIdsList(res.followedPageIds);
        setFollowCoverage(res.coverage);
        onPersonalStateMutated?.();
        if (combinedFilters.followedOnly) {
          onReloadCurrentPostsIfFollowed();
        }
        notify(nextFollowed ? '已关注该专页（仅影响个人筛选，0 表格请求）' : '已取消关注该专页');
      } catch (err) {
        if (scopeGenRef.current !== reqScopeGen || followSeqRef.current !== reqSeq) return;
        setFollowedPageIdsList(prevIds);
        notify(err instanceof Error ? err.message : '更新关注状态失败');
      }
    },
    [
      activeDirId,
      followedPageIdsList,
      combinedFilters.followedOnly,
      onReloadCurrentPostsIfFollowed,
      notify,
    ],
  );

  const handleSavePreset = useCallback(
    async (name: string, overwrite: boolean) => {
      if (!activeDirId) return;
      const reqScopeGen = scopeGenRef.current;
      const reqSeq = (presetSeqRef.current += 1);
      const res = await saveLibraryFilterPreset({
        directoryId: activeDirId,
        name,
        query: currentFilterQuery,
        overwrite,
        batchId: newlyAddedBatchId,
        backfillBatchId,
      });
      if (scopeGenRef.current !== reqScopeGen || presetSeqRef.current !== reqSeq) return;
      onPersonalStateMutated?.();
      setSavedFilters(res.presets);
      notify(
        res.overwritten
          ? `已覆盖常用筛选「${res.preset.name}」`
          : `已保存常用筛选「${res.preset.name}」`,
      );
    },
    [
      activeDirId,
      currentFilterQuery,
      newlyAddedBatchId,
      backfillBatchId,
      notify,
      onPersonalStateMutated,
    ],
  );

  const handleRenamePreset = useCallback(
    async (id: string, nextName: string) => {
      if (!activeDirId) return;
      const reqScopeGen = scopeGenRef.current;
      const reqSeq = (presetSeqRef.current += 1);
      const res = await updateLibraryFilterPreset({
        directoryId: activeDirId,
        id,
        name: nextName,
      });
      if (scopeGenRef.current !== reqScopeGen || presetSeqRef.current !== reqSeq) return;
      onPersonalStateMutated?.();
      setSavedFilters(res.presets);
      notify(`已重命名为「${res.preset.name}」`);
    },
    [activeDirId, notify, onPersonalStateMutated],
  );

  const handleOverwritePresetWithCurrent = useCallback(
    async (id: string) => {
      if (!activeDirId) return;
      const reqScopeGen = scopeGenRef.current;
      const reqSeq = (presetSeqRef.current += 1);
      const res = await updateLibraryFilterPreset({
        directoryId: activeDirId,
        id,
        query: currentFilterQuery,
        batchId: newlyAddedBatchId,
        backfillBatchId,
      });
      if (scopeGenRef.current !== reqScopeGen || presetSeqRef.current !== reqSeq) return;
      onPersonalStateMutated?.();
      setSavedFilters(res.presets);
      notify(`已用当前条件更新「${res.preset.name}」`);
    },
    [
      activeDirId,
      currentFilterQuery,
      newlyAddedBatchId,
      backfillBatchId,
      notify,
      onPersonalStateMutated,
    ],
  );

  const handleDeletePreset = useCallback(
    async (id: string) => {
      if (!activeDirId) return;
      const reqScopeGen = scopeGenRef.current;
      const reqSeq = (presetSeqRef.current += 1);
      const res = await deleteLibraryFilterPreset(activeDirId, id);
      if (scopeGenRef.current !== reqScopeGen || presetSeqRef.current !== reqSeq) return;
      onPersonalStateMutated?.();
      setSavedFilters(res.presets);
      notify('已删除常用筛选（不影响库存贴文或收藏）');
    },
    [activeDirId, notify, onPersonalStateMutated],
  );

  const handleApplyPreset = useCallback(
    (preset: LibrarySavedFilterRecord) => {
      if (preset.unsupportedSchema || preset.invalidPageIds.length > 0) {
        notify('该筛选包含已失效来源或不受支持版本，请先修正，未自动放宽为全部');
        return;
      }
      recordPendingAction('action', Date.now());
      resumeNavGenRef.current += 1;
      activeResumeIdRef.current += 1;
      setResumingSession(false);
      const q = preset.query;
      setSearchField(q.searchField);
      setCombinedFilters({
        pageIds: q.pageIds,
        followedOnly: q.followedOnly,
        datePreset: q.datePreset,
        dateFromYmd: q.dateFromYmd,
        dateToYmd: q.dateToYmd,
        minLikes: q.minLikes,
        minComments: q.minComments,
        hasZh: q.hasZh,
        hasAudioZh: q.hasAudioZh,
        hasOcrZh: q.hasOcrZh,
      });
      onApplyReadingTarget({
        route: q.scope,
        pageId: q.scope === 'page' ? q.pageId : null,
        filter: q.filter,
        sort: q.sort,
        platform: q.platform,
        search: q.search,
        searchField: q.searchField,
        combined: {
          pageIds: q.pageIds,
          followedOnly: q.followedOnly,
          datePreset: q.datePreset,
          dateFromYmd: q.dateFromYmd,
          dateToYmd: q.dateToYmd,
          minLikes: q.minLikes,
          minComments: q.minComments,
          hasZh: q.hasZh,
          hasAudioZh: q.hasAudioZh,
          hasOcrZh: q.hasOcrZh,
        },
        offset: 0,
        clearSelection: true,
      });
      notify(`已应用常用筛选「${preset.name}」`);
    },
    [onApplyReadingTarget, notify, setSearchField, setCombinedFilters],
  );

  const handleClearReadingSession = useCallback(async () => {
    if (!activeDirId) return;
    // Synchronously cancel any pending debounced save and invalidate in-flight saves/resumes.
    cancelSaveTimer();
    pendingActionRef.current = null;
    pendingAnchorRef.current = null;
    const clearedAtMs = Date.now();
    lastClearedAtMsRef.current = Math.max(lastClearedAtMsRef.current, clearedAtMs);
    onPersonalStateMutated?.();
    const reqScopeGen = scopeGenRef.current;
    const reqSessionSeq = (sessionSeqRef.current += 1);
    resumeNavGenRef.current += 1;
    activeResumeIdRef.current += 1;
    setResumingSession(false);
    setLastReadingSession(null);
    try {
      const res = await clearLibraryReadingSession(activeDirId, clearedAtMs);
      if (scopeGenRef.current !== reqScopeGen || sessionSeqRef.current !== reqSessionSeq) return;
      if (res?.ignoredStale && res.session) {
        lastSavedSessionTsRef.current = Math.max(
          lastSavedSessionTsRef.current,
          res.session.clientUpdatedAtMs,
        );
        setLastReadingSession(res.session);
        notify('检测到更新的阅读记录，已保留最新位置');
        return;
      }
      notify('已清除本目录的上次阅读记录');
    } catch (err) {
      if (scopeGenRef.current !== reqScopeGen || sessionSeqRef.current !== reqSessionSeq) return;
      notify(err instanceof Error ? err.message : '清除阅读记录失败');
    }
  }, [activeDirId, cancelSaveTimer, notify, onPersonalStateMutated]);

  const handleResumeLastReading = useCallback(async () => {
    if (!activeDirId || !lastReadingSession) return;
    if (lastReadingSession.directoryId !== activeDirId) {
      notify('上次阅读记录不属于当前目录，未恢复');
      return;
    }
    const reqScopeGen = scopeGenRef.current;
    const reqNavGen = (resumeNavGenRef.current += 1);
    const resumeId = (activeResumeIdRef.current += 1);
    setResumingSession(true);
    try {
      const s = lastReadingSession;
      const q = s.query;
      let targetScope = s.scope;
      let targetPageId = s.pageId;
      let noticeMsg: string | null = null;
      let resolvedOffset = s.offset;
      let anchorToRestore: string | null = s.anchorPostRowId;
      let lightboxToOpen: LibraryReadingLightboxAnchor | null = s.lightbox;

      if (targetScope === 'page' && targetPageId) {
        const pageObj = dirPages.find((p) => p.id === targetPageId);
        if (!pageObj) {
          targetScope = 'all';
          targetPageId = null;
          resolvedOffset = 0;
          anchorToRestore = null;
          lightboxToOpen = null;
          noticeMsg = '上次阅读的专页已从目录移除，已丢弃旧页码与灯箱并保留其余有效筛选条件';
        } else if (
          s.pageBindingSignature &&
          pageObj.subBindingSignature &&
          pageObj.subBindingSignature !== s.pageBindingSignature
        ) {
          resolvedOffset = 0;
          anchorToRestore = null;
          lightboxToOpen = null;
          noticeMsg = '上次阅读的专页已更换绑定子表，已丢弃旧页码与灯箱并回到列表顶部';
        }
      }

      if (anchorToRestore && !noticeMsg) {
        const located = await locateLibraryPost({
          directoryId: activeDirId,
          ...(targetScope === 'page' && targetPageId ? { pageId: targetPageId } : {}),
          ...(targetScope !== 'page' && q.pageIds.length > 0 ? { pageIds: q.pageIds } : {}),
          ...(targetScope !== 'page' && q.platform ? { platform: q.platform } : {}),
          ...(targetScope !== 'page' && q.followedOnly ? { followedOnly: true } : {}),
          datePreset: q.datePreset,
          ...(q.dateFromYmd ? { dateFromYmd: q.dateFromYmd } : {}),
          ...(q.dateToYmd ? { dateToYmd: q.dateToYmd } : {}),
          ...(q.minLikes !== null ? { minLikes: q.minLikes } : {}),
          ...(q.minComments !== null ? { minComments: q.minComments } : {}),
          ...(q.hasZh ? { hasZh: true } : {}),
          ...(q.hasAudioZh ? { hasAudioZh: true } : {}),
          ...(q.hasOcrZh ? { hasOcrZh: true } : {}),
          filter: targetScope === 'bookmarks' ? 'bookmarked' : q.filter,
          ...(q.search ? { search: q.search } : {}),
          searchField: q.searchField,
          postRowId: anchorToRestore,
          ...(s.anchorSubBindingSignature
            ? { expectedSubBindingSignature: s.anchorSubBindingSignature }
            : {}),
          sort: q.sort,
          limit: 60,
        });

        if (scopeGenRef.current !== reqScopeGen || resumeNavGenRef.current !== reqNavGen) {
          return;
        }

        if (located.found) {
          resolvedOffset = located.offset;
        } else {
          anchorToRestore = null;
          lightboxToOpen = null;
          resolvedOffset = 0;
          if (located.reason === 'rebound_stale') {
            noticeMsg = '原锚点所在子表已改绑，未跳转到占用原行号的其他贴文，已恢复其余条件';
          } else if (located.reason === 'filtered_out') {
            noticeMsg = '原锚点贴文在当前条件下已被过滤，已恢复查询条件并回到顶部';
          } else {
            noticeMsg = '原锚点贴文已被移除或变更，已恢复其余有效阅读条件';
          }
        }
      }

      if (scopeGenRef.current !== reqScopeGen || resumeNavGenRef.current !== reqNavGen) {
        return;
      }

      const nextCombined: LibraryCombinedFilterState = {
        pageIds: targetScope === 'page' ? [] : q.pageIds,
        followedOnly: targetScope === 'page' ? false : q.followedOnly,
        datePreset: q.datePreset,
        dateFromYmd: q.dateFromYmd,
        dateToYmd: q.dateToYmd,
        minLikes: q.minLikes,
        minComments: q.minComments,
        hasZh: q.hasZh,
        hasAudioZh: q.hasAudioZh,
        hasOcrZh: q.hasOcrZh,
      };
      applyingResumeRef.current = true;
      try {
        setSearchField(q.searchField);
        setCombinedFilters(nextCombined);
        queueAnchorRestore({
          anchorPostRowId: anchorToRestore,
          anchorOffsetTop: anchorToRestore ? s.anchorOffsetTop : 0,
          fallbackScrollTop: 0,
          startedAtMs: Date.now(),
          openLightbox: lightboxToOpen,
        });
        recordPendingAction('action', Date.now());
        onApplyReadingTarget({
          route: targetScope,
          pageId: targetScope === 'page' ? targetPageId : null,
          viewMode: s.viewMode,
          filter: targetScope === 'bookmarks' ? 'bookmarked' : q.filter,
          sort: q.sort,
          platform: targetScope === 'page' ? '' : q.platform,
          search: q.search,
          searchField: q.searchField,
          combined: nextCombined,
          offset: resolvedOffset,
          previewPostId: lightboxToOpen?.postRowId ?? null,
          clearSelection: true,
        });
      } finally {
        applyingResumeRef.current = false;
      }
      notify(noticeMsg ?? `已恢复上次阅读现场（${s.summaryLabel || '已定位原锚点'}）`);
    } catch (err) {
      if (scopeGenRef.current !== reqScopeGen || resumeNavGenRef.current !== reqNavGen) {
        return;
      }
      notify(`恢复上次阅读失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (activeResumeIdRef.current === resumeId) {
        setResumingSession(false);
      }
    }
  }, [
    activeDirId,
    lastReadingSession,
    dirPages,
    queueAnchorRestore,
    recordPendingAction,
    onApplyReadingTarget,
    notify,
    setSearchField,
    setCombinedFilters,
  ]);

  return {
    followedPageIds,
    followCoverage,
    savedFilters,
    lastReadingSession,
    resumingSession,
    showMoreFilters,
    setShowMoreFilters,
    showSavePreset,
    setShowSavePreset,
    showSavedFilters,
    setShowSavedFilters,
    lightboxInitialAnchor,
    setLightboxInitialAnchor,
    currentFilterQuery,
    currentFilterChips,
    isBatchView,
    queueAnchorRestore,
    flushReadingSessionNow,
    markUserReadingAction,
    handleLightboxReadingAnchorChange,
    handleToggleFollowPage,
    handleSavePreset,
    handleRenamePreset,
    handleOverwritePresetWithCurrent,
    handleDeletePreset,
    handleApplyPreset,
    handleResumeLastReading,
    handleClearReadingSession,
    setFollowedPageIdsList,
    setFollowCoverage,
    setSavedFilters,
    setLastReadingSession,
  };
}
