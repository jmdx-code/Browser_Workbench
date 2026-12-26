import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  isDeterministicQuickImportConflict,
  isFatalQuickImportGroupError,
  type QuickImportJobMemberRecord,
  type QuickImportJobRecord,
  type QuickImportJobStatus,
  type QuickImportMemberStatus,
} from '../shared/library-quick-import-shared.js';
import { runAutoCreateMemberInQuickImport } from './library-auto-create-subsheet.js';
import { settleChildBatchIntoGroupMemberHelper } from './library-group-import-helpers.js';
import {
  mapBatchStatusToMemberStatus,
  type PostLibraryGroupImportStore,
} from './library-group-import-store.js';
import type { PostLibraryGroupsStore } from './library-groups-store.js';
import {
  countRunnableQueuedMembers,
  detectGroupCanaryRiskStop,
  findFirstRunnableQueuedMemberId,
  promoteCanaryOnPreDispatchSkip,
  resolveJobOptionsWithStageAB,
} from './library-stage-ab-orchestrator.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryDirectoryRecord } from './library-types.js';
import { assertLiveAuthorizedAccountMatches } from './library-write-helpers.js';
import { markRemainingQueuedMembersStoppedBridge } from './library-write-enrich-bridge.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import type { WriteBatchRecord } from './library-write-schema.js';
import type { PostLibraryWriteService } from './library-write-service.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export interface GroupImportRunnerHooks {
  readonly nowProvider?: () => number;
  readonly timeZoneProvider?: () => string | undefined;
  readonly onBeforeMemberLinkPersisted?: (
    jobId: string,
    memberId: string,
    childBatchId: string,
  ) => Promise<void> | void;
}

export interface GroupImportRunnerDeps {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly writeService: PostLibraryWriteService;
  readonly activeChildBatchByJob: Map<string, string>;
  readonly hooks?: GroupImportRunnerHooks;
  readonly isCurrentRunOwner: (jobId: string, runToken: string) => boolean;
  readonly mustGetJob: (accountScope: string, jobId: string) => QuickImportJobRecord;
  readonly emitUpdate: () => void;
  readonly assertSandboxEnabledForQuickImport: () => void;
  readonly resolveDirectoryAndMaster: (
    accountScope: string,
    directoryId: string,
  ) => { readonly directory: LibraryDirectoryRecord; readonly masterSheetGid: number };
  readonly now: () => number;
  readonly timeZone: () => string | undefined;
}

export function settleMemberFromChildBatchImpl(
  deps: Pick<GroupImportRunnerDeps, 'groupImportStore' | 'now' | 'timeZone'>,
  accountScope: string,
  job: QuickImportJobRecord,
  member: QuickImportJobMemberRecord,
  batch: WriteBatchRecord,
): { readonly canContinueGroup: boolean; readonly stopReason: string | null } {
  const tz = deps.timeZone();
  const res = settleChildBatchIntoGroupMemberHelper({
    groupImportStore: deps.groupImportStore,
    mapBatchStatus: mapBatchStatusToMemberStatus,
    accountScope,
    job,
    member,
    batch,
    nowMs: deps.now(),
    ...(tz ? { timeZone: tz } : {}),
  });
  return { canContinueGroup: res.canContinueGroup, stopReason: res.stopReason };
}

export function markRemainingQueuedMembersStoppedImpl(
  deps: Pick<GroupImportRunnerDeps, 'groupImportStore' | 'now'>,
  accountScope: string,
  jobId: string,
): void {
  markRemainingQueuedMembersStoppedBridge({
    groupImportStore: deps.groupImportStore,
    accountScope,
    jobId,
    nowMs: deps.now(),
  });
}

export function finalizeGroupJobStatusImpl(
  deps: Pick<GroupImportRunnerDeps, 'groupImportStore' | 'mustGetJob' | 'now' | 'emitUpdate'>,
  accountScope: string,
  jobId: string,
  stopReason: string | null,
): QuickImportJobRecord {
  const job = deps.mustGetJob(accountScope, jobId);
  if (job.confirmedAtMs === null && (job.status === 'previewed' || job.status === 'previewing')) {
    return job;
  }
  const nowMs = deps.now();
  const executable = job.members.filter((m) => m.status !== 'blocked');
  const hasUnconfirmedReview = executable.some((m) => m.status === 'pending_review');
  const hasMasterPending = executable.some((m) => m.status === 'master_pending');
  const hasPendingReview = hasUnconfirmedReview || hasMasterPending;
  const hasPaused = executable.some((m) => m.status === 'paused');
  const hasCompleted = executable.some((m) => m.status === 'completed');
  const hasConflictOrFailedOrExpired = executable.some(
    (m) =>
      m.status === 'conflict' ||
      m.status === 'failed' ||
      m.status === 'expired' ||
      m.status === 'partial',
  );
  const hasQueuedOrUnconfirmed = executable.some(
    (m) => m.status === 'queued' || m.status === 'previewed' || m.status === 'previewing',
  );

  let finalStatus: QuickImportJobStatus;
  if (job.stopRequestedAtMs !== null && !hasUnconfirmedReview) {
    finalStatus = 'stopped';
  } else if (hasPendingReview) {
    finalStatus = 'pending_review';
  } else if (
    job.pauseRequested ||
    hasPaused ||
    (hasQueuedOrUnconfirmed && stopReason === '任务已暂停')
  ) {
    finalStatus = 'paused';
  } else if (
    job.confirmedAtMs !== null &&
    executable.length > 0 &&
    !hasConflictOrFailedOrExpired &&
    !hasQueuedOrUnconfirmed
  ) {
    finalStatus = 'completed';
  } else if (hasCompleted) {
    finalStatus = 'partial';
  } else {
    finalStatus = 'failed';
  }

  const isTerminal =
    finalStatus === 'completed' ||
    finalStatus === 'stopped' ||
    finalStatus === 'failed' ||
    finalStatus === 'partial';

  const hasMasterUnupdatedConfirmed =
    finalStatus === 'stopped' &&
    job.summary.confirmedAppendTotal > 0 &&
    executable.some(
      (m) =>
        m.confirmedAppendCount > 0 && (m.status === 'master_pending' || m.status === 'stopped'),
    );
  const stoppedDetail = hasMasterUnupdatedConfirmed
    ? `已停止，已导入 ${job.summary.confirmedAppendTotal} 条，母表统计未更新`
    : null;

  const updated =
    deps.groupImportStore.updateJob(accountScope, jobId, {
      status: finalStatus,
      activeMemberId: null,
      pauseRequested: finalStatus === 'paused',
      waitingReason:
        finalStatus === 'pending_review'
          ? (stopReason ?? '存在待核对写入或母表待重试，请先只读核对')
          : finalStatus === 'paused'
            ? '任务已暂停，可手动继续执行未派发专页'
            : null,
      lastError:
        finalStatus === 'completed'
          ? null
          : (stoppedDetail ??
            stopReason ??
            job.lastError ??
            (hasConflictOrFailedOrExpired ? '部分专页存在冲突、过期或失败' : null)),
      ...(isTerminal ? { finishedAtMs: nowMs } : {}),
      nowMs,
    }) ?? job;
  deps.emitUpdate();
  return updated;
}

function checkPreDispatchControl(
  deps: GroupImportRunnerDeps,
  accountScope: string,
  jobId: string,
  runToken: string,
):
  | { readonly action: 'continue'; readonly job: QuickImportJobRecord }
  | { readonly action: 'halt'; readonly job: QuickImportJobRecord } {
  if (!deps.isCurrentRunOwner(jobId, runToken)) {
    return { action: 'halt', job: deps.mustGetJob(accountScope, jobId) };
  }
  const liveJob = deps.mustGetJob(accountScope, jobId);
  if (liveJob.stopRequestedAtMs !== null) {
    markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
    return {
      action: 'halt',
      job: finalizeGroupJobStatusImpl(deps, accountScope, jobId, '任务已手动停止'),
    };
  }
  if (liveJob.pauseRequested) {
    deps.groupImportStore.updateJob(accountScope, jobId, {
      status: 'paused',
      activeMemberId: null,
      waitingReason: '已暂停，后续未派发专页保持待执行',
      nowMs: deps.now(),
    });
    deps.emitUpdate();
    return { action: 'halt', job: deps.mustGetJob(accountScope, jobId) };
  }
  return { action: 'continue', job: liveJob };
}

async function runMasterOnlyRetryForMember(
  deps: GroupImportRunnerDeps,
  accountScope: string,
  job: QuickImportJobRecord,
  member: QuickImportJobMemberRecord,
  runToken: string,
): Promise<{ readonly canContinueGroup: boolean; readonly stopReason: string | null }> {
  const batchId = member.executionBatchId;
  if (!batchId) return { canContinueGroup: false, stopReason: '缺少子批次号' };
  const preCheck = checkPreDispatchControl(deps, accountScope, job.id, runToken);
  if (preCheck.action === 'halt') {
    return { canContinueGroup: false, stopReason: preCheck.job.lastError };
  }
  const liveMember = preCheck.job.members.find((m) => m.id === member.id);
  if (
    preCheck.job.confirmedAtMs === null ||
    preCheck.job.stopRequestedAtMs !== null ||
    !liveMember ||
    liveMember.executionBatchId !== batchId
  ) {
    return { canContinueGroup: false, stopReason: '任务状态已变更，已取消母表重试' };
  }
  deps.groupImportStore.updateJob(accountScope, job.id, {
    activeMemberId: member.id,
    waitingReason: `正在仅重试「${member.pageName}」的母表结算（不重写子表）…`,
    nowMs: deps.now(),
  });
  deps.groupImportStore.updateMember(member.id, {
    status: 'running',
    waitingReason: '子表已确认，仅重试母表写回…',
    nowMs: deps.now(),
  });
  deps.emitUpdate();
  deps.activeChildBatchByJob.set(job.id, batchId);

  try {
    const updatedBatch = await deps.writeService.retryMasterOnly(accountScope, batchId, {
      expectedParentGroupJobId: job.id,
    });
    deps.activeChildBatchByJob.delete(job.id);
    const outcome = settleMemberFromChildBatchImpl(deps, accountScope, job, member, updatedBatch);
    if (deps.mustGetJob(accountScope, job.id).stopRequestedAtMs !== null) {
      return { canContinueGroup: false, stopReason: '任务已手动停止' };
    }
    return outcome;
  } catch (err) {
    deps.activeChildBatchByJob.delete(job.id);
    const msg = err instanceof Error ? err.message : String(err);
    const stoppedNow = deps.mustGetJob(accountScope, job.id).stopRequestedAtMs !== null;
    deps.groupImportStore.updateMember(member.id, {
      status: stoppedNow ? 'stopped' : 'master_pending',
      waitingReason: null,
      lastError: msg,
      nowMs: deps.now(),
    });
    deps.emitUpdate();
    return { canContinueGroup: false, stopReason: stoppedNow ? '任务已手动停止' : msg };
  }
}

async function resumePausedChildMember(
  deps: GroupImportRunnerDeps,
  accountScope: string,
  job: QuickImportJobRecord,
  member: QuickImportJobMemberRecord,
  runToken: string,
): Promise<{ readonly canContinueGroup: boolean; readonly stopReason: string | null }> {
  const batchId = member.executionBatchId;
  if (!batchId) return { canContinueGroup: false, stopReason: '缺少子批次号' };
  const preCheck = checkPreDispatchControl(deps, accountScope, job.id, runToken);
  if (preCheck.action === 'halt') {
    return { canContinueGroup: false, stopReason: preCheck.job.lastError };
  }
  const liveMember = preCheck.job.members.find((m) => m.id === member.id);
  if (
    preCheck.job.confirmedAtMs === null ||
    preCheck.job.stopRequestedAtMs !== null ||
    !liveMember ||
    liveMember.executionBatchId !== batchId
  ) {
    return { canContinueGroup: false, stopReason: '任务状态已变更，已取消续跑' };
  }
  deps.groupImportStore.updateJob(accountScope, job.id, {
    activeMemberId: member.id,
    waitingReason: `正在续跑「${member.pageName}」…`,
    nowMs: deps.now(),
  });
  deps.activeChildBatchByJob.set(job.id, batchId);
  try {
    const settled = await deps.writeService.resumeRemainingChunks({
      accountScope,
      batchId,
      confirmResume: true,
      expectedParentGroupJobId: job.id,
    });
    deps.activeChildBatchByJob.delete(job.id);
    return settleMemberFromChildBatchImpl(deps, accountScope, job, member, settled);
  } catch (err) {
    deps.activeChildBatchByJob.delete(job.id);
    const msg = err instanceof Error ? err.message : String(err);
    deps.groupImportStore.updateMember(member.id, {
      status: 'pending_review',
      waitingReason: null,
      lastError: msg,
      nowMs: deps.now(),
    });
    return { canContinueGroup: false, stopReason: msg };
  }
}

export async function runGroupSerialLoopImpl(
  deps: GroupImportRunnerDeps,
  accountScope: string,
  jobId: string,
  isResume: boolean,
  runToken: string,
): Promise<QuickImportJobRecord> {
  const initialJob = deps.mustGetJob(accountScope, jobId);
  const options = resolveJobOptionsWithStageAB(initialJob);
  let canaryMemberId =
    !isResume && countRunnableQueuedMembers(initialJob.members) >= 2
      ? findFirstRunnableQueuedMemberId(initialJob.members)
      : null;
  const promoteCanary = (skippedId: string, membersSnapshot?: typeof initialJob.members): void => {
    if (canaryMemberId !== skippedId) return;
    canaryMemberId = promoteCanaryOnPreDispatchSkip(
      canaryMemberId,
      skippedId,
      membersSnapshot ?? deps.mustGetJob(accountScope, jobId).members,
    );
  };

  for (const memberSnapshot of initialJob.members) {
    const preCheck = checkPreDispatchControl(deps, accountScope, jobId, runToken);
    if (preCheck.action === 'halt') return preCheck.job;
    const preJob = preCheck.job;
    const preMember = preJob.members.find((m) => m.id === memberSnapshot.id);
    if (!preMember) continue;

    if (
      preMember.status === 'blocked' ||
      preMember.status === 'completed' ||
      preMember.status === 'expired' ||
      preMember.status === 'conflict' ||
      preMember.status === 'stopped'
    ) {
      promoteCanary(preMember.id, preJob.members);
      continue;
    }

    try {
      deps.assertSandboxEnabledForQuickImport();
      await assertLiveAuthorizedAccountMatches(deps.rawHost, accountScope);
      deps.resolveDirectoryAndMaster(accountScope, preJob.directoryId);
    } catch (err) {
      const afterErrCheck = checkPreDispatchControl(deps, accountScope, jobId, runToken);
      if (afterErrCheck.action === 'halt') return afterErrCheck.job;
      const msg = err instanceof Error ? err.message : String(err);
      deps.groupImportStore.updateJob(accountScope, jobId, {
        status: 'failed',
        activeMemberId: null,
        waitingReason: null,
        lastError: `账号或授权状态已变化，已停止后续全部派发：${msg}`,
        finishedAtMs: deps.now(),
        nowMs: deps.now(),
      });
      deps.emitUpdate();
      return deps.mustGetJob(accountScope, jobId);
    }

    const postAuthCheck = checkPreDispatchControl(deps, accountScope, jobId, runToken);
    if (postAuthCheck.action === 'halt') return postAuthCheck.job;
    const liveJob = postAuthCheck.job;
    const member = liveJob.members.find((m) => m.id === memberSnapshot.id);
    if (!member) continue;

    if (isResume && member.status === 'pending_review') {
      deps.groupImportStore.updateJob(accountScope, jobId, {
        status: 'pending_review',
        activeMemberId: null,
        waitingReason: `「${member.pageName}」存在未确认写入，已暂停后续派发，请先核对`,
        nowMs: deps.now(),
      });
      deps.emitUpdate();
      return deps.mustGetJob(accountScope, jobId);
    }

    if (
      isResume &&
      member.status === 'master_pending' &&
      !member.executionBatchId &&
      member.plannedSubSheetTitle
    ) {
      const livePageForResume = deps.libraryStore.getPage(accountScope, member.pageId);
      if (livePageForResume) {
        const dirInfo = deps.resolveDirectoryAndMaster(accountScope, liveJob.directoryId);
        const tz = deps.timeZone();
        const autoRes = await runAutoCreateMemberInQuickImport({
          rawHost: deps.rawHost,
          libraryStore: deps.libraryStore,
          writeStore: deps.writeStore,
          groupImportStore: deps.groupImportStore,
          sandbox: deps.sandbox,
          metrics: deps.writeService.getMetricsTracker(),
          quota: deps.writeService.getQuotaScheduler(),
          accountScope,
          directory: dirInfo.directory,
          masterSheetGid: dirInfo.masterSheetGid,
          job: liveJob,
          member,
          page: livePageForResume,
          isControlAborted: () =>
            checkPreDispatchControl(deps, accountScope, jobId, runToken).action === 'halt',
          now: () => deps.now(),
          ...(tz ? { timeZone: tz } : {}),
        });
        deps.emitUpdate();
        if (!autoRes.canContinueGroup) {
          if (deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null) {
            markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
          }
          return finalizeGroupJobStatusImpl(deps, accountScope, jobId, autoRes.stopReason);
        }
        continue;
      }
    }

    if (isResume && member.status === 'master_pending' && member.executionBatchId) {
      const settled = await runMasterOnlyRetryForMember(
        deps,
        accountScope,
        liveJob,
        member,
        runToken,
      );
      if (!settled.canContinueGroup) {
        if (deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null) {
          markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
        }
        return finalizeGroupJobStatusImpl(deps, accountScope, jobId, settled.stopReason);
      }
      continue;
    }

    if (
      isResume &&
      (member.status === 'paused' || member.status === 'partial') &&
      member.executionBatchId
    ) {
      const settled = await resumePausedChildMember(deps, accountScope, liveJob, member, runToken);
      if (!settled.canContinueGroup) {
        if (deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null) {
          markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
        }
        return finalizeGroupJobStatusImpl(deps, accountScope, jobId, settled.stopReason);
      }
      continue;
    }

    if (member.status !== 'queued') {
      promoteCanary(member.id, liveJob.members);
      continue;
    }

    const nowMs = deps.now();
    if (member.previewExpiresAtMs !== null && nowMs >= member.previewExpiresAtMs) {
      deps.groupImportStore.updateMember(member.id, {
        status: 'expired',
        waitingReason: null,
        lastError: 'PREVIEW_EXPIRED: 该页预览已超过 30 分钟有效期，请重新预览确认',
        nowMs,
      });
      deps.emitUpdate();
      promoteCanary(member.id);
      continue;
    }

    const livePage = deps.libraryStore.getPage(accountScope, member.pageId);
    if (
      !livePage ||
      livePage.directoryId !== liveJob.directoryId ||
      livePage.subSheetSpreadsheetId !== member.subSpreadsheetId ||
      livePage.subSheetGid !== member.subSheetGid ||
      livePage.subBindingSignature !== member.subBindingSignature ||
      livePage.bindingGeneration !== member.bindingGeneration
    ) {
      deps.groupImportStore.updateMember(member.id, {
        status: 'conflict',
        waitingReason: null,
        lastError: 'BINDING_STALE_REBOUND: 专页子表绑定或代次在预览后已变化，已中止该页零误写',
        nowMs,
      });
      deps.emitUpdate();
      promoteCanary(member.id);
      continue;
    }

    if (!member.previewBatchId) {
      deps.groupImportStore.updateMember(member.id, {
        status: 'failed',
        waitingReason: null,
        lastError: 'PREVIEW_REQUIRED: 缺少有效预览批号',
        nowMs,
      });
      deps.emitUpdate();
      promoteCanary(member.id);
      continue;
    }

    if (!member.subSpreadsheetId && member.plannedSubSheetTitle) {
      const dirInfo = deps.resolveDirectoryAndMaster(accountScope, liveJob.directoryId);
      const tz = deps.timeZone();
      const autoRes = await runAutoCreateMemberInQuickImport({
        rawHost: deps.rawHost,
        libraryStore: deps.libraryStore,
        writeStore: deps.writeStore,
        groupImportStore: deps.groupImportStore,
        sandbox: deps.sandbox,
        metrics: deps.writeService.getMetricsTracker(),
        quota: deps.writeService.getQuotaScheduler(),
        accountScope,
        directory: dirInfo.directory,
        masterSheetGid: dirInfo.masterSheetGid,
        job: liveJob,
        member,
        page: livePage,
        isControlAborted: () =>
          checkPreDispatchControl(deps, accountScope, jobId, runToken).action === 'halt',
        now: () => deps.now(),
        ...(tz ? { timeZone: tz } : {}),
      });
      deps.emitUpdate();
      if (!autoRes.canContinueGroup) {
        if (member.id === canaryMemberId) {
          const canaryStop = detectGroupCanaryRiskStop({ errorMsg: autoRes.stopReason });
          if (canaryStop) {
            markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
            return finalizeGroupJobStatusImpl(deps, accountScope, jobId, canaryStop);
          }
        }
        if (deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null) {
          markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
        }
        return finalizeGroupJobStatusImpl(deps, accountScope, jobId, autoRes.stopReason);
      }
      if (member.id === canaryMemberId) canaryMemberId = null;
      continue;
    }

    if (member.plannedAppendCount === 0 && member.conflictCount > 0) {
      deps.groupImportStore.updateMember(member.id, {
        status: 'conflict',
        confirmedAppendCount: 0,
        subsheetStatus: 'skipped',
        masterStatus: 'skipped',
        waitingReason: null,
        lastError:
          'ZERO_APPEND_CONFLICT_BLOCKED: 该页零新增且存在冲突，已阻断远端写表（母子表均 0 写）',
        nowMs,
      });
      deps.emitUpdate();
      promoteCanary(member.id);
      continue;
    }

    if (member.plannedAppendCount === 0 && member.conflictCount === 0) {
      const previewBatch = deps.writeStore.getBatch(accountScope, member.previewBatchId);
      if (!previewBatch || previewBatch.status !== 'previewed') {
        deps.groupImportStore.updateMember(member.id, {
          status: 'conflict',
          waitingReason: null,
          lastError: 'PREVIEW_CONSUMED: 该页预览已失效或被消费，请重新预览',
          nowMs,
        });
        deps.emitUpdate();
        canaryMemberId = promoteCanaryOnPreDispatchSkip(
          canaryMemberId,
          member.id,
          deps.mustGetJob(accountScope, jobId).members,
        );
        continue;
      }
      deps.writeStore.updateBatch(accountScope, previewBatch.id, {
        status: 'completed',
        subsheetStatus: 'skipped',
        masterStatus: 'skipped',
        finishedAtMs: nowMs,
        nowMs,
      });
      deps.groupImportStore.updateMember(member.id, {
        executionBatchId: previewBatch.id,
        status: 'completed',
        confirmedAppendCount: 0,
        subsheetStatus: 'skipped',
        masterStatus: 'skipped',
        waitingReason: null,
        lastError: null,
        nowMs,
      });
      const isHistoryBackfillJob = Boolean(
        liveJob.historyBackfillMode || (liveJob.dateFrom && liveJob.dateTo),
      );
      if (!isHistoryBackfillJob) {
        const checkTimestampMs = member.candidateFetchedAtMs ?? liveJob.createdAtMs;
        const tz = deps.timeZone();
        deps.groupsStore.recordPageCheckHistory({
          accountScope,
          directoryId: liveJob.directoryId,
          pageId: member.pageId,
          subBindingSignature: member.subBindingSignature,
          bindingGeneration: member.bindingGeneration,
          checkedAtMs: checkTimestampMs,
          ...(member.candidateFetchedLocalYmd
            ? { checkedLocalYmd: member.candidateFetchedLocalYmd }
            : {}),
          ...(tz ? { timeZone: tz } : {}),
          coverageStatus: member.truncated ? 'truncated' : 'complete',
          checkedRecentDays: liveJob.recentDays,
          checkedMaxCount: liveJob.maxCount,
          addedCount: 0,
          candidateCount: member.candidateCount,
          truncated: member.truncated,
          lastGroupJobId: jobId,
          lastBatchId: previewBatch.id,
        });
      }
      deps.emitUpdate();
      promoteCanary(member.id);
      continue;
    }

    deps.groupImportStore.updateJob(accountScope, jobId, {
      activeMemberId: member.id,
      waitingReason: `正在执行「${member.pageName}」（计划新增 ${member.plannedAppendCount} 条）…`,
      nowMs,
    });
    deps.groupImportStore.updateMember(member.id, {
      status: 'running',
      waitingReason: '正在提交至单页安全写入引擎…',
      nowMs,
    });
    deps.emitUpdate();

    let childBatch: WriteBatchRecord;
    try {
      childBatch = await deps.writeService.startSinglePageUpdateAsync({
        accountScope,
        pageId: member.pageId,
        confirmSandboxTarget: true,
        previewBatchId: member.previewBatchId,
        options,
        parentGroupJobId: jobId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const memberStatus: QuickImportMemberStatus = msg.includes('PREVIEW_EXPIRED')
        ? 'expired'
        : isDeterministicQuickImportConflict(msg)
          ? 'conflict'
          : 'failed';
      deps.groupImportStore.updateMember(member.id, {
        status: memberStatus,
        waitingReason: null,
        lastError: msg,
        nowMs: deps.now(),
      });
      deps.emitUpdate();
      if (member.id === canaryMemberId) {
        canaryMemberId = null;
        const canaryStop = detectGroupCanaryRiskStop({ errorMsg: msg });
        if (canaryStop) {
          markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
          return finalizeGroupJobStatusImpl(deps, accountScope, jobId, canaryStop);
        }
      }
      if (isFatalQuickImportGroupError(msg)) {
        deps.groupImportStore.updateJob(accountScope, jobId, {
          status: 'failed',
          activeMemberId: null,
          waitingReason: null,
          lastError: msg,
          finishedAtMs: deps.now(),
          nowMs: deps.now(),
        });
        deps.emitUpdate();
        return deps.mustGetJob(accountScope, jobId);
      }
      continue;
    }

    deps.activeChildBatchByJob.set(jobId, childBatch.id);
    if (deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null) {
      try {
        deps.writeService.stopBatch(accountScope, childBatch.id);
      } catch {
        // Child may have already settled
      }
    }

    if (deps.hooks?.onBeforeMemberLinkPersisted) {
      await deps.hooks.onBeforeMemberLinkPersisted(jobId, member.id, childBatch.id);
    }

    deps.groupImportStore.updateMember(member.id, {
      executionBatchId: childBatch.id,
      status: 'running',
      waitingReason: childBatch.telemetry.waitingReason ?? '正在写表与回读核对…',
      nowMs: deps.now(),
    });
    deps.emitUpdate();

    await deps.writeService.waitForBatchSettled(childBatch.id);
    deps.activeChildBatchByJob.delete(jobId);

    const settledBatch = deps.writeStore.getBatch(accountScope, childBatch.id) ?? childBatch;
    const outcome = settleMemberFromChildBatchImpl(
      deps,
      accountScope,
      liveJob,
      member,
      settledBatch,
    );
    deps.emitUpdate();

    if (member.id === canaryMemberId) {
      canaryMemberId = null;
      const canaryStop = detectGroupCanaryRiskStop({ settledBatch });
      if (canaryStop) {
        markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
        return finalizeGroupJobStatusImpl(deps, accountScope, jobId, canaryStop);
      }
    }

    if (!outcome.canContinueGroup) {
      if (
        settledBatch.status === 'stopped' ||
        deps.mustGetJob(accountScope, jobId).stopRequestedAtMs !== null
      ) {
        markRemainingQueuedMembersStoppedImpl(deps, accountScope, jobId);
      }
      return finalizeGroupJobStatusImpl(deps, accountScope, jobId, outcome.stopReason);
    }
  }

  return finalizeGroupJobStatusImpl(deps, accountScope, jobId, null);
}
