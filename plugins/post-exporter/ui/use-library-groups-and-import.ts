import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import type { LibraryPageRecord } from './library-api.js';
import {
  buildContinueHistoryUpdateOptions,
  confirmQuickImportApi,
  createLibraryGroupApi,
  deleteLibraryGroupApi,
  fetchLibraryGroupsApi,
  fetchQuickImportJobApi,
  fetchQuickImportJobsApi,
  getConfirmableQuickImportMembers,
  isPreviewAlreadyConfirmedError,
  isQuickImportJobCompatibleWithModal,
  parseSupersededConflictError,
  previewQuickImportApi,
  rebindLibraryGroupMemberApi,
  resolveQuickImportEffectiveNowMs,
  stopQuickImportJobApi,
  updateLibraryGroupApi,
  type PageCheckEvaluation,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportServerClockAnchor,
  type QuickImportSupersededConflict,
  type WatchGroupRecord,
} from './library-group-import-api.js';
import {
  applyQuickImportHistoryOptionsPatch,
  buildQuickImportModalInitialState,
  buildQuickImportPreviewSnapshot,
  computeGroupGapWarning,
  pruneSelectedPageIds,
  resolveDefaultHistoryDateRange,
  type GroupEditorModalState,
  type GroupResultReturnAnchor,
  type OpenQuickImportModalOptions,
  type QuickImportHistoryOptionsPatch,
  type QuickImportModalState,
  type WatchGroupSubTab,
} from './library-group-import-selectors.js';
import { runWithServicePreflight, type PreflightModalLaunchContext } from './service-preflight.js';

export {
  isQuickImportJobCompatibleWithModal,
  type GroupEditorModalState,
  type GroupResultReturnAnchor,
  type QuickImportModalState,
  type QuickImportSupersededConflict,
  type WatchGroupSubTab,
};

export type LibraryGroupsImportController = ReturnType<typeof useLibraryGroupsAndImport>;

export function useLibraryGroupsAndImport(params: {
  readonly accountScopePrefix: string | null;
  readonly activeDirId: string | null;
  readonly dirPages: readonly LibraryPageRecord[];
  readonly sandboxWritable: boolean;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onOpenPreflight?: (context: PreflightModalLaunchContext) => void;
  readonly onNotify: (msg: string) => void;
  readonly onRefreshAfterWrite: () => void;
}) {
  const {
    accountScopePrefix,
    activeDirId,
    dirPages,
    sandboxWritable,
    serviceSnapshot,
    onOpenPreflight,
    onNotify,
    onRefreshAfterWrite,
  } = params;

  const [groups, setGroups] = useState<readonly WatchGroupRecord[]>([]);
  const [checkByPageId, setCheckByPageId] = useState<Readonly<Record<string, PageCheckEvaluation>>>(
    {},
  );
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [groupSubTab, setGroupSubTab] = useState<WatchGroupSubTab>('all');
  const [selectedPageIds, setSelectedPageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [quickImportJobs, setQuickImportJobs] = useState<readonly QuickImportJobRecord[]>([]);
  const [groupEditorModal, setGroupEditorModal] = useState<GroupEditorModalState | null>(null);
  const [quickImportModal, setQuickImportModal] = useState<QuickImportModalState | null>(null);
  const [serverClockAnchor, setServerClockAnchor] = useState<QuickImportServerClockAnchor | null>(
    null,
  );
  const [activeGroupResultJobId, setActiveGroupResultJobId] = useState<string | null>(null);
  const [groupResultReturnAnchor, setGroupResultReturnAnchor] =
    useState<GroupResultReturnAnchor | null>(null);

  const scopeKey = `${accountScopePrefix ?? ''}::${activeDirId ?? ''}`;
  const scopeGenRef = useRef(0);
  const groupsReqSeqRef = useRef(0);
  const jobsReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const confirmReqSeqRef = useRef(0);
  const modalSessionIdRef = useRef(0);
  const groupsRef = useRef<readonly WatchGroupRecord[]>([]);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quickImportModalRef = useRef<QuickImportModalState | null>(null);
  const serverClockAnchorRef = useRef<QuickImportServerClockAnchor | null>(null);
  const prevScopeKeyRef = useRef<string>(scopeKey);

  const syncServerClockAnchor = useCallback((serverNowMs?: number) => {
    if (typeof serverNowMs !== 'number' || !Number.isFinite(serverNowMs)) return;
    const anchor: QuickImportServerClockAnchor = { serverNowMs, clientWallMs: Date.now() };
    serverClockAnchorRef.current = anchor;
    setServerClockAnchor(anchor);
  }, []);

  useEffect(
    () => () => {
      modalSessionIdRef.current += 1;
      previewReqSeqRef.current += 1;
      confirmReqSeqRef.current += 1;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    },
    [],
  );

  const updateQuickImportModal = useCallback(
    (
      next:
        | QuickImportModalState
        | null
        | ((prev: QuickImportModalState | null) => QuickImportModalState | null),
    ) => {
      setQuickImportModal((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        quickImportModalRef.current = resolved;
        return resolved;
      });
    },
    [],
  );

  // Reset cross-account / cross-directory selection & active group cleanly on scope switch (D1.2 / D03)
  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      scopeGenRef.current += 1;
      modalSessionIdRef.current += 1;
      previewReqSeqRef.current += 1;
      confirmReqSeqRef.current += 1;
      quickImportModalRef.current = null;
      groupsRef.current = [];
      setGroups([]);
      setCheckByPageId({});
      setActiveGroupId(null);
      setGroupSubTab('all');
      setSelectedPageIds(new Set());
      setQuickImportJobs([]);
      setGroupEditorModal(null);
      setQuickImportModal(null);
      setActiveGroupResultJobId(null);
      setGroupResultReturnAnchor(null);
    }
  }, [scopeKey]);

  const loadGroups = useCallback(
    async (dirIdOverride?: string) => {
      const targetDir = dirIdOverride ?? activeDirId;
      if (!targetDir) {
        groupsRef.current = [];
        setGroups([]);
        setCheckByPageId({});
        return;
      }
      const startScopeGen = scopeGenRef.current;
      const reqSeq = (groupsReqSeqRef.current += 1);
      try {
        const res = await fetchLibraryGroupsApi(targetDir);
        if (startScopeGen !== scopeGenRef.current || reqSeq !== groupsReqSeqRef.current) {
          return;
        }
        const nextGroups = Array.isArray(res?.groups) ? res.groups : [];
        const nextChecks =
          res?.checkByPageId && typeof res.checkByPageId === 'object' ? res.checkByPageId : {};
        groupsRef.current = nextGroups;
        setGroups(nextGroups);
        setCheckByPageId(nextChecks);
        setActiveGroupId((prev) => (prev && nextGroups.some((g) => g.id === prev) ? prev : null));
      } catch {
        // non-fatal during auth refresh
      }
    },
    [activeDirId],
  );

  const loadQuickImportJobs = useCallback(
    async (dirIdOverride?: string) => {
      const targetDir = dirIdOverride ?? activeDirId;
      if (!targetDir) {
        setQuickImportJobs([]);
        return;
      }
      const startScopeGen = scopeGenRef.current;
      const reqSeq = (jobsReqSeqRef.current += 1);
      try {
        const res = await fetchQuickImportJobsApi(targetDir);
        if (startScopeGen !== scopeGenRef.current || reqSeq !== jobsReqSeqRef.current) {
          return;
        }
        syncServerClockAnchor(res?.serverNowMs);
        const nextJobs = Array.isArray(res?.jobs) ? res.jobs : [];
        setQuickImportJobs(nextJobs);
        // Keep open quick-import modal job synced with live progress
        updateQuickImportModal((prev) => {
          if (!prev?.job) return prev;
          const fresh = nextJobs.find((j) => j.id === prev.job?.id);
          if (!fresh) return prev;
          if (fresh.confirmedAtMs === null && !isQuickImportJobCompatibleWithModal(prev, fresh)) {
            return prev;
          }
          return { ...prev, job: fresh };
        });
      } catch {
        // non-fatal
      }
    },
    [activeDirId, updateQuickImportModal],
  );

  useEffect(() => {
    if (!activeDirId) return;
    void loadGroups(activeDirId);
    void loadQuickImportJobs(activeDirId);
  }, [activeDirId, accountScopePrefix, loadGroups, loadQuickImportJobs]);

  // Drop selected IDs that are no longer in the directory pages list (after sync removes rows)
  useEffect(() => {
    setSelectedPageIds((prev) => pruneSelectedPageIds(prev, dirPages) ?? prev);
  }, [dirPages]);

  const activeGroup = useMemo(
    () => (activeGroupId ? (groups.find((g) => g.id === activeGroupId) ?? null) : null),
    [groups, activeGroupId],
  );

  const toggleSelectPage = useCallback((pageId: string) => {
    setSelectedPageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  }, []);

  const toggleSelectVisiblePages = useCallback((visiblePageIds: readonly string[]) => {
    if (visiblePageIds.length === 0) return;
    setSelectedPageIds((prev) => {
      const allSelected = visiblePageIds.every((id) => prev.has(id));
      const next = new Set(prev);
      if (allSelected) {
        for (const id of visiblePageIds) next.delete(id);
      } else {
        for (const id of visiblePageIds) next.add(id);
      }
      return next;
    });
  }, []);

  const selectFollowedPages = useCallback(
    (followedPageIds: ReadonlySet<string>) => {
      const validFollowed = dirPages.filter((p) => followedPageIds.has(p.id)).map((p) => p.id);
      if (validFollowed.length === 0) {
        onNotify('当前目录暂无已关注专页');
        return;
      }
      setSelectedPageIds(new Set(validFollowed));
      onNotify(`已选中 ${validFollowed.length} 个已关注专页，可直接「存为常导组」或查新`);
    },
    [dirPages, onNotify],
  );

  const clearSelectedPages = useCallback(() => {
    setSelectedPageIds(new Set());
  }, []);

  const openCreateGroupModal = useCallback(
    (initialPageIds?: readonly string[]) => {
      setGroupEditorModal({
        mode: 'create',
        group: null,
        initialPageIds: initialPageIds ? [...initialPageIds] : [...selectedPageIds],
      });
    },
    [selectedPageIds],
  );

  const openEditGroupModal = useCallback((group: WatchGroupRecord) => {
    setGroupEditorModal({
      mode: 'edit',
      group,
      initialPageIds: group.members.map((m) => m.pageId),
    });
  }, []);

  const handleSaveGroup = useCallback(
    async (input: {
      readonly name: string;
      readonly pageIds: readonly string[];
      readonly recentDays: number;
      readonly maxCount: number;
    }) => {
      if (!activeDirId || !groupEditorModal) return;
      if (groupEditorModal.mode === 'create') {
        const res = await createLibraryGroupApi({
          directoryId: activeDirId,
          ...input,
        });
        await loadGroups(activeDirId);
        setActiveGroupId(res.group.id);
        setGroupSubTab('all');
        onNotify(`已创建常导组「${res.group.name}」（${res.group.memberCount} 页）`);
      } else if (groupEditorModal.group) {
        const res = await updateLibraryGroupApi({
          directoryId: activeDirId,
          groupId: groupEditorModal.group.id,
          ...input,
        });
        await loadGroups(activeDirId);
        onNotify(`已更新常导组「${res.group.name}」`);
      }
    },
    [activeDirId, groupEditorModal, loadGroups, onNotify],
  );

  const handleRebindMember = useCallback(
    async (groupId: string, pageId: string) => {
      if (!activeDirId) return;
      const res = await rebindLibraryGroupMemberApi({
        directoryId: activeDirId,
        groupId,
        pageId,
      });
      await loadGroups(activeDirId);
      setGroupEditorModal((prev) =>
        prev?.group?.id === groupId ? { ...prev, group: res.group } : prev,
      );
      onNotify('已重新确认该成员的当前子表绑定');
    },
    [activeDirId, loadGroups, onNotify],
  );

  const handleDeleteGroup = useCallback(
    async (groupId: string) => {
      if (!activeDirId) return;
      await deleteLibraryGroupApi({ directoryId: activeDirId, groupId });
      await loadGroups(activeDirId);
      setActiveGroupId((prev) => (prev === groupId ? null : prev));
      onNotify('已删除常导组（专页、子表、关注与收藏均不受影响）');
    },
    [activeDirId, loadGroups, onNotify],
  );

  const computeGapWarning = useCallback(
    (targetPageIds: readonly string[], recentDays: number): string | null =>
      computeGroupGapWarning(checkByPageId, targetPageIds, recentDays),
    [checkByPageId],
  );

  const cancelAbandonedLatePreview = useCallback(
    (
      lateJob: QuickImportJobRecord,
      opts?: {
        readonly surfaceFailureOnSessionId?: number;
        readonly expectedPreviewReqSeq?: number;
      },
    ) => {
      if (
        lateJob.confirmedAtMs !== null ||
        (lateJob.status !== 'previewed' && lateJob.status !== 'previewing')
      ) {
        return;
      }
      void stopQuickImportJobApi(lateJob.id, { onlyIfUnconfirmed: true })
        .then(() => {
          void loadQuickImportJobs();
          void loadGroups();
          if (
            opts?.surfaceFailureOnSessionId !== undefined &&
            modalSessionIdRef.current === opts.surfaceFailureOnSessionId &&
            (opts.expectedPreviewReqSeq === undefined ||
              previewReqSeqRef.current === opts.expectedPreviewReqSeq)
          ) {
            updateQuickImportModal((prev) =>
              prev && prev.modalSessionId === opts.surfaceFailureOnSessionId && !prev.previewing
                ? { ...prev, error: '已取消后台未确认预览计划' }
                : prev,
            );
          }
        })
        .catch((err) => {
          void loadQuickImportJobs();
          void loadGroups();
          if (isPreviewAlreadyConfirmedError(err)) return;
          const msg = err instanceof Error ? err.message : String(err);
          onNotify(`后台取消未确认预览失败（${msg}），请在任务中心核对或停止`);
          if (
            opts?.surfaceFailureOnSessionId !== undefined &&
            modalSessionIdRef.current === opts.surfaceFailureOnSessionId &&
            (opts.expectedPreviewReqSeq === undefined ||
              previewReqSeqRef.current === opts.expectedPreviewReqSeq)
          ) {
            updateQuickImportModal((prev) =>
              prev && prev.modalSessionId === opts.surfaceFailureOnSessionId && !prev.previewing
                ? {
                    ...prev,
                    job: isQuickImportJobCompatibleWithModal(prev, lateJob) ? lateJob : prev.job,
                    error: `取消后台预览失败：${msg}（可在下方重试取消或前往任务中心处理）`,
                  }
                : prev,
            );
          }
        });
    },
    [loadGroups, loadQuickImportJobs, onNotify, updateQuickImportModal],
  );

  const openQuickImportModal = useCallback(
    (opts: OpenQuickImportModalOptions) => {
      const prevUnconfirmed =
        quickImportModalRef.current &&
        !quickImportModalRef.current.confirming &&
        quickImportModalRef.current.job &&
        quickImportModalRef.current.job.confirmedAtMs === null
          ? quickImportModalRef.current.job
          : null;
      // Every new open (including A -> B -> A in the same directory) invalidates all prior modal requests
      const nextSessionId = (modalSessionIdRef.current += 1);
      previewReqSeqRef.current += 1;
      confirmReqSeqRef.current += 1;
      if (prevUnconfirmed) {
        cancelAbandonedLatePreview(prevUnconfirmed);
      }
      updateQuickImportModal(
        buildQuickImportModalInitialState({
          nextSessionId,
          activeDirId,
          opts,
          groups: groupsRef.current,
          checkByPageId,
        }),
      );
    },
    [activeDirId, cancelAbandonedLatePreview, checkByPageId, updateQuickImportModal],
  );

  const handleChangeQuickImportScope = useCallback(
    (next: { readonly recentDays: number; readonly maxCount: number }) => {
      const current = quickImportModalRef.current;
      if (!current) return;
      if (current.recentDays === next.recentDays && current.maxCount === next.maxCount) return;
      const prevUnconfirmed =
        !current.confirming && current.job && current.job.confirmedAtMs === null
          ? current.job
          : null;
      previewReqSeqRef.current += 1;
      if (prevUnconfirmed) {
        cancelAbandonedLatePreview(prevUnconfirmed);
      }
      updateQuickImportModal((prev) =>
        prev
          ? {
              ...prev,
              recentDays: next.recentDays,
              maxCount: next.maxCount,
              gapWarningSummary: computeGapWarning(prev.pageIds ?? [], next.recentDays),
              ...(prev.job && prev.job.confirmedAtMs === null ? { job: null } : {}),
              previewing: false,
              supersededConflict: null,
              error: null,
            }
          : prev,
      );
    },
    [cancelAbandonedLatePreview, computeGapWarning, updateQuickImportModal],
  );

  const handleChangeQuickImportHistoryOptions = useCallback(
    (patch: QuickImportHistoryOptionsPatch) => {
      const current = quickImportModalRef.current;
      if (!current) return;
      const prevUnconfirmed =
        !current.confirming && current.job && current.job.confirmedAtMs === null
          ? current.job
          : null;
      previewReqSeqRef.current += 1;
      if (prevUnconfirmed) cancelAbandonedLatePreview(prevUnconfirmed);
      updateQuickImportModal((prev) =>
        prev ? applyQuickImportHistoryOptionsPatch(prev, patch, checkByPageId) : prev,
      );
    },
    [cancelAbandonedLatePreview, checkByPageId, updateQuickImportModal],
  );

  const openContinueHistoryForJob = useCallback(
    (job: QuickImportJobRecord) => {
      const targetPageIds = job.members.map((m) => m.pageId);
      const historyOpts = buildContinueHistoryUpdateOptions({
        dateFrom: job.dateFrom ?? '2026-06-25',
        dateTo: job.dateTo ?? '2026-12-22',
        maxCount: job.maxCount,
        minLikes: job.minLikes ?? 2,
        timeZone: job.timeZone ?? 'Asia/Shanghai',
        translateWithAiOnly: true,
      });
      openQuickImportModal({
        mode: targetPageIds.length === 1 ? 'single_page' : 'manual_selection',
        title: `继续补历史（${targetPageIds.length} 页）`,
        pageIds: targetPageIds,
        targetCountHint: targetPageIds.length,
        recentDays: job.recentDays,
        maxCount: historyOpts.maxCount,
        rangeMode: 'history_range',
        dateFrom: historyOpts.dateFrom,
        dateTo: historyOpts.dateTo,
        timeZone: historyOpts.timeZone,
        minLikes: historyOpts.minLikes,
        translateWithAiOnly: true,
        ...(job.enrichOcr ? { enrichOcr: true } : {}),
        ...(job.enrichAudio ? { enrichAudio: true } : {}),
        ...(job.audioTranslationEngine
          ? { audioTranslationEngine: job.audioTranslationEngine }
          : {}),
        ...(job.aiStudioModelId ? { aiStudioModelId: job.aiStudioModelId } : {}),
        ...(job.aiStudioThinkingLevel ? { aiStudioThinkingLevel: job.aiStudioThinkingLevel } : {}),
        skipVideoCoverOcrWhenAudioEnabled: job.skipVideoCoverOcrWhenAudioEnabled ?? true,
      });
    },
    [openQuickImportModal],
  );

  const closeQuickImportModal = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!current) {
      modalSessionIdRef.current += 1;
      previewReqSeqRef.current += 1;
      confirmReqSeqRef.current += 1;
      return;
    }
    const closingSessionId = current.modalSessionId;
    const isUnconfirmedPlan =
      current.job !== null &&
      current.job.confirmedAtMs === null &&
      (current.job.status === 'previewed' || current.job.status === 'previewing') &&
      !current.confirming;

    // If confirming is in-flight, or job is already confirmed/running/done, closing only hides the modal
    // without touching or stopping the confirmed task (Task Center retains full control & reconcile).
    if (!isUnconfirmedPlan) {
      modalSessionIdRef.current += 1;
      previewReqSeqRef.current += 1;
      confirmReqSeqRef.current += 1;
      updateQuickImportModal(null);
      return;
    }

    const unconfirmedJob = current.job;
    if (!unconfirmedJob) {
      modalSessionIdRef.current += 1;
      previewReqSeqRef.current += 1;
      updateQuickImportModal(null);
      return;
    }

    updateQuickImportModal((prev) =>
      prev && prev.modalSessionId === closingSessionId
        ? { ...prev, cancelling: true, error: null }
        : prev,
    );
    try {
      await stopQuickImportJobApi(unconfirmedJob.id, { onlyIfUnconfirmed: true });
      if (modalSessionIdRef.current === closingSessionId) {
        modalSessionIdRef.current += 1;
        previewReqSeqRef.current += 1;
        confirmReqSeqRef.current += 1;
        updateQuickImportModal(null);
      }
      void loadQuickImportJobs();
      void loadGroups();
    } catch (err) {
      if (isPreviewAlreadyConfirmedError(err)) {
        // Another window already confirmed this plan: close cleanly without interrupting it!
        if (modalSessionIdRef.current === closingSessionId) {
          modalSessionIdRef.current += 1;
          previewReqSeqRef.current += 1;
          confirmReqSeqRef.current += 1;
          updateQuickImportModal(null);
        }
        onNotify('该计划已在其他窗口确认执行，未中断执行中的任务（可在任务中心查看）');
        void loadQuickImportJobs();
        void loadGroups();
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      updateQuickImportModal((prev) =>
        prev && prev.modalSessionId === closingSessionId
          ? {
              ...prev,
              cancelling: false,
              error: `取消未确认计划失败：${msg}（请重试取消或打开任务中心处理）`,
            }
          : prev,
      );
    }
  }, [loadGroups, loadQuickImportJobs, onNotify, updateQuickImportModal]);

  const runGeneratePlanWithOverrides = useCallback(
    async (override?: {
      readonly mode?: QuickImportJobMode;
      readonly clearGroupId?: boolean;
      readonly groupMemberPageIds?: readonly string[];
      readonly pageIds?: readonly string[];
      readonly targetCountHint?: number;
      readonly title?: string;
    }) => {
      const current = quickImportModalRef.current;
      if (!activeDirId || !current) return;
      if (!sandboxWritable) {
        updateQuickImportModal((prev) =>
          prev ? { ...prev, error: '当前处于日用只读模式（仅浏览，尚未开放导入）' } : prev,
        );
        return;
      }
      const prevUnconfirmed =
        !current.confirming && current.job && current.job.confirmedAtMs === null
          ? current.job
          : null;
      const startScopeGen = scopeGenRef.current;
      const startModalSession = current.modalSessionId;
      const reqSeq = (previewReqSeqRef.current += 1);
      if (prevUnconfirmed) {
        cancelAbandonedLatePreview(prevUnconfirmed);
      }
      const nextMode = override?.mode ?? current.mode;
      const isGroupMode = nextMode === 'group_unchecked' || nextMode === 'group_all';
      const nextGroupId = override?.clearGroupId ? undefined : current.groupId;
      const nextPageIds = isGroupMode
        ? undefined
        : override && 'pageIds' in override
          ? override.pageIds
          : current.pageIds;
      const nextTargetCountHint = override?.targetCountHint ?? current.targetCountHint;
      const nextTitle = override?.title ?? current.title;

      // Resolve authoritative local watch group member universe for group modes (0 remote Sheets reads)
      let resolvedGroupMemberPageIds: readonly string[] | undefined = isGroupMode
        ? (override?.groupMemberPageIds ??
          groupsRef.current
            .find((g) => g.id === nextGroupId && g.directoryId === activeDirId)
            ?.members.map((m) => m.pageId) ??
          current.groupMemberPageIds)
        : undefined;

      updateQuickImportModal((prev) => {
        if (!prev || prev.modalSessionId !== startModalSession) return prev;
        const {
          pageIds: _oldPageIds,
          groupId: _oldGroupId,
          groupMemberPageIds: _oldGroupMemberIds,
          ...rest
        } = prev;
        return {
          ...rest,
          mode: nextMode,
          title: nextTitle,
          targetCountHint: nextTargetCountHint,
          ...(nextGroupId ? { groupId: nextGroupId } : {}),
          ...(isGroupMode && resolvedGroupMemberPageIds
            ? { groupMemberPageIds: [...resolvedGroupMemberPageIds] }
            : {}),
          ...(!isGroupMode && nextPageIds && nextPageIds.length > 0
            ? { pageIds: [...nextPageIds] }
            : {}),
          previewing: true,
          job: null,
          supersededConflict: null,
          error: null,
        };
      });

      try {
        if (
          isGroupMode &&
          nextGroupId &&
          (!resolvedGroupMemberPageIds || resolvedGroupMemberPageIds.length === 0)
        ) {
          const freshGroupsRes = await fetchLibraryGroupsApi(activeDirId);
          if (
            startScopeGen !== scopeGenRef.current ||
            startModalSession !== modalSessionIdRef.current ||
            reqSeq !== previewReqSeqRef.current
          ) {
            return;
          }
          const freshGroups = Array.isArray(freshGroupsRes?.groups) ? freshGroupsRes.groups : [];
          groupsRef.current = freshGroups;
          setGroups(freshGroups);
          const foundGroup = freshGroups.find(
            (g) => g.id === nextGroupId && g.directoryId === activeDirId,
          );
          if (!foundGroup) {
            updateQuickImportModal((prev) =>
              prev && prev.modalSessionId === startModalSession
                ? {
                    ...prev,
                    previewing: false,
                    job: null,
                    error: '未找到对应的本机常导组，请关闭弹窗刷新常导组列表后重试',
                  }
                : prev,
            );
            return;
          }
          resolvedGroupMemberPageIds = foundGroup.members.map(
            (m: { readonly pageId: string }) => m.pageId,
          );
          updateQuickImportModal((prev) =>
            prev && prev.modalSessionId === startModalSession
              ? {
                  ...prev,
                  sourceGroupName: foundGroup.name,
                  groupMemberPageIds: [...(resolvedGroupMemberPageIds ?? [])],
                }
              : prev,
          );
        }

        const snapshot = buildQuickImportPreviewSnapshot({
          activeDirId,
          current,
          nextMode,
          isGroupMode,
          nextGroupId,
          nextPageIds,
        });
        const res = await previewQuickImportApi(snapshot);
        syncServerClockAnchor(res.serverNowMs ?? res.job?.updatedAtMs);
        const isStaleSession =
          startScopeGen !== scopeGenRef.current ||
          startModalSession !== modalSessionIdRef.current ||
          reqSeq !== previewReqSeqRef.current;
        if (isStaleSession) {
          // Late unconfirmed preview from a closed, switched, or stopped modal MUST NEVER bind to another modal,
          // and MUST cancel its own unconfirmed job so it exits pending todos cleanly.
          cancelAbandonedLatePreview(res.job, {
            ...(startModalSession === modalSessionIdRef.current
              ? {
                  surfaceFailureOnSessionId: startModalSession,
                  expectedPreviewReqSeq: previewReqSeqRef.current,
                }
              : {}),
          });
          return;
        }
        const liveModal = quickImportModalRef.current;
        if (!liveModal || !isQuickImportJobCompatibleWithModal(liveModal, res.job)) {
          // Current non-stale request returned an incompatible plan: cancel it safely AND exit busy state!
          cancelAbandonedLatePreview(res.job);
          updateQuickImportModal((prev) =>
            prev && prev.modalSessionId === startModalSession
              ? {
                  ...prev,
                  previewing: false,
                  job: null,
                  error:
                    '返回的计划与当前弹窗目标或范围不一致，已自动取消该未确认计划，请核对范围后重试生成计划',
                }
              : prev,
          );
          return;
        }
        updateQuickImportModal((prev) =>
          prev &&
          prev.modalSessionId === startModalSession &&
          isQuickImportJobCompatibleWithModal(prev, res.job)
            ? {
                ...prev,
                previewing: false,
                job: res.job,
                targetCountHint: res.job.members.length,
                gapWarningSummary: computeGapWarning(
                  res.job.members.map((m) => m.pageId),
                  res.job.recentDays,
                ),
                supersededConflict: null,
                error: null,
              }
            : prev,
        );
        void loadQuickImportJobs(activeDirId);
        void loadGroups(activeDirId);
      } catch (err) {
        if (
          startScopeGen !== scopeGenRef.current ||
          startModalSession !== modalSessionIdRef.current ||
          reqSeq !== previewReqSeqRef.current
        ) {
          return;
        }
        updateQuickImportModal((prev) =>
          prev && prev.modalSessionId === startModalSession
            ? {
                ...prev,
                previewing: false,
                error: err instanceof Error ? err.message : String(err),
              }
            : prev,
        );
      }
    },
    [
      activeDirId,
      sandboxWritable,
      computeGapWarning,
      loadGroups,
      loadQuickImportJobs,
      cancelAbandonedLatePreview,
      updateQuickImportModal,
    ],
  );

  const handleGeneratePlan = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!current || !onOpenPreflight || !sandboxWritable) {
      await runGeneratePlanWithOverrides();
      return;
    }
    const targetIds = new Set(current.pageIds ?? current.groupMemberPageIds ?? []);
    const platforms = [
      ...new Set(
        dirPages.filter((p) => targetIds.size === 0 || targetIds.has(p.id)).map((p) => p.platform),
      ),
    ];
    await runWithServicePreflight({
      entryKind: 'library-quick-import',
      title: `${current.title || '批量快速导新'} · 启动前服务体检`,
      platforms,
      ocrEnabled: Boolean(current.enrichOcr),
      translateEnabled: Boolean(current.translateWithAiOnly),
      textTranslationEngine: 'ai-studio',
      audioEnabled: Boolean(current.enrichAudio),
      audioTranslationEngine: current.audioTranslationEngine ?? 'ai-studio',
      ...(serviceSnapshot !== undefined ? { serviceSnapshot } : {}),
      onOpenPreflight,
      onProceed: () => runGeneratePlanWithOverrides(),
    });
  }, [dirPages, onOpenPreflight, runGeneratePlanWithOverrides, sandboxWritable, serviceSnapshot]);

  const handleRepreviewRemainingAfterConflict = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!activeDirId || !current?.supersededConflict || current.supersededConflict.allCovered) {
      return;
    }
    const remIds = current.supersededConflict.remainingPageIds;
    if (current.mode === 'group_unchecked') {
      // Keep `group_unchecked` (NEVER auto-switch to `group_all`); server selects only remaining unchecked pages.
      await runGeneratePlanWithOverrides({
        targetCountHint: remIds.length > 0 ? remIds.length : current.targetCountHint,
      });
      return;
    }
    if (current.mode === 'group_all') {
      // Strictly limit remaining pages via explicit `manual_selection` (preserving C while NOT re-fetching covered A!).
      const startSession = current.modalSessionId;
      const oldReadySet = new Set(
        (current.job?.members ?? []).filter((m) => m.status === 'previewed').map((m) => m.pageId),
      );
      let grp = current.groupId
        ? (groupsRef.current.find(
            (g) => g.id === current.groupId && g.directoryId === activeDirId,
          ) ?? null)
        : null;
      if (!grp && current.groupId) {
        try {
          const fresh = await fetchLibraryGroupsApi(activeDirId);
          if (modalSessionIdRef.current !== startSession) return;
          const nextGroups = Array.isArray(fresh?.groups) ? fresh.groups : [];
          groupsRef.current = nextGroups;
          setGroups(nextGroups);
          grp =
            nextGroups.find((g) => g.id === current.groupId && g.directoryId === activeDirId) ??
            null;
        } catch {
          grp = null;
        }
      }
      const validGroupMembers = grp
        ? new Set(grp.members.filter((m) => m.status === 'valid').map((m) => m.pageId))
        : null;
      const allValidInPlanAndGroup =
        remIds.length > 0 &&
        validGroupMembers !== null &&
        remIds.every((id) => oldReadySet.has(id) && validGroupMembers.has(id));
      if (!allValidInPlanAndGroup) {
        updateQuickImportModal((prev) =>
          prev && prev.modalSessionId === startSession
            ? {
                ...prev,
                error: '原常导组成员或绑定已变动，请关闭弹窗核对常导组后重新生成计划',
              }
            : prev,
        );
        return;
      }
      const baseLabel = current.sourceGroupName
        ? `全部重新检查 · ${current.sourceGroupName}`
        : current.title.replace(/（剩余 \d+ 页）$/, '');
      await runGeneratePlanWithOverrides({
        mode: 'manual_selection',
        clearGroupId: true,
        pageIds: remIds,
        targetCountHint: remIds.length,
        title: `${baseLabel}（剩余 ${remIds.length} 页）`,
      });
      return;
    }
    if (remIds.length > 0) {
      await runGeneratePlanWithOverrides({
        pageIds: remIds,
        targetCountHint: remIds.length,
      });
      return;
    }
    await runGeneratePlanWithOverrides();
  }, [activeDirId, runGeneratePlanWithOverrides, updateQuickImportModal]);

  const handleExplicitRecheckAfterConflict = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!current) return;
    if (current.groupId && current.mode === 'group_unchecked') {
      const grp = activeDirId
        ? groupsRef.current.find((g) => g.id === current.groupId && g.directoryId === activeDirId)
        : null;
      const fullGroupIds = grp ? grp.members.map((m) => m.pageId) : current.groupMemberPageIds;
      const nextTitle = current.title.includes('今日未查')
        ? current.title.replace('今日未查', '全部重新检查')
        : `全部重新检查 · ${current.sourceGroupName ?? current.title}`;
      await runGeneratePlanWithOverrides({
        mode: 'group_all',
        ...(fullGroupIds && fullGroupIds.length > 0 ? { groupMemberPageIds: fullGroupIds } : {}),
        targetCountHint: fullGroupIds?.length ?? current.targetCountHint,
        title: nextTitle,
      });
      return;
    }
    await runGeneratePlanWithOverrides();
  }, [activeDirId, runGeneratePlanWithOverrides]);

  const handleChangeQuickImportAutoCreate = useCallback(
    (enabled: boolean) => {
      updateQuickImportModal((prev) =>
        prev ? { ...prev, autoCreateUnlinked: enabled, error: null } : prev,
      );
    },
    [updateQuickImportModal],
  );

  const handleChangeQuickImportAiOnly = useCallback(
    (enabled: boolean) => {
      updateQuickImportModal((prev) =>
        prev ? { ...prev, translateWithAiOnly: enabled, error: null } : prev,
      );
    },
    [updateQuickImportModal],
  );

  const handleStopPreview = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!current) return;
    const activeSession = current.modalSessionId;
    previewReqSeqRef.current += 1;
    const jobId = current.job?.confirmedAtMs === null ? current.job.id : null;
    if (jobId) {
      try {
        const res = await stopQuickImportJobApi(jobId, { onlyIfUnconfirmed: true });
        updateQuickImportModal((prev) =>
          prev && prev.modalSessionId === activeSession
            ? { ...prev, previewing: false, job: res.job, error: null }
            : prev,
        );
        void loadQuickImportJobs();
        void loadGroups();
        return;
      } catch (err) {
        if (isPreviewAlreadyConfirmedError(err)) {
          onNotify('该计划已在其他窗口确认执行，未中断执行中的任务');
          updateQuickImportModal((prev) =>
            prev && prev.modalSessionId === activeSession ? { ...prev, previewing: false } : prev,
          );
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateQuickImportModal((prev) =>
          prev && prev.modalSessionId === activeSession
            ? {
                ...prev,
                previewing: false,
                error: `停止预览失败：${msg}（请重试或前往任务中心处理）`,
              }
            : prev,
        );
        return;
      }
    }
    updateQuickImportModal((prev) =>
      prev && prev.modalSessionId === activeSession
        ? {
            ...prev,
            previewing: false,
            error: '已停止当前预览等待，后台若返回未确认计划将自动取消（取消失败时会提示处理）',
          }
        : prev,
    );
  }, [loadGroups, loadQuickImportJobs, onNotify, updateQuickImportModal]);

  const handleConfirmImport = useCallback(async () => {
    const current = quickImportModalRef.current;
    if (!current?.job) return;
    const job = current.job;
    const effectiveNowMs = resolveQuickImportEffectiveNowMs(serverClockAnchorRef.current);
    const confirmableMembers = getConfirmableQuickImportMembers(job, effectiveNowMs);
    if (
      current.previewing ||
      current.confirming ||
      current.cancelling ||
      current.supersededConflict?.staleJobId === job.id ||
      job.status !== 'previewed' ||
      job.confirmedAtMs !== null ||
      confirmableMembers.length === 0 ||
      !isQuickImportJobCompatibleWithModal(current, job)
    ) {
      updateQuickImportModal((prev) =>
        prev && prev.modalSessionId === current.modalSessionId
          ? {
              ...prev,
              error:
                confirmableMembers.length === 0
                  ? '当前计划已过期或没有可确认专页，已拒绝确认，请重新生成计划'
                  : '当前计划与本弹窗目标或范围不一致，已拒绝确认，请重新生成计划',
            }
          : prev,
      );
      return;
    }
    const startScopeGen = scopeGenRef.current;
    const startModalSession = current.modalSessionId;
    const reqSeq = (confirmReqSeqRef.current += 1);
    const expectedPageIds = confirmableMembers.map((m) => m.pageId);
    updateQuickImportModal((prev) =>
      prev && prev.modalSessionId === startModalSession && prev.job?.id === job.id
        ? { ...prev, confirming: true, error: null }
        : prev,
    );
    try {
      const res = await confirmQuickImportApi({
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
        expectedPageIds,
      });
      syncServerClockAnchor(res.serverNowMs);
      onNotify(`已确认并启动串行导入（共 ${expectedPageIds.length} 页）`);
      onRefreshAfterWrite();
      void loadQuickImportJobs();
      if (
        startScopeGen !== scopeGenRef.current ||
        startModalSession !== modalSessionIdRef.current ||
        reqSeq !== confirmReqSeqRef.current
      ) {
        return;
      }
      updateQuickImportModal((prev) =>
        prev && prev.modalSessionId === startModalSession && prev.job?.id === job.id
          ? { ...prev, confirming: false, job: res.job, error: null }
          : prev,
      );
      // Poll briefly ONLY while this exact modal session & job is actively running
      if (res.job.status === 'running' || res.job.status === 'previewing') {
        const pollJobId = res.job.id;
        const refreshUntilSettled = async () => {
          for (let i = 0; i < 60; i += 1) {
            await new Promise<void>((r) => {
              if (pollTimerRef.current !== null) clearTimeout(pollTimerRef.current);
              pollTimerRef.current = setTimeout(() => {
                pollTimerRef.current = null;
                r();
              }, 400);
            });
            if (
              startScopeGen !== scopeGenRef.current ||
              startModalSession !== modalSessionIdRef.current
            ) {
              return;
            }
            try {
              const latest = await fetchQuickImportJobApi(pollJobId);
              syncServerClockAnchor(latest?.serverNowMs);
              if (
                !latest?.job ||
                startScopeGen !== scopeGenRef.current ||
                startModalSession !== modalSessionIdRef.current
              ) {
                return;
              }
              updateQuickImportModal((prev) =>
                prev && prev.modalSessionId === startModalSession && prev.job?.id === pollJobId
                  ? { ...prev, job: latest.job }
                  : prev,
              );
              if (latest.job.status !== 'running' && latest.job.status !== 'previewing') {
                onRefreshAfterWrite();
                void loadGroups();
                void loadQuickImportJobs();
                return;
              }
            } catch {
              return;
            }
          }
        };
        void refreshUntilSettled();
      }
    } catch (err) {
      if (
        startScopeGen !== scopeGenRef.current ||
        startModalSession !== modalSessionIdRef.current ||
        reqSeq !== confirmReqSeqRef.current
      ) {
        return;
      }
      const superseded = parseSupersededConflictError(err, job);
      if (superseded) {
        void loadGroups();
        void loadQuickImportJobs();
        updateQuickImportModal((prev) =>
          prev && prev.modalSessionId === startModalSession && prev.job?.id === job.id
            ? {
                ...prev,
                confirming: false,
                supersededConflict: superseded,
                error: null,
              }
            : prev,
        );
        return;
      }
      const errCode =
        err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? err.code
          : '';
      if (errCode === 'GROUP_MEMBER_LIST_MISMATCH' || errCode === 'PREVIEW_EXPIRED') {
        void fetchQuickImportJobApi(job.id)
          .then((latest) => {
            syncServerClockAnchor(latest?.serverNowMs);
            if (
              !latest?.job ||
              startScopeGen !== scopeGenRef.current ||
              startModalSession !== modalSessionIdRef.current
            ) {
              return;
            }
            updateQuickImportModal((prev) =>
              prev && prev.modalSessionId === startModalSession && prev.job?.id === job.id
                ? { ...prev, job: latest.job }
                : prev,
            );
          })
          .catch(() => {});
      }
      updateQuickImportModal((prev) =>
        prev && prev.modalSessionId === startModalSession && prev.job?.id === job.id
          ? {
              ...prev,
              confirming: false,
              error: err instanceof Error ? err.message : String(err),
            }
          : prev,
      );
    }
  }, [onNotify, onRefreshAfterWrite, loadGroups, loadQuickImportJobs, updateQuickImportModal]);

  const activeRunningGroupJob = useMemo(
    () => quickImportJobs.find((j) => j.status === 'running' || j.status === 'previewing') ?? null,
    [quickImportJobs],
  );

  const latestCompletedGroupJob = useMemo(
    () =>
      quickImportJobs.find(
        (j) =>
          (j.status === 'completed' || j.status === 'partial') &&
          j.confirmedAtMs !== null &&
          !j.summaryDismissed,
      ) ?? null,
    [quickImportJobs],
  );

  const activeGroupResultJob = useMemo(
    () =>
      activeGroupResultJobId
        ? (quickImportJobs.find((j) => j.id === activeGroupResultJobId) ?? null)
        : null,
    [quickImportJobs, activeGroupResultJobId],
  );

  return {
    groups,
    checkByPageId,
    activeGroupId,
    setActiveGroupId,
    activeGroup,
    groupSubTab,
    setGroupSubTab,
    selectedPageIds,
    setSelectedPageIds,
    toggleSelectPage,
    toggleSelectVisiblePages,
    selectFollowedPages,
    clearSelectedPages,
    quickImportJobs,
    activeRunningGroupJob,
    latestCompletedGroupJob,
    groupEditorModal,
    setGroupEditorModal,
    openCreateGroupModal,
    openEditGroupModal,
    handleSaveGroup,
    handleRebindMember,
    handleDeleteGroup,
    quickImportModal,
    serverClockAnchor,
    setQuickImportModal: updateQuickImportModal,
    openQuickImportModal,
    openContinueHistoryForJob,
    closeQuickImportModal,
    handleChangeQuickImportScope,
    handleChangeQuickImportHistoryOptions,
    handleChangeQuickImportAutoCreate,
    handleChangeQuickImportAiOnly,
    handleGeneratePlan,
    handleRepreviewRemainingAfterConflict,
    handleExplicitRecheckAfterConflict,
    handleStopPreview,
    handleConfirmImport,
    activeGroupResultJobId,
    setActiveGroupResultJobId,
    activeGroupResultJob,
    groupResultReturnAnchor,
    setGroupResultReturnAnchor,
    loadGroups,
    loadQuickImportJobs,
  };
}
