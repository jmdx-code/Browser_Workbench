import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import {
  formatLocalCalendarYmd,
  createEmptyQuickImportMetrics,
  type QuickImportJobMemberRecord,
  type QuickImportJobRecord,
  type QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import {
  partitionFacebookProfileCandidates,
  reconcileFacebookTargetOwner,
} from '../shared/fb-page-attribution.js';
import {
  syncWatchGroupMembersAfterFirstAutoBind,
  upsertPageCheckHistoryMonotonic,
} from './library-groups-store.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { AccountSheetsQuotaScheduler } from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import { buildFilterScope, createMeteredReadHostForWrite } from './library-write-helpers.js';
import { loadStrictSubSheetFullSnapshot } from './library-write-planner.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  PREVIEW_EXPIRY_MS,
  computeUpdateOptionsFingerprint,
  createInitialWriteTelemetry,
  type SinglePageUpdateOptions,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { sanitizeSheetTabTitle } from './sheet-matcher.js';
import { STANDARD_17_COLUMNS } from './types.js';
import {
  computeStagedAutoCreatePlanDigest,
  evaluateMasterPostCountCell,
  parseStagedAutoCreatePlan,
  projectConfirmedSubSheetPostsToLibrary,
  verifyFrozenAutoCreatePlan,
  verifyMasterCellSafeForAutoBind,
  type StagedAutoCreatePlanPayload,
} from './library-auto-create-verify.js';
import { executeAutoCreateSubSheetForPage } from './library-auto-create-subsheet.js';

/**
 * Preview-phase helper for an unlinked auto-create member in Quick Import:
 * - Zero files created, zero writes.
 * - Freezes accountScope, directory, masterSheetGid, row, columns, baseline count, folder,
 *   template, bindingGeneration, exact candidate IDs, author IDs, and SHA-256 planDigest.
 */
export async function previewAutoCreateMemberForQuickImport(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly sandbox?: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly job: QuickImportJobRecord;
  readonly member: QuickImportJobMemberRecord;
  readonly options: SinglePageUpdateOptions;
  readonly fetchCandidates: (input: {
    readonly page: LibraryPageRecord;
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
  }) => Promise<{
    readonly posts: readonly UnifiedPostRecord[];
    readonly resolvedTargetOwnerId: string | null;
  }>;
  readonly enrichPosts: (input: {
    readonly posts: readonly UnifiedPostRecord[];
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
  }) => Promise<readonly UnifiedPostRecord[]>;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly timeZone?: string;
}): Promise<void> {
  const {
    rawHost,
    libraryStore,
    writeStore,
    groupImportStore,
    sandbox,
    metrics,
    quota,
    accountScope,
    directory,
    masterSheetGid,
    job,
    member,
    options,
    signal,
    now,
    timeZone,
  } = params;
  const page = libraryStore.getPage(accountScope, member.pageId);
  if (!page) {
    groupImportStore.updateMember(member.id, {
      status: 'conflict',
      subsheetPlanKind: 'blocked',
      waitingReason: null,
      lastError: 'PAGE_NOT_FOUND: 专页已从目录移除',
      nowMs: now(),
    });
    return;
  }

  const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    ...(quota ? { quota } : {}),
    priority: 'high',
    signal,
  });
  const precheck = await verifyMasterCellSafeForAutoBind({
    readHost,
    directory,
    masterSheetGid,
    page,
  });
  if (!precheck.ok) {
    groupImportStore.updateMember(member.id, {
      status: 'conflict',
      subsheetPlanKind: 'blocked',
      plannedMasterBindCell: precheck.bindCellA1,
      waitingReason: null,
      lastError: precheck.reason ?? '母表单元格安全核对未通过，已阻断自动建表',
      nowMs: now(),
    });
    return;
  }

  const fetched = await params.fetchCandidates({ page, options, signal });
  const ownerReconciled =
    page.platform === 'facebook'
      ? reconcileFacebookTargetOwner({
          targetPageUrl: page.pageUrl,
          resolvedTargetOwnerId: fetched.resolvedTargetOwnerId,
        })
      : { status: 'resolved' as const, ownerId: fetched.resolvedTargetOwnerId, reason: null };
  const effectiveOwnerId = ownerReconciled.ownerId;
  const partitioned = partitionFacebookProfileCandidates(
    fetched.posts,
    page.pageUrl,
    effectiveOwnerId,
    page.platform === 'facebook'
      ? {
          ownerResolutionConflict: ownerReconciled.status === 'conflict',
          strictVanityOwnerRequired: true,
          conflictMessage: ownerReconciled.reason,
        }
      : undefined,
  );
  const needsEnrich = Boolean(
    options.enrich &&
    (options.enrich.translateText ||
      options.enrich.ocrImages ||
      options.enrich.translateOcr ||
      options.enrich.transcribeAudio ||
      options.enrich.rehostImages),
  );
  const enrichedAccepted =
    partitioned.accepted.length > 0 && needsEnrich
      ? await params.enrichPosts({ posts: partitioned.accepted, options, signal })
      : partitioned.accepted;

  const previewConflicts = partitioned.attributionConflicts.map((c) => ({
    kind: 'PAGE_ATTRIBUTION_CONFLICT',
    postId: c.post.postId,
    postUrl: c.post.postUrl,
    sheetRowNumber: null,
    message: c.evaluation.message ?? '归属待核对：发布者与目标专页不一致',
  }));

  const fetchedAtMs = now();
  const fetchedLocalYmd = formatLocalCalendarYmd(fetchedAtMs, timeZone);
  const basePlanKind: 'create_new' | 'same_name_disambiguated' =
    member.subsheetPlanKind === 'same_name_disambiguated'
      ? 'same_name_disambiguated'
      : 'create_new';
  const plannedTitle =
    member.plannedSubSheetTitle ||
    sanitizeSheetTabTitle(page.pageName || `row_${page.sheetRowNumber}`);
  const zeroNewWithConflict = enrichedAccepted.length === 0 && previewConflicts.length > 0;
  const finalPlanKind: QuickImportSubsheetPlanKind = zeroNewWithConflict
    ? 'blocked'
    : enrichedAccepted.length === 0
      ? 'zero_new_no_create'
      : basePlanKind;

  const autoAuth = sandbox?.isAutoCreateSubSheetAllowed({
    accountScope,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
  });
  const folderId = autoAuth?.folderId ?? null;
  const templateId = autoAuth?.templateId ?? null;
  const planDigest = computeStagedAutoCreatePlanDigest({
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    masterRowNumber: page.sheetRowNumber,
    masterSubColIndex: precheck.subColIndex,
    masterPostCountColIndex: precheck.postCountColIndex,
    bindingGeneration: page.bindingGeneration,
    folderId,
    templateId,
    plannedTitle,
    planKind: basePlanKind,
    candidatePosts: enrichedAccepted,
    resolvedTargetOwnerId: effectiveOwnerId,
  });

  const stagedPayload: StagedAutoCreatePlanPayload = {
    kind: 'auto_create_plan',
    planVersion: 1,
    plannedTitle,
    planKind: basePlanKind,
    bindCellA1: precheck.bindCellA1 ?? '',
    candidatePosts: enrichedAccepted,
    resolvedTargetOwnerId: effectiveOwnerId,
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    masterRowNumber: page.sheetRowNumber,
    masterSubColIndex: precheck.subColIndex,
    masterPostCountColIndex: precheck.postCountColIndex,
    masterCountBaseline: precheck.liveCountFormatted,
    folderId,
    templateId,
    bindingGeneration: page.bindingGeneration,
    planDigest,
  };

  const optionsFingerprint = computeUpdateOptionsFingerprint(options);
  const previewBatch = writeStore.createBatch({
    accountScope,
    directoryId: directory.id,
    pageId: page.id,
    pageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
    platform: page.platform,
    mode: 'single_page_update',
    status: 'previewed',
    currentStage: 'write_subsheet',
    target: {
      directoryId: directory.id,
      directoryName: directory.name,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      masterSheetName: directory.sheetName,
      masterRowNumber: page.sheetRowNumber,
      pageId: page.id,
      pageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
      platform: page.platform,
      subSpreadsheetId: '',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      headerSignature: 'auto_create_standard_17',
      matchedColumns: STANDARD_17_COLUMNS.map((c) => c.header),
    },
    bindingGuardJson: JSON.stringify({
      accountScope,
      directoryId: directory.id,
      pageId: page.id,
      subSheetSpreadsheetId: '',
      subSheetGid: null,
      subBindingSignature: '',
      bindingGeneration: page.bindingGeneration,
    }),
    filterScope: buildFilterScope(options),
    preview: null,
    telemetry: createInitialWriteTelemetry(true, fetchedAtMs),
    previewOptionsFingerprint: optionsFingerprint,
    previewExpiresAtMs: fetchedAtMs + PREVIEW_EXPIRY_MS,
    stagedPlanJson: JSON.stringify(stagedPayload),
    masterBaselineJson: null,
    businessDateYmd: fetchedLocalYmd,
    parentGroupJobId: job.id,
    nowMs: fetchedAtMs,
  });

  const plannedMasterAction =
    finalPlanKind === 'blocked'
      ? '零新增且存在归属冲突，已阻断不建表、不写母表'
      : finalPlanKind === 'zero_new_no_create'
        ? '零新增，不新建子表，不改写母表'
        : `确认后新建「${plannedTitle}」（贴文库）并回填母表 ${precheck.bindCellA1 ?? ''}`;

  groupImportStore.updateMember(member.id, {
    status: zeroNewWithConflict ? 'conflict' : 'previewed',
    subsheetPlanKind: finalPlanKind,
    plannedSubSheetTitle: plannedTitle,
    plannedMasterBindCell: precheck.bindCellA1,
    previewBatchId: previewBatch.id,
    previewExpiresAtMs: fetchedAtMs + PREVIEW_EXPIRY_MS,
    candidateFetchedAtMs: fetchedAtMs,
    candidateFetchedLocalYmd: fetchedLocalYmd,
    optionsFingerprint,
    candidateCount: fetched.posts.length,
    duplicateCount: 0,
    plannedAppendCount: enrichedAccepted.length,
    skippedCount: 0,
    conflictCount: previewConflicts.length,
    previewConflicts,
    truncated: fetched.posts.length >= options.maxCount,
    plannedMasterAction,
    ...(zeroNewWithConflict
      ? {
          subsheetStatus: 'skipped',
          masterStatus: 'skipped',
          lastError: `PAGE_ATTRIBUTION_CONFLICT_BLOCKED: 全部候选贴文存在专页归属冲突（${previewConflicts.length} 条），不建表不写母表`,
        }
      : { lastError: null }),
    waitingReason: null,
    metrics: {
      ...createEmptyQuickImportMetrics(),
      previewReadRequests: 2,
      candidateFetchCalls: 1,
    },
    nowMs: fetchedAtMs,
  });
}

/**
 * Execution-phase helper for a confirmed unlinked auto-create member in Quick Import.
 * Uses actual `execRes.createdSheetGid` and `execRes.boundBindingGeneration` (NEVER hardcoded
 * `gid=0` or `page.bindingGeneration + 1`) so non-zero gids, non-sequential generations, and
 * "查看本次新增" work seamlessly across process restarts.
 */
export async function runAutoCreateMemberInQuickImport(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly job: QuickImportJobRecord;
  readonly member: QuickImportJobMemberRecord;
  readonly page: LibraryPageRecord;
  readonly signal?: AbortSignal | null;
  readonly isControlAborted?: () => boolean;
  readonly now: () => number;
  readonly timeZone?: string;
}): Promise<{ readonly canContinueGroup: boolean; readonly stopReason: string | null }> {
  const {
    rawHost,
    libraryStore,
    writeStore,
    groupImportStore,
    sandbox,
    metrics,
    quota,
    accountScope,
    directory,
    masterSheetGid,
    job,
    member,
    page,
    signal,
    isControlAborted,
    now,
    timeZone,
  } = params;

  const previewMeta = member.previewBatchId
    ? writeStore.getBatchInternalMeta(accountScope, member.previewBatchId)
    : null;
  const staged = parseStagedAutoCreatePlan(previewMeta?.stagedPlanJson ?? null);
  if (!staged) {
    groupImportStore.updateMember(member.id, {
      status: 'failed',
      waitingReason: null,
      lastError: 'PREVIEW_PLAN_CHANGED: 缺少有效的自动建表预览计划',
      nowMs: now(),
    });
    return { canContinueGroup: true, stopReason: null };
  }

  const autoAuth = sandbox.isAutoCreateSubSheetAllowed({
    accountScope,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
  });
  const frozenCheck = verifyFrozenAutoCreatePlan({
    staged,
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    page,
    expectedFolderId: autoAuth.folderId,
    expectedTemplateId: autoAuth.templateId,
    expectedPlannedAppendCount: member.plannedAppendCount,
  });
  if (!frozenCheck.ok) {
    groupImportStore.updateMember(member.id, {
      status: 'conflict',
      waitingReason: null,
      lastError: frozenCheck.reason ?? 'PREVIEW_PLAN_CHANGED: 冻结计划校验未通过',
      nowMs: now(),
    });
    return { canContinueGroup: true, stopReason: null };
  }

  if (staged.candidatePosts.length === 0) {
    if (member.conflictCount > 0) {
      groupImportStore.updateMember(member.id, {
        status: 'conflict',
        subsheetPlanKind: 'blocked',
        confirmedAppendCount: 0,
        subsheetStatus: 'skipped',
        masterStatus: 'skipped',
        waitingReason: null,
        lastError: 'ZERO_APPEND_CONFLICT_BLOCKED: 零新增且存在冲突，禁止建表或标为完成',
        nowMs: now(),
      });
      return { canContinueGroup: true, stopReason: null };
    }
    groupImportStore.updateMember(member.id, {
      status: 'completed',
      subsheetPlanKind: 'zero_new_no_create',
      confirmedAppendCount: 0,
      subsheetStatus: 'skipped',
      masterStatus: 'skipped',
      waitingReason: null,
      lastError: null,
      nowMs: now(),
    });
    return { canContinueGroup: true, stopReason: null };
  }

  const execRes = await executeAutoCreateSubSheetForPage({
    rawHost,
    libraryStore,
    provisionStore: groupImportStore.getProvisionStore(),
    writeStore,
    writeBatchId: member.previewBatchId,
    sandbox,
    metrics,
    ...(quota ? { quota } : {}),
    accountScope,
    directory,
    masterSheetGid,
    jobId: job.id,
    memberId: member.id,
    page,
    plannedTitle: staged.plannedTitle,
    planKind: staged.planKind,
    newPosts: staged.candidatePosts,
    expectedMasterCountBaseline: staged.masterCountBaseline ?? page.masterPostCountRaw ?? '',
    planDigest: staged.planDigest ?? null,
    ...(signal !== undefined ? { signal } : {}),
    ...(isControlAborted ? { isControlAborted } : {}),
    nowMs: now,
  });

  if (execRes.outcome === 'completed') {
    const doneMs = now();
    const resolvedGid = execRes.createdSheetGid ?? 0;
    const subSig = `${execRes.createdSpreadsheetId ?? ''}:gid=${resolvedGid}`;
    const liveBoundPage = libraryStore.getPage(accountScope, member.pageId);
    const actualBindingGeneration =
      execRes.boundBindingGeneration ?? liveBoundPage?.bindingGeneration ?? page.bindingGeneration;
    if (execRes.createdSpreadsheetId) {
      syncWatchGroupMembersAfterFirstAutoBind(groupImportStore.getDb(), {
        accountScope,
        directoryId: directory.id,
        pageId: member.pageId,
        subSpreadsheetId: execRes.createdSpreadsheetId,
        subSheetGid: resolvedGid,
        subBindingSignature: subSig,
        bindingGeneration: actualBindingGeneration,
      });
    }

    if (execRes.confirmedPostIds.length > 0) {
      groupImportStore.recordConfirmedResults(
        execRes.confirmedPostIds.map((postId, idx) => ({
          jobId: job.id,
          memberId: member.id,
          accountScope,
          directoryId: directory.id,
          pageId: member.pageId,
          subBindingSignature: subSig,
          postId,
          sourceRecordId: null,
          executionBatchId: member.previewBatchId ?? job.id,
          sortOrder: member.sortOrder * 100_000 + idx,
          confirmedAtMs: doneMs,
        })),
      );
    }
    groupImportStore.updateMember(member.id, {
      status: 'completed',
      confirmedAppendCount: execRes.confirmedPostIds.length,
      subsheetStatus: 'confirmed',
      masterStatus: 'confirmed',
      waitingReason: null,
      lastError: null,
      nowMs: doneMs,
    });
    const hasUnsettledAttributionConflicts = member.conflictCount > 0;
    const isHistoryBackfillJob = Boolean(job.historyBackfillMode || (job.dateFrom && job.dateTo));
    if (!isHistoryBackfillJob) {
      upsertPageCheckHistoryMonotonic(groupImportStore.getDb(), {
        accountScope,
        directoryId: directory.id,
        pageId: member.pageId,
        subBindingSignature: subSig,
        bindingGeneration: actualBindingGeneration,
        checkedAtMs: member.candidateFetchedAtMs ?? job.createdAtMs,
        ...(member.candidateFetchedLocalYmd
          ? { checkedLocalYmd: member.candidateFetchedLocalYmd }
          : {}),
        ...(timeZone ? { timeZone } : {}),
        coverageStatus: member.truncated
          ? 'truncated'
          : hasUnsettledAttributionConflicts
            ? 'incomplete'
            : 'complete',
        checkedRecentDays: job.recentDays,
        checkedMaxCount: job.maxCount,
        addedCount: execRes.confirmedPostIds.length,
        candidateCount: member.candidateCount,
        truncated: member.truncated,
        lastGroupJobId: job.id,
        lastBatchId: member.previewBatchId ?? job.id,
      });
    }
    return { canContinueGroup: true, stopReason: null };
  }

  const mappedStatus =
    execRes.outcome === 'stopped'
      ? 'stopped'
      : execRes.outcome === 'pending_review'
        ? 'pending_review'
        : execRes.outcome === 'conflict'
          ? 'conflict'
          : 'failed';
  groupImportStore.updateMember(member.id, {
    status: mappedStatus,
    subsheetStatus:
      execRes.confirmedPostIds.length > 0 && execRes.masterLinkStatus !== 'conflict'
        ? 'confirmed'
        : mappedStatus === 'pending_review'
          ? 'pending_review'
          : 'failed',
    masterStatus:
      execRes.masterLinkStatus === 'confirmed' && execRes.masterCountStatus === 'pending'
        ? 'pending_review'
        : execRes.masterLinkStatus === 'conflict' || execRes.masterCountStatus === 'conflict'
          ? 'failed'
          : 'pending',
    waitingReason: mappedStatus === 'pending_review' ? (execRes.error ?? '建表/回填待核对') : null,
    lastError: execRes.error,
    nowMs: now(),
  });
  return {
    canContinueGroup: mappedStatus === 'conflict' || mappedStatus === 'failed',
    stopReason:
      mappedStatus === 'stopped' || mappedStatus === 'pending_review' ? execRes.error : null,
  };
}

/**
 * Strictly READ-ONLY reconcile for an auto-create member in `pending_review`.
 */
export async function reconcileAutoCreateMemberReadOnly(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly job: QuickImportJobRecord;
  readonly member: QuickImportJobMemberRecord;
  readonly now: () => number;
}): Promise<boolean> {
  const {
    rawHost,
    libraryStore,
    groupImportStore,
    metrics,
    quota,
    accountScope,
    directory,
    masterSheetGid,
    job,
    member,
    now,
  } = params;
  const provStore = groupImportStore.getProvisionStore();
  const provision = provStore.getProvisionForMember(accountScope, job.id, member.id);
  if (!provision || !provision.createdSpreadsheetId) {
    return false;
  }
  if (provision.status === 'create_unknown') {
    return true;
  }

  const page = libraryStore.getPage(accountScope, member.pageId);
  if (!page) return false;

  const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    ...(quota ? { quota } : {}),
    priority: 'high',
    signal: null,
  });
  const subGid = provision.createdSheetGid ?? 0;
  const check = await verifyMasterCellSafeForAutoBind({
    readHost,
    directory,
    masterSheetGid,
    page,
    expectedCreatedSpreadsheetId: provision.createdSpreadsheetId,
    expectedCreatedSheetGid: subGid,
  });

  const nowMs = now();
  if (!check.ok) {
    provStore.updateProvision(provision.id, {
      status: 'conflict',
      masterLinkStatus:
        check.reasonCode === 'MASTER_SUBSHEET_GID_MISMATCH'
          ? 'conflict'
          : provision.masterLinkStatus,
      lastError: check.reason,
      nowMs,
    });
    groupImportStore.updateMember(member.id, {
      status: 'conflict',
      masterStatus: 'failed',
      waitingReason: null,
      lastError: check.reason,
      nowMs,
    });
    return true;
  }

  const expectedCount = provision.expectedTotalRowCount ?? member.plannedAppendCount;
  const linkLanded = check.reasonCode === 'MASTER_ALREADY_BOUND_SAME_TARGET';
  const countEval = evaluateMasterPostCountCell({
    postCountColIndex: check.postCountColIndex,
    countCellA1: check.countCellA1,
    liveCountFormatted: check.liveCountFormatted,
    liveCountFormula: check.liveCountFormula,
    expectedRealCount: expectedCount,
    baselineCountFormatted: page.masterPostCountRaw ?? '',
  });

  if (countEval.status === 'manual_conflict') {
    provStore.updateProvision(provision.id, {
      status: 'conflict',
      masterLinkStatus: linkLanded ? 'confirmed' : 'pending',
      masterCountStatus: 'conflict',
      lastError: countEval.reason,
      nowMs,
    });
    groupImportStore.updateMember(member.id, {
      status: 'conflict',
      masterStatus: 'failed',
      waitingReason: null,
      lastError: countEval.reason,
      nowMs,
    });
    return true;
  }

  const countDone =
    countEval.status === 'already_matches' ||
    countEval.status === 'formula_protected' ||
    countEval.status === 'skip_no_column';

  if (linkLanded && countDone) {
    const subSnap = await loadStrictSubSheetFullSnapshot({
      host: readHost,
      spreadsheetId: provision.createdSpreadsheetId,
      sheetGid: subGid,
      platform: page.platform,
    });
    const subSig = `${provision.createdSpreadsheetId}:gid=${subGid}`;
    provStore.updateProvision(provision.id, {
      status: 'bound_confirmed',
      masterLinkStatus: 'confirmed',
      masterCountStatus:
        countEval.status === 'already_matches'
          ? 'confirmed'
          : countEval.status === 'formula_protected'
            ? 'formula_skipped'
            : 'skipped_no_column',
      lastError: null,
      nowMs,
    });
    const boundPage = libraryStore.bindPageSubSheetConfirmed({
      accountScope,
      pageId: page.id,
      subSheetUrl: provision.createdSpreadsheetUrl ?? check.liveSubUrl,
      subSheetSpreadsheetId: provision.createdSpreadsheetId,
      subSheetGid: subGid,
      subSheetTitle: provision.createdSheetTitle || subSnap.sheetTitle,
      subBindingSignature: subSig,
      masterPostCount: subSnap.rowsByNumber.size,
      syncedAtMs: nowMs,
    });
    if (boundPage) {
      projectConfirmedSubSheetPostsToLibrary({
        libraryStore,
        boundPage,
        snapshot: subSnap,
        syncedAtMs: nowMs,
      });
      syncWatchGroupMembersAfterFirstAutoBind(groupImportStore.getDb(), {
        accountScope,
        directoryId: directory.id,
        pageId: page.id,
        subSpreadsheetId: provision.createdSpreadsheetId,
        subSheetGid: subGid,
        subBindingSignature: subSig,
        bindingGeneration: boundPage.bindingGeneration,
      });
    }
    groupImportStore.updateMember(member.id, {
      status: 'completed',
      subsheetStatus: 'confirmed',
      masterStatus: 'confirmed',
      waitingReason: null,
      lastError: null,
      nowMs,
    });
    return true;
  }

  provStore.updateProvision(provision.id, {
    status: 'appended_unbound',
    masterLinkStatus: linkLanded ? 'confirmed' : 'pending',
    masterCountStatus: 'pending',
    lastError: linkLanded
      ? '母表链接已确认，仅缺库存统计格，点击继续将仅补写计数格（不重建子表）'
      : '母表链接尚未写入，点击继续将仅补写母表绑定（不重建子表）',
    nowMs,
  });
  groupImportStore.updateMember(member.id, {
    status: 'master_pending',
    subsheetStatus: 'confirmed',
    masterStatus: 'pending',
    waitingReason: linkLanded ? '仅缺母表计数格，等待确认继续补写' : '待补写母表绑定，不重复建表',
    lastError: null,
    nowMs,
  });
  return true;
}
