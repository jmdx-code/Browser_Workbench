import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import type { PostExporterJobRunner } from './job-runner.js';
import {
  executeTruncatedQuarantineWriteOp,
  keepQuarantineLocalOnlyOp,
} from './library-quarantine-ops.js';
import type { AccountSheetsQuotaScheduler } from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  buildFilterScope,
  extractSinglePagePostsLive,
  type Stage2ACandidateFetchHook,
  type Stage2AEnrichHook,
} from './library-write-helpers.js';
import { buildInitialTargetDescriptorHelper } from './library-write-preview.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  createInitialWriteTelemetry,
  type OversizeQuarantineRecord,
  type SinglePageUpdateOptions,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import { runStage3Enrichment } from './library-write-stage-runner.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export async function runLockedTruncatedQuarantineWriteHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly syncService: PostLibrarySyncService;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly quarantineId: string;
  readonly confirmed: boolean;
  readonly assertOwnership: (
    accountScope: string,
    batchId: string,
    expectedParentGroupJobId: string | null,
  ) => void;
  readonly acquireBatchOperation: (batchId: string) => string;
  readonly releaseBatchOperation: (batchId: string, ownerId: string) => void;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly resolveValidatedBinding: (
    scope: string,
    pageId: string,
  ) => {
    readonly directory: LibraryDirectoryRecord;
    readonly page: LibraryPageRecord;
    readonly guard: LibrarySyncBindingGuard;
    readonly masterSheetGid: number;
    readonly subSheetGid: number;
  };
  readonly emitWriteUpdate: () => void;
  readonly now: () => number;
}): Promise<{
  readonly record: OversizeQuarantineRecord;
  readonly writtenValue: string;
  readonly resolvedRowNumber: number;
}> {
  if (!params.confirmed) {
    throw Error('TRUNCATE_CONFIRMATION_REQUIRED: 截断超长字段前必须经过单独确认');
  }
  const q = params.writeStore.getQuarantine(params.accountScope, params.quarantineId);
  if (!q) {
    throw Error('QUARANTINE_NOT_FOUND: 未找到指定的超长字段隔离记录');
  }
  params.assertOwnership(params.accountScope, q.batchId, null);
  const ownerId = params.acquireBatchOperation(q.batchId);
  let sandboxLocksAcquired = false;
  try {
    const lockRes = params.sandbox.tryAcquireLocks(
      [`batch:${q.batchId}`, `page:${q.pageId}`, `sheet:${q.subSpreadsheetId}:${q.subSheetGid}`],
      ownerId,
      q.batchId,
    );
    if (!lockRes.ok) {
      throw new SandboxWriteDeniedError(
        'CONCURRENT_WRITE_LOCKED',
        `目标工作表或专页正在执行其他写入任务 (${lockRes.holderBatchId})，请等待完成后重试`,
      );
    }
    sandboxLocksAcquired = true;
    return await executeTruncatedQuarantineWriteOp({
      rawHost: params.rawHost,
      libraryStore: params.libraryStore,
      writeStore: params.writeStore,
      sandbox: params.sandbox,
      syncService: params.syncService,
      metrics: params.metrics,
      quota: params.quota,
      assertBindingStillCurrent: params.assertBindingStillCurrent,
      resolveValidatedBinding: params.resolveValidatedBinding,
      emitWriteUpdate: params.emitWriteUpdate,
      emitLibraryUpdate: () => params.rawHost.events.emit('post-exporter-library-updated'),
      now: params.now,
      accountScope: params.accountScope,
      quarantineId: params.quarantineId,
      confirmed: params.confirmed,
    });
  } finally {
    if (sandboxLocksAcquired) {
      params.sandbox.releaseLocksForOwner(ownerId);
    }
    params.releaseBatchOperation(q.batchId, ownerId);
  }
}

export { keepQuarantineLocalOnlyOp };

export interface CreatedLockedBatchControl {
  readonly ownerId: string;
  readonly controller: AbortController;
  pauseRequested: boolean;
  stopRequested: boolean;
}

export function createLockedRunningBatchHelper(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly options: SinglePageUpdateOptions;
  readonly previewBatch: WriteBatchRecord | null;
  readonly masterBaselineJson: string | null;
  readonly businessDateYmd: string;
  readonly parentGroupJobId?: string | null;
  readonly acquireBatchOperation: (batchId: string) => string;
  readonly releaseBatchOperation: (batchId: string, ownerId: string) => void;
  readonly updateStage: (
    t: WriteBatchTelemetry,
    st: WriteStageId,
    status: WriteStageStatus,
    detail: string,
    patch?: Partial<WriteBatchTelemetry>,
  ) => WriteBatchTelemetry;
  readonly now: () => number;
}): { readonly batch: WriteBatchRecord; readonly ctrl: CreatedLockedBatchControl } {
  const {
    writeStore,
    sandbox,
    accountScope,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    options,
    previewBatch,
    masterBaselineJson,
    businessDateYmd,
    acquireBatchOperation,
    releaseBatchOperation,
    updateStage,
    now,
  } = params;
  const filterScope = buildFilterScope(options);
  const nowMs = now();
  const initialTarget = buildInitialTargetDescriptorHelper(
    directory,
    page,
    masterSheetGid,
    subSheetGid,
  );

  const batch = writeStore.createBatch({
    accountScope,
    directoryId: directory.id,
    pageId: page.id,
    pageName: initialTarget.pageName,
    platform: page.platform,
    mode: 'single_page_update',
    status: 'running',
    currentStage: 'check_sheet',
    target: previewBatch?.target ?? initialTarget,
    bindingGuardJson: JSON.stringify(guard),
    filterScope,
    preview: previewBatch?.preview ?? null,
    telemetry: updateStage(
      createInitialWriteTelemetry(filterScope.isPartialScope, nowMs),
      'check_sheet',
      'running',
      `正在核对测试副本「${initialTarget.pageName}」目标表与列…`,
    ),
    masterBaselineJson,
    businessDateYmd,
    parentGroupJobId: params.parentGroupJobId ?? null,
    nowMs,
  });

  const ownerId = acquireBatchOperation(batch.id);
  const lockKeys = [
    `batch:${batch.id}`,
    `page:${page.id}`,
    `sheet:${page.subSheetSpreadsheetId}:${subSheetGid}`,
    `sheet:${directory.spreadsheetId}:${masterSheetGid}`,
  ];
  const lockRes = sandbox.tryAcquireLocks(lockKeys, ownerId, batch.id);
  if (!lockRes.ok) {
    releaseBatchOperation(batch.id, ownerId);
    writeStore.updateBatch(accountScope, batch.id, {
      status: 'failed',
      lastError: `存在同表/同专页并发写入（批次 ${lockRes.holderBatchId}），已拒绝重复提交`,
      finishedAtMs: now(),
    });
    throw new SandboxWriteDeniedError(
      'CONCURRENT_WRITE_LOCKED',
      '当前专页或目标工作表已有进行中的写入任务，请等待其完成后再试',
    );
  }

  return {
    batch,
    ctrl: {
      ownerId,
      controller: new AbortController(),
      pauseRequested: false,
      stopRequested: false,
    },
  };
}

export async function fetchCandidatesForUnlinkedPreviewHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly jobRunner?: PostExporterJobRunner;
  readonly fetchCandidatesHook?: Stage2ACandidateFetchHook;
  readonly page: LibraryPageRecord;
  readonly options: SinglePageUpdateOptions;
  readonly signal: AbortSignal;
  readonly nowMs: number;
}): Promise<{
  readonly posts: readonly UnifiedPostRecord[];
  readonly resolvedTargetOwnerId: string | null;
}> {
  let resolvedTargetOwnerId: string | null = null;
  if (params.fetchCandidatesHook) {
    const posts = await params.fetchCandidatesHook({
      page: params.page,
      options: params.options,
      signal: params.signal,
      reportProgress: () => {},
    });
    return { posts, resolvedTargetOwnerId };
  }
  const posts = await extractSinglePagePostsLive({
    rawHost: params.rawHost,
    jobRunner: params.jobRunner,
    page: params.page,
    options: params.options,
    signal: params.signal,
    nowMs: params.nowMs,
    onFound: () => {},
    onResolvedTargetOwnerId: (ownerId) => {
      resolvedTargetOwnerId = ownerId;
    },
  });
  return { posts, resolvedTargetOwnerId };
}

export function pauseBatchControlOp(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly emitWriteUpdate: () => void;
  readonly nowMs: number;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly ctrl: { pauseRequested: boolean } | undefined;
}): WriteBatchRecord {
  const { writeStore, emitWriteUpdate, nowMs, accountScope, batch, ctrl } = params;
  if (ctrl) ctrl.pauseRequested = true;
  const telemetry: WriteBatchTelemetry = {
    ...batch.telemetry,
    pauseRequested: true,
    waitingReason: '已请求软暂停：当前在途请求完成后将停止领取新工作',
  };
  const updated = writeStore.updateBatch(accountScope, batch.id, {
    telemetry,
    ...(ctrl ? {} : { status: 'paused' }),
    nowMs,
  });
  emitWriteUpdate();
  return updated ?? batch;
}

export function stopBatchControlOp(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly emitWriteUpdate: () => void;
  readonly nowMs: number;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly ctrl: { stopRequested: boolean; readonly controller: AbortController } | undefined;
}): WriteBatchRecord {
  const { writeStore, emitWriteUpdate, nowMs, accountScope, batch, ctrl } = params;
  if (ctrl) {
    ctrl.stopRequested = true;
    ctrl.controller.abort('USER_STOPPED');
  }
  writeStore.markStopRequested(accountScope, batch.id, nowMs);
  const updated = writeStore.updateBatch(accountScope, batch.id, {
    status: 'stopped',
    lastError: batch.lastError ?? '用户已手动停止，未决意图已保留待核对',
    finishedAtMs: nowMs,
    nowMs,
  });
  emitWriteUpdate();
  return updated ?? batch;
}

export async function enrichPostsForUnlinkedPreviewHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly rawPosts: readonly UnifiedPostRecord[];
  readonly options: SinglePageUpdateOptions;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly updateStage: (
    t: WriteBatchTelemetry,
    st: WriteStageId,
    status: WriteStageStatus,
    detail: string,
    patch?: Partial<WriteBatchTelemetry>,
  ) => WriteBatchTelemetry;
  readonly enrichHook?: Stage2AEnrichHook;
}): Promise<readonly UnifiedPostRecord[]> {
  const res = await runStage3Enrichment({
    rawHost: params.rawHost,
    rawPosts: params.rawPosts,
    options: params.options,
    skipEnrich: false,
    signal: params.signal,
    initialTelemetry: createInitialWriteTelemetry(true, params.now()),
    now: params.now,
    updateStage: params.updateStage,
    onTelemetry: () => {},
    ...(params.enrichHook ? { enrichHook: params.enrichHook } : {}),
  });
  return res.posts;
}
