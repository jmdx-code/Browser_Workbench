import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  buildQuickImportUpdateOptions,
  type QuickImportJobMemberRecord,
  type QuickImportJobRecord,
} from '../shared/library-quick-import-shared.js';
import {
  parseStagedAutoCreatePlan,
  verifyFrozenAutoCreatePlan,
} from './library-auto-create-verify.js';
import { reconcileAutoCreateMemberReadOnly } from './library-auto-create-quick-import.js';
import {
  assertUnconfirmedPreviewMembersNotSupersededHelper,
  findOrphanExecutionChildBatch,
} from './library-group-import-helpers.js';
import {
  mapBatchStatusToMemberStatus,
  type PostLibraryGroupImportStore,
} from './library-group-import-store.js';
import type { PostLibraryGroupsStore } from './library-groups-store.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryDirectoryRecord } from './library-types.js';
import { assertLiveAuthorizedAccountMatches } from './library-write-helpers.js';
import {
  parseAndValidateRealStagedPlan,
  verifyStagedPreviewPlanConsistency,
} from './library-write-preview.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import type { WriteBatchRecord } from './library-write-schema.js';
import type { PostLibraryWriteService } from './library-write-service.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export function validateAndQueueGroupConfirmMembers(params: {
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly accountScope: string;
  readonly jobId: string;
  readonly optionsFingerprint?: string;
  readonly expectedPageIds?: readonly string[];
  readonly claimNowMs: number;
  readonly resolveDirectoryAndMaster: (
    accountScope: string,
    directoryId: string,
  ) => { readonly directory: LibraryDirectoryRecord; readonly masterSheetGid: number };
}): void {
  const {
    libraryStore,
    writeStore,
    groupsStore,
    groupImportStore,
    sandbox,
    accountScope,
    jobId,
    optionsFingerprint,
    expectedPageIds,
    claimNowMs,
    resolveDirectoryAndMaster,
  } = params;
  const latestJob = groupImportStore.getJob(accountScope, jobId);
  if (!latestJob) {
    throw Error(`GROUP_JOB_NOT_FOUND: 未找到组任务「${jobId}」或不属于当前账号`);
  }
  if (latestJob.stopRequestedAtMs !== null || latestJob.status === 'stopped') {
    throw Error('GROUP_JOB_STOPPED_IRREVERSIBLE: 该任务已终止，禁止启动，请重新预览');
  }
  if (latestJob.confirmedAtMs !== null || latestJob.status !== 'previewed') {
    throw Error(
      'GROUP_CONFIRM_ALREADY_CLAIMED: 该组计划已被确认执行或已失效，禁止重复点击或双窗抢跑',
    );
  }
  if (optionsFingerprint && optionsFingerprint !== latestJob.optionsFingerprint) {
    throw Error('GROUP_OPTIONS_CHANGED: 参数指纹与已冻结计划不符，拒绝改参确认');
  }
  const previewedWithBatch = latestJob.members.filter(
    (m) => m.status === 'previewed' && Boolean(m.previewBatchId),
  );
  const expiredNow = previewedWithBatch.filter(
    (m) => m.previewExpiresAtMs !== null && claimNowMs >= m.previewExpiresAtMs,
  );
  const validConfirmable = previewedWithBatch.filter(
    (m) => m.previewExpiresAtMs === null || claimNowMs < m.previewExpiresAtMs,
  );
  if (validConfirmable.length === 0) {
    if (expiredNow.length > 0) {
      throw Error('PREVIEW_EXPIRED: 当前计划中所有待确认专页均已过期，无法启动，请重新预览确认');
    }
    throw Error('GROUP_NO_EXECUTABLE_MEMBERS: 当前计划没有可执行的已预览目标页');
  }
  if (expectedPageIds === undefined) {
    if (expiredNow.length > 0) {
      const names = expiredNow.map((m) => m.pageName).join('、');
      throw Error(
        `GROUP_MEMBER_LIST_MISMATCH: 原冻结计划中已有专页预览过期（${names}），可确认范围已缩小，请提交明确确认清单并重新核对后再确认`,
      );
    }
  } else {
    const validIds = validConfirmable.map((m) => m.pageId);
    const sameLength = validIds.length === expectedPageIds.length;
    const sameOrder = sameLength && validIds.every((id, idx) => id === expectedPageIds[idx]);
    if (!sameOrder) {
      const expiredSet = new Set(expiredNow.map((m) => m.pageId));
      const submittedExpired = expectedPageIds.some((id) => expiredSet.has(id));
      if (submittedExpired && expiredNow.length > 0) {
        const names = expiredNow.map((m) => m.pageName).join('、');
        throw Error(
          `GROUP_MEMBER_LIST_MISMATCH: 提交确认期间有专页预览已过期（${names}），当前可确认清单已变化，请重新核对后再确认`,
        );
      }
      throw Error('GROUP_MEMBER_LIST_MISMATCH: 提交目标清单与服务端冻结计划不符，拒绝执行');
    }
  }
  assertUnconfirmedPreviewMembersNotSupersededHelper({
    libraryStore,
    groupsStore,
    accountScope,
    job: latestJob,
    readyMembers: validConfirmable,
  });
  const confirmOptions = buildQuickImportUpdateOptions(
    latestJob.recentDays,
    latestJob.maxCount,
    latestJob.translateWithAiOnly ? { translateWithAiOnly: true } : undefined,
  );
  for (const m of validConfirmable) {
    if (!m.previewBatchId) {
      throw Error(
        `PREVIEW_PLAN_CHANGED: 专页「${m.pageName}」缺少有效预览批号，本次未写入表格，请重新生成计划后再确认`,
      );
    }
    const previewBatch = writeStore.getBatch(accountScope, m.previewBatchId);
    const previewMeta = writeStore.getBatchInternalMeta(accountScope, m.previewBatchId);
    const livePage = libraryStore.getPage(accountScope, m.pageId);
    if (!previewBatch || !previewMeta || !livePage) {
      throw Error(
        `PREVIEW_PLAN_CHANGED: 专页「${m.pageName}」的预览批次或专页绑定已不存在，本次未写入表格，请重新生成计划后再确认`,
      );
    }
    if (previewBatch.status !== 'previewed' || previewMeta.previewConsumedAtMs !== null) {
      throw Error(
        `PREVIEW_ALREADY_CONSUMED: 专页「${m.pageName}」的预览已被使用或失效，请重新生成计划后再确认`,
      );
    }
    const autoCreateStaged = parseStagedAutoCreatePlan(previewMeta.stagedPlanJson);
    if (autoCreateStaged) {
      const dirInfoForConfirm = resolveDirectoryAndMaster(accountScope, latestJob.directoryId);
      const autoAuth = sandbox.isAutoCreateSubSheetAllowed({
        accountScope,
        masterSpreadsheetId: dirInfoForConfirm.directory.spreadsheetId,
        masterSheetGid: dirInfoForConfirm.masterSheetGid,
      });
      const frozenCheck = verifyFrozenAutoCreatePlan({
        staged: autoCreateStaged,
        accountScope,
        directoryId: dirInfoForConfirm.directory.id,
        masterSpreadsheetId: dirInfoForConfirm.directory.spreadsheetId,
        masterSheetGid: dirInfoForConfirm.masterSheetGid,
        page: livePage,
        expectedFolderId: autoAuth.folderId,
        expectedTemplateId: autoAuth.templateId,
        expectedPlannedAppendCount: m.plannedAppendCount,
      });
      if (!frozenCheck.ok) {
        throw Error(
          frozenCheck.reason ??
            `PREVIEW_PLAN_CHANGED: 专页「${m.pageName}」冻结计划已失效，本次未写入表格，请重新生成计划后再确认`,
        );
      }
    } else {
      const stagedPlan = parseAndValidateRealStagedPlan(previewMeta.stagedPlanJson);
      const check = verifyStagedPreviewPlanConsistency({
        previewBatch,
        stagedPlan,
        page: livePage,
        options: confirmOptions,
        accountScope,
        expectedMemberAppendCount: m.plannedAppendCount,
        expectedMemberConflictCount: m.conflictCount,
      });
      if (!check.ok) {
        throw Error(check.message);
      }
    }
  }
  for (const m of expiredNow) {
    groupImportStore.updateMember(m.id, {
      status: 'expired',
      waitingReason: null,
      lastError: 'PREVIEW_EXPIRED: 确认时该页预览已超过有效期，已跳过且保留原查新记录',
      nowMs: claimNowMs,
    });
  }
  for (const m of validConfirmable) {
    groupImportStore.updateMember(m.id, {
      status: 'queued',
      waitingReason: '等待前序专页结算完成后串行执行',
      nowMs: claimNowMs,
    });
  }
}

export async function runReconcileGroupJobHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly writeService: PostLibraryWriteService;
  readonly accountScope: string;
  readonly jobId: string;
  readonly isActiveOwner: () => boolean;
  readonly mustGetJob: (accountScope: string, jobId: string) => QuickImportJobRecord;
  readonly resolveDirectoryAndMaster: (
    accountScope: string,
    directoryId: string,
  ) => { readonly directory: LibraryDirectoryRecord; readonly masterSheetGid: number };
  readonly settleMemberFromChildBatch: (
    accountScope: string,
    job: QuickImportJobRecord,
    member: QuickImportJobMemberRecord,
    batch: WriteBatchRecord,
  ) => void;
  readonly finalizeGroupJobStatus: (
    accountScope: string,
    jobId: string,
    overrideError: string | null,
  ) => QuickImportJobRecord;
  readonly now: () => number;
}): Promise<QuickImportJobRecord> {
  const {
    rawHost,
    libraryStore,
    writeStore,
    groupImportStore,
    writeService,
    accountScope,
    jobId,
    isActiveOwner,
    mustGetJob,
    resolveDirectoryAndMaster,
    settleMemberFromChildBatch,
    finalizeGroupJobStatus,
    now,
  } = params;

  await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
  if (isActiveOwner()) {
    throw Error('GROUP_JOB_ACTIVE_EXECUTOR: 该组任务已被活动执行者接管，已中止并发核对');
  }

  let job = mustGetJob(accountScope, jobId);
  const childBatches = writeStore.listChildBatchesByGroupJob(accountScope, jobId);

  for (const m of job.members) {
    if (m.status === 'blocked' || m.status === 'expired') continue;
    let childBatch: WriteBatchRecord | null =
      m.executionBatchId && m.executionBatchId !== m.previewBatchId
        ? writeStore.getBatch(accountScope, m.executionBatchId)
        : null;
    if (childBatch && childBatch.status === 'previewed') {
      childBatch = null;
    }
    if (!childBatch) {
      childBatch = findOrphanExecutionChildBatch(childBatches, m);
    }
    if (!childBatch) continue;

    if (childBatch.status === 'completed') {
      settleMemberFromChildBatch(accountScope, job, m, childBatch);
    } else if (!m.executionBatchId) {
      groupImportStore.updateMember(m.id, {
        executionBatchId: childBatch.id,
        status: mapBatchStatusToMemberStatus(childBatch),
        nowMs: now(),
      });
    }
  }

  job = mustGetJob(accountScope, jobId);

  const dirInfoForReconcile = resolveDirectoryAndMaster(accountScope, job.directoryId);
  for (const member of job.members) {
    if (
      member.status !== 'pending_review' &&
      member.status !== 'master_pending' &&
      member.status !== 'partial' &&
      member.status !== 'running'
    ) {
      continue;
    }
    if (!member.executionBatchId || member.executionBatchId === member.previewBatchId) {
      if (!member.subSpreadsheetId && member.plannedSubSheetTitle) {
        await reconcileAutoCreateMemberReadOnly({
          rawHost,
          libraryStore,
          groupImportStore,
          metrics: writeService.getMetricsTracker(),
          quota: writeService.getQuotaScheduler(),
          accountScope,
          directory: dirInfoForReconcile.directory,
          masterSheetGid: dirInfoForReconcile.masterSheetGid,
          job,
          member,
          now,
        });
      }
      continue;
    }
    const beforeBatch = writeStore.getBatch(accountScope, member.executionBatchId);
    if (!beforeBatch || beforeBatch.status === 'previewed') continue;
    if (beforeBatch.status === 'completed') {
      settleMemberFromChildBatch(accountScope, job, member, beforeBatch);
      continue;
    }
    const readsBefore = beforeBatch.telemetry.sheetsReadCount;

    const outcome = await writeService.reconcileBatch(accountScope, member.executionBatchId);
    const readsAfter = outcome.batch.telemetry.sheetsReadCount;
    const reconcileDelta = Math.max(0, readsAfter - readsBefore);
    const memberWithReconcileMetrics: QuickImportJobMemberRecord = {
      ...member,
      metrics: {
        ...member.metrics,
        reconcileReadRequests: member.metrics.reconcileReadRequests + reconcileDelta,
      },
    };
    groupImportStore.updateMember(member.id, {
      metrics: memberWithReconcileMetrics.metrics,
      nowMs: now(),
    });
    settleMemberFromChildBatch(accountScope, job, memberWithReconcileMetrics, outcome.batch);
  }

  return finalizeGroupJobStatus(accountScope, jobId, null);
}
