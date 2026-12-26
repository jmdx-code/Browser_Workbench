import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  clampQuickImportScopePrefs,
  computeSubsheetCollisionKey,
  isFatalQuickImportGroupError,
  type QuickImportConfirmedResultRecord,
  type QuickImportJobMemberRecord,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportMemberConflictItem,
  type QuickImportMemberMetrics,
  type QuickImportMemberStatus,
  type QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import { resolveAutoCreateSubSheetTitle } from './library-auto-create-subsheet.js';
import {
  upsertPageCheckHistoryMonotonic,
  type PagePendingTodoInfo,
  type PostLibraryGroupsStore,
} from './library-groups-store.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import type { WriteBatchRecord } from './library-write-schema.js';

export interface ResolvedMemberCandidate {
  readonly pageId: string;
  readonly page: LibraryPageRecord | null;
  readonly pageName: string;
  readonly platform: LibraryPageRecord['platform'];
  readonly sortOrder: number;
  readonly subsheetPlanKind: QuickImportSubsheetPlanKind;
  readonly plannedSubSheetTitle?: string | null;
  readonly autoCreatePlanned?: boolean;
  readonly blockCode: string | null;
  readonly blockReason: string | null;
}

export interface GroupMemberSettlementStorePort {
  getDb(): PluginSqliteDatabase;
  findMirrorPostRowId(
    accountScope: string,
    directoryId: string,
    pageId: string,
    subBindingSignature: string,
    postId: string,
  ): string | null;
  recordConfirmedResults(items: readonly QuickImportConfirmedResultRecord[]): number;
  updateMember(
    memberId: string,
    patch: {
      readonly executionBatchId?: string | null;
      readonly status?: QuickImportMemberStatus;
      readonly confirmedAppendCount?: number;
      readonly conflictCount?: number;
      readonly subsheetStatus?: string | null;
      readonly masterStatus?: string | null;
      readonly waitingReason?: string | null;
      readonly lastError?: string | null;
      readonly metrics?: QuickImportMemberMetrics;
      readonly nowMs?: number;
    },
  ): QuickImportJobMemberRecord | null;
}

export function summarizeQuickImportMemberPreviewOutcome(params: {
  readonly newAppendCount: number;
  readonly conflictCount: number;
  readonly conflicts: readonly QuickImportMemberConflictItem[];
  readonly historyBackfillMode?: boolean;
}): {
  readonly zeroNewWithConflict: boolean;
  readonly plannedMasterAction: string;
  readonly blockedError: string | null;
  readonly previewConflicts: readonly QuickImportMemberConflictItem[];
} {
  const { newAppendCount, conflictCount, conflicts, historyBackfillMode = false } = params;
  const attributionConflicts = conflicts.filter((c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT');
  const hasAttributionConflict = attributionConflicts.length > 0;
  const zeroNewWithConflict = newAppendCount === 0 && conflictCount > 0;
  const plannedMasterAction =
    newAppendCount > 0 && conflictCount > 0
      ? hasAttributionConflict
        ? `仅导入通过核对的 ${newAppendCount} 条并更新母表（冲突行保持不动，归属待核对项不写入也不补齐）`
        : '仅追加合法新增行并在落表后更新母表（冲突行保持不动）'
      : newAppendCount > 0
        ? historyBackfillMode
          ? '确认落表后仅更新母表库存计数（不改最后导出日期）'
          : '确认落表后更新母表计数与最后导出日期'
        : zeroNewWithConflict
          ? hasAttributionConflict
            ? '零新增且存在归属待核对冲突，已阻断远端写表（母子表均 0 写，不计为正常查空）'
            : '零新增且存在冲突，已阻断远端写表（母子表均 0 写，保留冲突待办）'
          : '零新增，无需改写母表';
  const blockedError = zeroNewWithConflict
    ? hasAttributionConflict
      ? `PAGE_ATTRIBUTION_CONFLICT_BLOCKED: 全部候选贴文均存在专页归属待核对冲突（${attributionConflicts.length} 条），禁止确认导入，未写入表格，不计为正常查空`
      : 'ZERO_APPEND_CONFLICT_BLOCKED: 该页零新增且存在冲突，已阻断远端写表（母子表均 0 写）'
    : null;
  const previewConflicts: QuickImportMemberConflictItem[] = conflicts.map((c) => ({
    kind: c.kind,
    postId: c.postId,
    postUrl: c.postUrl,
    sheetRowNumber: c.sheetRowNumber,
    message: c.message,
  }));
  return { zeroNewWithConflict, plannedMasterAction, blockedError, previewConflicts };
}

export function isExecutionChildBatchForMember(
  batch: WriteBatchRecord,
  member: QuickImportJobMemberRecord,
): boolean {
  if (batch.status === 'previewed') return false;
  if (member.previewBatchId && batch.id === member.previewBatchId) return false;
  return batch.pageId === member.pageId;
}

export function findOrphanExecutionChildBatch(
  childBatches: readonly WriteBatchRecord[],
  member: QuickImportJobMemberRecord,
): WriteBatchRecord | null {
  for (const cb of childBatches) {
    if (isExecutionChildBatchForMember(cb, member)) {
      return cb;
    }
  }
  return null;
}

/**
 * Unified idempotent settlement helper shared across live execution settle, explicit read-only
 * reconcile, and startup crash recovery (Groups C & D):
 * - Backfills source-scoped `library_quick_import_results` idempotently (0 duplicates).
 * - Preserves exact per-phase `confirmReadRequests` / `confirmWriteRequests` without subtracting
 *   preview reads from an independent execution batch.
 * - Upserts `library_page_check_history` monotonically using `member.candidateFetchedAtMs` so
 *   confirm/recovery timestamps NEVER shift the local calendar day or overwrite newer checks.
 */
export function settleChildBatchIntoGroupMemberHelper(params: {
  readonly groupImportStore: GroupMemberSettlementStorePort;
  readonly mapBatchStatus: (batch: WriteBatchRecord) => QuickImportMemberStatus;
  readonly accountScope: string;
  readonly job: QuickImportJobRecord;
  readonly member: QuickImportJobMemberRecord;
  readonly batch: WriteBatchRecord;
  readonly nowMs: number;
  readonly timeZone?: string;
  readonly waitingReasonOverride?: string | null;
}): {
  readonly mappedStatus: QuickImportMemberStatus;
  readonly canContinueGroup: boolean;
  readonly stopReason: string | null;
} {
  const { groupImportStore, mapBatchStatus, accountScope, job, member, batch, nowMs, timeZone } =
    params;
  const mappedStatus = mapBatchStatus(batch);

  const confirmedIds = batch.newlyAddedPostIds;
  if (confirmedIds.length > 0) {
    const records: QuickImportConfirmedResultRecord[] = confirmedIds.map((postId, idx) => {
      const mirrorRow = groupImportStore.findMirrorPostRowId(
        accountScope,
        job.directoryId,
        member.pageId,
        member.subBindingSignature,
        postId,
      );
      return {
        jobId: job.id,
        memberId: member.id,
        accountScope,
        directoryId: job.directoryId,
        pageId: member.pageId,
        subBindingSignature: member.subBindingSignature,
        postId,
        sourceRecordId: mirrorRow,
        executionBatchId: batch.id,
        sortOrder: member.sortOrder * 100_000 + idx,
        confirmedAtMs: batch.finishedAtMs ?? batch.updatedAtMs ?? nowMs,
      };
    });
    groupImportStore.recordConfirmedResults(records);
  }

  // `batch.telemetry.sheetsReadCount` already measures execution-phase reads only (preview reads
  // live in `previewSheetsReadCount`). Subtract only reads separately booked to `reconcileReadRequests`.
  const prevMetrics = member.metrics;
  const executionReadsOnly = Math.max(
    0,
    batch.telemetry.sheetsReadCount - prevMetrics.reconcileReadRequests,
  );
  const confirmReadRequests = Math.max(prevMetrics.confirmReadRequests, executionReadsOnly);
  const confirmWriteRequests = Math.max(
    prevMetrics.confirmWriteRequests,
    batch.telemetry.sheetsWriteCount,
  );
  const nextMetrics: QuickImportMemberMetrics = {
    ...prevMetrics,
    confirmReadRequests,
    confirmWriteRequests,
    quotaWaitCount: Math.max(prevMetrics.quotaWaitCount, batch.telemetry.quotaWaitCount ?? 0),
    quotaWaitMs: Math.max(prevMetrics.quotaWaitMs, batch.telemetry.quotaWaitMs ?? 0),
    enrichCalls: 0,
  };

  const waitingReason =
    params.waitingReasonOverride !== undefined
      ? params.waitingReasonOverride
      : mappedStatus === 'pending_review'
        ? (batch.telemetry.waitingReason ?? '存在未确认的远程写入，请先只读核对')
        : mappedStatus === 'master_pending'
          ? '子表已确认落表，仅母表结算失败待重试'
          : null;

  groupImportStore.updateMember(member.id, {
    executionBatchId: batch.id,
    status: mappedStatus,
    confirmedAppendCount: Math.max(member.confirmedAppendCount, confirmedIds.length),
    conflictCount: Math.max(member.conflictCount, batch.telemetry.conflictCount),
    subsheetStatus: batch.subsheetStatus,
    masterStatus: batch.masterStatus,
    waitingReason,
    lastError: batch.lastError,
    metrics: nextMetrics,
    nowMs,
  });

  const isHistoryBackfillJob = Boolean(job.historyBackfillMode || (job.dateFrom && job.dateTo));
  if (mappedStatus === 'completed' && !isHistoryBackfillJob) {
    const checkTimestampMs = member.candidateFetchedAtMs ?? job.createdAtMs;
    upsertPageCheckHistoryMonotonic(groupImportStore.getDb(), {
      accountScope,
      directoryId: job.directoryId,
      pageId: member.pageId,
      subBindingSignature: member.subBindingSignature,
      bindingGeneration: member.bindingGeneration,
      checkedAtMs: checkTimestampMs,
      ...(member.candidateFetchedLocalYmd
        ? { checkedLocalYmd: member.candidateFetchedLocalYmd }
        : {}),
      ...(timeZone ? { timeZone } : {}),
      coverageStatus: member.truncated ? 'truncated' : 'complete',
      checkedRecentDays: job.recentDays,
      checkedMaxCount: job.maxCount,
      addedCount: confirmedIds.length,
      candidateCount: member.candidateCount,
      truncated: member.truncated,
      lastGroupJobId: job.id,
      lastBatchId: batch.id,
    });
  }

  if (mappedStatus === 'completed') {
    return { mappedStatus, canContinueGroup: true, stopReason: null };
  }
  if (mappedStatus === 'stopped') {
    return { mappedStatus, canContinueGroup: false, stopReason: '任务已手动停止' };
  }
  if (mappedStatus === 'paused') {
    return { mappedStatus, canContinueGroup: false, stopReason: '任务已暂停' };
  }
  if (mappedStatus === 'pending_review' || mappedStatus === 'master_pending') {
    return {
      mappedStatus,
      canContinueGroup: false,
      stopReason:
        mappedStatus === 'master_pending'
          ? `「${member.pageName}」仅母表结算未完成，已停止派发后续专页`
          : `「${member.pageName}」存在待核对写入，已停止派发后续专页`,
    };
  }
  const errMsg = batch.lastError ?? '';
  if (isFatalQuickImportGroupError(errMsg)) {
    return { mappedStatus, canContinueGroup: false, stopReason: errMsg };
  }
  return { mappedStatus, canContinueGroup: true, stopReason: null };
}

export interface PreviewMemberCoverageInput {
  readonly pageId: string;
  readonly pageName: string;
  readonly status: QuickImportMemberStatus;
  readonly executionBatchId: string | null;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly candidateFetchedAtMs: number | null;
}

export interface PageBindingSnapshot {
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
}

export interface PageCheckHistorySnapshot {
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly lastCheckedAtMs: number;
  readonly coverageStatus: string;
  readonly checkedRecentDays: number;
  readonly checkedMaxCount: number;
  readonly truncated: boolean;
}

/**
 * Single source of truth for deciding whether an unconfirmed, never-dispatched preview member
 * has been superseded by a strictly newer, complete, non-truncated check history covering at
 * least the preview's effective scope (`recentDays` & `maxCount`) on the exact same binding.
 * Used identically by `getPendingTodosByPage` (pending count & `group_unchecked` selection)
 * and `confirmGroupImport` (atomic confirm-time protection).
 */
export function isUnconfirmedPreviewMemberSuperseded(params: {
  readonly jobCreatedAtMs: number;
  readonly jobRecentDays: number;
  readonly jobMaxCount: number;
  readonly member: PreviewMemberCoverageInput;
  readonly page: PageBindingSnapshot | null;
  readonly history: PageCheckHistorySnapshot | null;
}): boolean {
  const { member, page, history } = params;
  if (member.executionBatchId) return false;
  if (!page || !history) return false;
  if (
    member.subBindingSignature &&
    (member.subBindingSignature !== page.subBindingSignature ||
      member.bindingGeneration !== page.bindingGeneration)
  ) {
    return false;
  }
  if (
    history.subBindingSignature !== page.subBindingSignature ||
    history.bindingGeneration !== page.bindingGeneration
  ) {
    return false;
  }
  if (history.coverageStatus !== 'complete' || history.truncated) {
    return false;
  }
  const previewCandidateMs = member.candidateFetchedAtMs ?? params.jobCreatedAtMs;
  return (
    history.lastCheckedAtMs > previewCandidateMs &&
    history.checkedRecentDays >= params.jobRecentDays &&
    history.checkedMaxCount >= params.jobMaxCount
  );
}

export interface QuickImportPlanSupersededDetails {
  readonly code: 'GROUP_PLAN_SUPERSEDED';
  readonly supersededPageIds: readonly string[];
  readonly supersededPageNames: readonly string[];
  readonly remainingPageIds: readonly string[];
  readonly remainingPageNames: readonly string[];
  readonly allCovered: boolean;
}

export class QuickImportPlanSupersededError extends Error {
  readonly details: QuickImportPlanSupersededDetails;

  constructor(message: string, details: QuickImportPlanSupersededDetails) {
    super(message);
    this.name = 'QuickImportPlanSupersededError';
    this.details = details;
  }
}

/**
 * Synchronously re-verifies all executable members of an unconfirmed preview job against the
 * current local SQLite pages & check history (0 remote Sheets reads, 0 candidate fetches).
 * If ANY executable member has been covered by a strictly newer complete same-or-wider check,
 * throws `QuickImportPlanSupersededError` (HTTP 409) so the whole frozen plan is rejected
 * cleanly without claiming, dispatching, mutating, or silently shrinking the frozen list.
 */
export function assertUnconfirmedPreviewMembersNotSupersededHelper(params: {
  readonly libraryStore: PostLibraryStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly accountScope: string;
  readonly job: QuickImportJobRecord;
  readonly readyMembers: readonly QuickImportJobMemberRecord[];
}): void {
  const { libraryStore, groupsStore, accountScope, job, readyMembers } = params;
  if (job.confirmedAtMs !== null || job.status !== 'previewed') return;
  if (job.historyBackfillMode || (job.dateFrom && job.dateTo)) return;
  const pages = libraryStore.listPages({ accountScope, directoryId: job.directoryId });
  const pagesById = new Map(pages.map((p) => [p.id, p]));
  const checkHistoryByPageId = groupsStore.listPageCheckHistory(accountScope, job.directoryId);

  const superseded: QuickImportJobMemberRecord[] = [];
  const remaining: QuickImportJobMemberRecord[] = [];
  for (const m of readyMembers) {
    const isCovered = isUnconfirmedPreviewMemberSuperseded({
      jobCreatedAtMs: job.createdAtMs,
      jobRecentDays: job.recentDays,
      jobMaxCount: job.maxCount,
      member: m,
      page: pagesById.get(m.pageId) ?? null,
      history: checkHistoryByPageId.get(m.pageId) ?? null,
    });
    if (isCovered) superseded.push(m);
    else remaining.push(m);
  }
  if (superseded.length === 0) return;

  const supersededNames = superseded.map((m) => m.pageName || m.pageId);
  const remainingNames = remaining.map((m) => m.pageName || m.pageId);
  const allCovered = remaining.length === 0;
  const namesJoined = supersededNames.join('、');
  const message = allCovered
    ? `GROUP_PLAN_SUPERSEDED: ${namesJoined} 已在另一窗口查完，今天已全部查完。本次尚未写入，如需复查可主动重新检查。`
    : `GROUP_PLAN_SUPERSEDED: ${namesJoined} 已在另一窗口查完。本次尚未写入，请重新预览剩余 ${remaining.length} 页后再确认。`;
  throw new QuickImportPlanSupersededError(message, {
    code: 'GROUP_PLAN_SUPERSEDED',
    supersededPageIds: superseded.map((m) => m.pageId),
    supersededPageNames: supersededNames,
    remainingPageIds: remaining.map((m) => m.pageId),
    remainingPageNames: remainingNames,
    allCovered,
  });
}

/**
 * Resolves preview targets, evaluates effective scope (`overrideRecentDays` / `overrideMaxCount`)
 * for `group_unchecked` (Case 02), deduplicates page IDs, checks structural/sandbox validity, and
 * detects same-spreadsheet+same-gid collisions while keeping different files with gid=0 distinct.
 */
export function buildPendingTodosByPageHelper(params: {
  readonly libraryStore: PostLibraryStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly nowMs: number;
}): Map<string, PagePendingTodoInfo> {
  const { libraryStore, groupsStore, groupImportStore, accountScope, directoryId, nowMs } = params;
  const pages = libraryStore.listPages({ accountScope, directoryId });
  const pagesById = new Map(pages.map((p) => [p.id, p]));
  const checkHistoryByPageId = groupsStore.listPageCheckHistory(accountScope, directoryId);
  return groupImportStore.getPendingTodosByPage(accountScope, directoryId, {
    nowMs,
    pagesById,
    checkHistoryByPageId,
  });
}

export function resolveMembersForPreviewHelper(params: {
  readonly libraryStore: PostLibraryStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly mode: QuickImportJobMode;
  readonly groupId?: string;
  readonly pageIds?: readonly string[];
  readonly recentDays?: number;
  readonly maxCount?: number;
  readonly historyBackfillMode?: boolean;
  readonly autoCreateUnlinked?: boolean;
  readonly existingFolderTitles?: readonly string[];
  readonly pendingTodoByPageId: ReadonlyMap<
    string,
    {
      readonly pageId: string;
      readonly reason: string;
      readonly jobId: string | null;
      readonly batchId: string | null;
    }
  >;
  readonly nowMs: number;
  readonly timeZone?: string;
}): {
  readonly groupId: string | null;
  readonly groupNameSnapshot: string | null;
  readonly effectiveRecentDays: number;
  readonly effectiveMaxCount: number;
  readonly members: readonly ResolvedMemberCandidate[];
} {
  const {
    libraryStore,
    groupsStore,
    sandbox,
    accountScope,
    directory,
    masterSheetGid,
    mode,
    nowMs,
    timeZone,
  } = params;
  const allPages = libraryStore.listPages({ accountScope, directoryId: directory.id });
  const pagesById = new Map(allPages.map((p) => [p.id, p]));

  let groupId: string | null = null;
  let groupNameSnapshot: string | null = null;
  let effectiveRecentDays = clampQuickImportScopePrefs({
    ...(params.recentDays !== undefined ? { recentDays: params.recentDays } : {}),
    ...(params.maxCount !== undefined ? { maxCount: params.maxCount } : {}),
  }).recentDays;
  let effectiveMaxCount = clampQuickImportScopePrefs({
    ...(params.recentDays !== undefined ? { recentDays: params.recentDays } : {}),
    ...(params.maxCount !== undefined ? { maxCount: params.maxCount } : {}),
  }).maxCount;

  const rawEntries: Array<{
    readonly pageId: string;
    readonly fallbackName?: string;
    readonly fallbackPlatform?: LibraryPageRecord['platform'];
    readonly groupBlockReason?: string | null;
  }> = [];

  const autoCreatePolicy =
    params.autoCreateUnlinked !== false
      ? sandbox.isAutoCreateSubSheetAllowed({
          accountScope,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid,
        })
      : { allowed: false, folderId: null, templateId: null, reason: null };

  if (mode === 'group_unchecked' || mode === 'group_all') {
    if (!params.groupId?.trim()) {
      throw Error('GROUP_ID_REQUIRED: 常导组查新必须指定有效 groupId');
    }
    // Load base group first so we know its saved preferences before evaluating the effective scope!
    const baseGrp = groupsStore.getGroup({
      libraryStore,
      accountScope,
      directoryId: directory.id,
      groupId: params.groupId.trim(),
      nowMs,
      ...(timeZone ? { timeZone } : {}),
      pendingTodoByPageId: params.pendingTodoByPageId,
    });
    if (!baseGrp) {
      throw Error('GROUP_NOT_FOUND: 未找到指定常导组或不属于当前目录');
    }
    const clamped = clampQuickImportScopePrefs({
      recentDays: params.recentDays ?? baseGrp.recentDays,
      maxCount: params.maxCount ?? baseGrp.maxCount,
    });
    effectiveRecentDays = clamped.recentDays;
    effectiveMaxCount = clamped.maxCount;

    const grp =
      effectiveRecentDays !== baseGrp.recentDays || effectiveMaxCount !== baseGrp.maxCount
        ? (groupsStore.getGroup({
            libraryStore,
            accountScope,
            directoryId: directory.id,
            groupId: baseGrp.id,
            nowMs,
            ...(timeZone ? { timeZone } : {}),
            pendingTodoByPageId: params.pendingTodoByPageId,
            overrideRecentDays: effectiveRecentDays,
            overrideMaxCount: effectiveMaxCount,
          }) ?? baseGrp)
        : baseGrp;

    groupId = grp.id;
    groupNameSnapshot = grp.name;

    for (const m of grp.members) {
      if (
        mode === 'group_unchecked' &&
        !params.historyBackfillMode &&
        m.status === 'valid' &&
        m.checkEval?.checkedTodayForScope
      ) {
        continue;
      }
      const memberPage = pagesById.get(m.pageId);
      const allowUnlinkedAutoCreate =
        autoCreatePolicy.allowed &&
        m.status === 'unlinked' &&
        Boolean(memberPage) &&
        !(memberPage?.subSheetSpreadsheetId ?? '').trim();
      const memberBlock =
        m.status !== 'valid' && !allowUnlinkedAutoCreate
          ? (m.statusReason ?? `成员状态异常（${m.status}），需核对后再查新`)
          : null;
      rawEntries.push({
        pageId: m.pageId,
        fallbackName: m.currentPageName ?? m.snapshotPageName,
        fallbackPlatform: m.currentPlatform ?? m.snapshotPlatform,
        groupBlockReason: memberBlock,
      });
    }
  } else {
    const requestedIds = params.pageIds ?? [];
    if (requestedIds.length === 0) {
      throw Error('EMPTY_SELECTION: 请先选择至少一个专页');
    }
    if (mode === 'single_page' && requestedIds.length > 1) {
      throw Error('SINGLE_PAGE_ONLY: 单页导入仅接受一个专页 ID');
    }
    for (const rawId of requestedIds) {
      const pid = rawId.trim();
      if (!pid) continue;
      rawEntries.push({ pageId: pid });
    }
  }

  const seenIds = new Set<string>();
  const deduped: typeof rawEntries = [];
  for (const entry of rawEntries) {
    if (seenIds.has(entry.pageId)) continue;
    seenIds.add(entry.pageId);
    deduped.push(entry);
  }

  const preliminary: ResolvedMemberCandidate[] = [];
  const collisionBuckets = new Map<string, number[]>();
  const reservedAutoCreateTitles = new Set<string>();

  for (let i = 0; i < deduped.length; i += 1) {
    const entry = deduped[i];
    if (!entry) continue;
    const page = pagesById.get(entry.pageId) ?? null;
    const pageName =
      page?.pageName || page?.pageNameZh || entry.fallbackName || `未定位专页 (${entry.pageId})`;
    const platform = page?.platform ?? entry.fallbackPlatform ?? 'facebook';

    if (entry.groupBlockReason) {
      preliminary.push({
        pageId: entry.pageId,
        page,
        pageName,
        platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'MEMBER_NEEDS_REVIEW',
        blockReason: entry.groupBlockReason,
      });
      continue;
    }
    if (!page) {
      preliminary.push({
        pageId: entry.pageId,
        page: null,
        pageName,
        platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'PAGE_OUT_OF_DIRECTORY',
        blockReason: '该专页不在当前目录或已被移除',
      });
      continue;
    }
    if (!page.pageUrl.trim()) {
      preliminary.push({
        pageId: page.id,
        page,
        pageName,
        platform: page.platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'PAGE_SOURCE_INVALID',
        blockReason: '该专页缺少有效来源链接，无法采集',
      });
      continue;
    }
    if (!page.subSheetSpreadsheetId.trim() || page.subSheetGid === null) {
      const trulyUnlinked = !page.subSheetSpreadsheetId.trim();
      if (trulyUnlinked && autoCreatePolicy.allowed) {
        const titlePlan = resolveAutoCreateSubSheetTitle({
          page,
          allDirectoryPages: allPages,
          reservedTitlesInBatch: reservedAutoCreateTitles,
          ...(params.existingFolderTitles
            ? { existingFolderTitles: params.existingFolderTitles }
            : {}),
        });
        reservedAutoCreateTitles.add(titlePlan.title);
        preliminary.push({
          pageId: page.id,
          page,
          pageName,
          platform: page.platform,
          sortOrder: i,
          subsheetPlanKind: titlePlan.planKind,
          plannedSubSheetTitle: titlePlan.title,
          autoCreatePlanned: true,
          blockCode: null,
          blockReason: null,
        });
        continue;
      }
      preliminary.push({
        pageId: page.id,
        page,
        pageName,
        platform: page.platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'PAGE_UNLINKED',
        blockReason: '该专页未关联有效子表或缺少数字 gid',
      });
      continue;
    }
    if (
      page.subSheetSpreadsheetId === directory.spreadsheetId &&
      page.subSheetGid === masterSheetGid
    ) {
      preliminary.push({
        pageId: page.id,
        page,
        pageName,
        platform: page.platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'SUBSHEET_POINTS_TO_MASTER',
        blockReason: '该专页子表地址指向母表自身，已阻断防止破坏母表',
      });
      continue;
    }

    try {
      sandbox.assertWriteTargetAllowed({
        accountScope,
        directoryId: directory.id,
        masterSpreadsheetId: directory.spreadsheetId,
        masterSheetGid,
        targetKind: 'subsheet',
        targetSpreadsheetId: page.subSheetSpreadsheetId,
        targetSheetGid: page.subSheetGid,
        page,
      });
    } catch (err) {
      preliminary.push({
        pageId: page.id,
        page,
        pageName,
        platform: page.platform,
        sortOrder: i,
        subsheetPlanKind: 'blocked',
        blockCode: 'SANDBOX_TARGET_DENIED',
        blockReason: err instanceof Error ? err.message : '子表不在沙盒白名单内',
      });
      continue;
    }

    const colKey = computeSubsheetCollisionKey(page.subSheetSpreadsheetId, page.subSheetGid);
    if (colKey) {
      const bucket = collisionBuckets.get(colKey) ?? [];
      bucket.push(preliminary.length);
      collisionBuckets.set(colKey, bucket);
    }

    preliminary.push({
      pageId: page.id,
      page,
      pageName,
      platform: page.platform,
      sortOrder: i,
      subsheetPlanKind: 'reuse_existing',
      blockCode: null,
      blockReason: null,
    });
  }

  for (const [key, indices] of collisionBuckets.entries()) {
    if (indices.length <= 1) continue;
    const names = indices
      .map((idx) => preliminary[idx]?.pageName ?? '')
      .filter(Boolean)
      .join('、');
    for (const idx of indices) {
      const cur = preliminary[idx];
      if (!cur) continue;
      preliminary[idx] = {
        ...cur,
        subsheetPlanKind: 'blocked',
        blockCode: 'SUBSHEET_COLLISION',
        blockReason: `多个专页共用同一子表页签（${key}：${names}），已阻断冲突目标防止串写`,
      };
    }
  }

  return {
    groupId,
    groupNameSnapshot,
    effectiveRecentDays,
    effectiveMaxCount,
    members: preliminary,
  };
}

export function stopGroupJobHelper(params: {
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly writeStore: {
    listChildBatchesByGroupJob: (
      accountScope: string,
      jobId: string,
    ) => readonly WriteBatchRecord[];
    markStopRequested: (accountScope: string, batchId: string, nowMs: number) => void;
    updateBatch: (
      accountScope: string,
      batchId: string,
      patch: {
        readonly status?: WriteBatchRecord['status'];
        readonly lastError?: string | null;
        readonly finishedAtMs?: number | null;
        readonly nowMs?: number;
      },
    ) => unknown;
  };
  readonly accountScope: string;
  readonly job: QuickImportJobRecord;
  readonly onlyIfUnconfirmed?: boolean;
  readonly nowMs: number;
  readonly previewAc: AbortController | undefined;
  readonly activeChildId: string | undefined;
  readonly hasActiveRunToken: boolean;
  readonly stopChildBatch: (batchId: string) => void;
  readonly markRemainingQueuedMembersStopped: () => void;
}): boolean {
  const {
    groupImportStore,
    writeStore,
    accountScope,
    job,
    onlyIfUnconfirmed,
    nowMs,
    previewAc,
    activeChildId,
    hasActiveRunToken,
    stopChildBatch,
    markRemainingQueuedMembersStopped,
  } = params;
  if (onlyIfUnconfirmed) {
    if (job.confirmedAtMs !== null || (job.status !== 'previewed' && job.status !== 'previewing')) {
      if (job.status === 'stopped' && job.confirmedAtMs === null) {
        return false;
      }
      throw Error(
        'PREVIEW_ALREADY_CONFIRMED: 该计划已在其他窗口确认或开始执行，未中断执行中的任务',
      );
    }
  }
  groupImportStore.markJobStopRequested(accountScope, job.id, nowMs);
  if (previewAc) previewAc.abort();
  if (activeChildId) {
    try {
      stopChildBatch(activeChildId);
    } catch {
      // Child may have already settled
    }
  }
  for (const child of writeStore.listChildBatchesByGroupJob(accountScope, job.id)) {
    if (child.id === activeChildId) continue;
    if (child.stopRequestedAtMs === null) {
      writeStore.markStopRequested(accountScope, child.id, nowMs);
    }
    if (
      child.status === 'partial' &&
      child.subsheetStatus === 'confirmed' &&
      child.masterStatus === 'pending'
    ) {
      writeStore.updateBatch(accountScope, child.id, {
        status: 'stopped',
        lastError: `已停止，已导入 ${child.newlyAddedPostIds.length} 条，母表统计未更新`,
        finishedAtMs: nowMs,
        nowMs,
      });
    }
  }
  if (!hasActiveRunToken && !previewAc) {
    markRemainingQueuedMembersStopped();
    const hasUnconfirmedReview = job.members.some((m) => m.status === 'pending_review');
    const hasMasterUnupdatedConfirmed =
      !hasUnconfirmedReview &&
      job.summary.confirmedAppendTotal > 0 &&
      job.members.some(
        (m) =>
          m.confirmedAppendCount > 0 && (m.status === 'master_pending' || m.status === 'stopped'),
      );
    groupImportStore.updateJob(accountScope, job.id, {
      status: hasUnconfirmedReview ? 'pending_review' : 'stopped',
      activeMemberId: null,
      pauseRequested: false,
      waitingReason: hasUnconfirmedReview ? '已停止后续派发，仍有在途写入待核对' : null,
      lastError: hasMasterUnupdatedConfirmed
        ? `已停止，已导入 ${job.summary.confirmedAppendTotal} 条，母表统计未更新`
        : '任务已手动停止（不可恢复）',
      finishedAtMs: nowMs,
      nowMs,
    });
  } else {
    groupImportStore.updateJob(accountScope, job.id, {
      waitingReason: '正在安全停止当前步骤，后续专页将不再派发…',
      nowMs,
    });
  }
  return true;
}
