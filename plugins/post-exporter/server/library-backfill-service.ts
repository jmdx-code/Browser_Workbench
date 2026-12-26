import { randomUUID } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { buildTargetedBackfillPlan } from './library-backfill-planner.js';
import { loadSparseBackfillSnapshot } from './library-backfill-reader.js';
import { runBackfillPipelineHelper } from './library-backfill-runner.js';
import {
  createInitialBackfillTelemetry,
  defaultSimulatedBackfillProviders,
  parseBackfillIntentPayload,
  parseStagedBackfillPlan,
  recomputeAndPersistBackfillBatchState,
  settleBackfillIntentsFromLiveSnapshot,
  type BackfillSimulatedProviders,
  type RuntimeBackfillControl,
} from './library-backfill-settle.js';
import {
  DEFAULT_BACKFILL_SERVICE_OPTIONS,
  type BackfillBatchSummary,
  type BackfillFieldGroup,
  type BackfillFieldItemDetail,
  type BackfillPreviewSummary,
  type BackfillRowOutcomeDetail,
  type BackfillServiceOptions,
} from './library-backfill-schema.js';
import {
  findInconsistentQuarantineTruncateIntentsForBatch,
  parseQuarantineTruncateIntentPayload,
  reconcileBackfillQuarantineIntentsFromSnapshot,
} from './library-quarantine-ops.js';
import type { PostLibraryBackfillStore } from './library-backfill-store.js';
import {
  AccountSheetsQuotaScheduler,
  BatchSheetsMetricsCollector,
} from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import type { LibrarySyncBindingGuard } from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
} from './library-write-helpers.js';
import {
  assertBindingStillCurrentHelper,
  resolveValidatedBindingHelper,
  updateStageInTelemetryHelper,
} from './library-write-preview.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  summarizeWriteIntents,
  type OversizeQuarantineRecord,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteIntentRecord,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { parseDiscreteRowSpec } from './row-spec-parser.js';

export type { BackfillSimulatedProviders } from './library-backfill-settle.js';

export interface BackfillReconcileOutcome {
  readonly batch: WriteBatchRecord;
  readonly settledCount: number;
  readonly remainingPendingCount: number;
  readonly unsubmittedChunks: number;
  readonly unsubmittedRows: number;
  readonly conflictCount: number;
}

export interface BackfillBatchDetailResponse {
  readonly batch: WriteBatchRecord;
  readonly rows: readonly BackfillRowOutcomeDetail[];
  readonly items: readonly BackfillFieldItemDetail[];
  readonly intents: readonly WriteIntentRecord[];
  readonly quarantine: readonly OversizeQuarantineRecord[];
}

export class PostLibraryBackfillService {
  private readonly activeControls = new Map<string, RuntimeBackfillControl>();
  private readonly activeBatchOwners = new Map<
    string,
    { readonly ownerId: string; readonly op: string }
  >();
  private readonly providers: BackfillSimulatedProviders;

  constructor(
    private readonly rawHost: PluginHostSdk,
    private readonly libraryStore: PostLibraryStore,
    private readonly writeStore: PostLibraryWriteStore,
    private readonly backfillStore: PostLibraryBackfillStore,
    private readonly sandbox: Stage2ASandboxGuard,
    private readonly metrics: LibraryRequestMetricsTracker,
    private readonly quotaScheduler: AccountSheetsQuotaScheduler,
    private readonly hooks?: {
      readonly providers?: BackfillSimulatedProviders;
      readonly nowProvider?: () => number;
      readonly chunkMaxCells?: number;
      readonly chunkMaxBytes?: number;
      readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
    },
  ) {
    this.providers = hooks?.providers ?? defaultSimulatedBackfillProviders();
  }

  private now(): number {
    return this.hooks?.nowProvider ? this.hooks.nowProvider() : Date.now();
  }

  private emitWriteUpdate(): void {
    this.rawHost.events.emit('post-exporter-write-updated');
  }

  private emitLibraryUpdate(): void {
    this.rawHost.events.emit('post-exporter-library-updated');
  }

  hasActiveExecution(): boolean {
    return this.activeControls.size > 0 || this.activeBatchOwners.size > 0;
  }

  private acquireBatchOperation(batchId: string, op: string): string {
    const existing = this.activeBatchOwners.get(batchId);
    if (existing || this.activeControls.has(batchId)) {
      throw new SandboxWriteDeniedError(
        'CONCURRENT_WRITE_LOCKED',
        `BACKFILL_CONCURRENT_RUNNING: 精准回填批次 ${batchId} 正在执行 ${existing?.op ?? 'running'}，禁止并发重入`,
      );
    }
    const ownerId = `bf_${op}_${batchId}_${randomUUID().slice(0, 8)}`;
    this.activeBatchOwners.set(batchId, { ownerId, op });
    return ownerId;
  }

  private releaseBatchOperation(batchId: string, ownerId: string): void {
    if (this.activeBatchOwners.get(batchId)?.ownerId === ownerId) {
      this.activeBatchOwners.delete(batchId);
    }
  }

  private updateStage(
    telemetry: WriteBatchTelemetry,
    stage: WriteStageId,
    status: WriteStageStatus,
    detail: string,
    patch?: Partial<WriteBatchTelemetry>,
  ): WriteBatchTelemetry {
    return updateStageInTelemetryHelper(telemetry, stage, status, detail, this.now(), patch);
  }

  private mustGetBatch(accountScope: string, batchId: string): WriteBatchRecord {
    const batch = this.writeStore.getBatch(accountScope, batchId);
    if (!batch) throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
    if (batch.mode !== 'targeted_backfill') {
      throw Error(`INVALID_BACKFILL_BATCH_MODE: 批次 ${batchId} 不是精准回填批次`);
    }
    return batch;
  }

  async previewTargetedBackfill(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly mode: 'selected' | 'spec';
    readonly selectedPostRowIds: readonly string[];
    readonly rowSpec: string;
    readonly fieldGroup: BackfillFieldGroup;
    readonly minLikesForAudio?: number;
    readonly serviceOptions?: Partial<BackfillServiceOptions>;
  }): Promise<{ readonly batch: WriteBatchRecord; readonly preview: BackfillPreviewSummary }> {
    const { directory, page, guard, masterSheetGid, subSheetGid } = resolveValidatedBindingHelper({
      libraryStore: this.libraryStore,
      sandbox: this.sandbox,
      accountScope: params.accountScope,
      pageId: params.pageId,
    });
    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);

    const minLikesForAudio = params.serviceOptions?.minLikesForAudio ?? params.minLikesForAudio;
    const serviceOptions: BackfillServiceOptions = {
      audioProvider:
        params.serviceOptions?.audioProvider ?? DEFAULT_BACKFILL_SERVICE_OPTIONS.audioProvider,
      translationProvider:
        params.serviceOptions?.translationProvider ??
        DEFAULT_BACKFILL_SERVICE_OPTIONS.translationProvider,
      ...(params.serviceOptions?.ocrProvider
        ? { ocrProvider: params.serviceOptions.ocrProvider }
        : {}),
      ...(minLikesForAudio !== undefined ? { minLikesForAudio } : {}),
      ...(params.serviceOptions?.aiStudioModelId?.trim()
        ? { aiStudioModelId: params.serviceOptions.aiStudioModelId.trim() }
        : {}),
      ...(params.serviceOptions?.aiStudioThinkingLevel
        ? { aiStudioThinkingLevel: params.serviceOptions.aiStudioThinkingLevel }
        : {}),
    };

    const pagePosts = this.libraryStore.getAllPostsForPage(params.accountScope, page.id);
    const localById = new Map(pagePosts.map((p) => [p.id, p]));

    let candidateRowNumbers: number[] = [];
    const resolveExactPostIds: string[] = [];
    if (params.mode === 'spec') {
      candidateRowNumbers = [...parseDiscreteRowSpec(params.rowSpec, 2).rowNumbers];
    } else {
      for (const id of [...new Set(params.selectedPostRowIds)]) {
        const hit = localById.get(id);
        if (hit && hit.identityKind === 'exact_id' && hit.postId.trim()) {
          if (hit.sheetRowNumber >= 2) candidateRowNumbers.push(hit.sheetRowNumber);
          resolveExactPostIds.push(hit.postId.trim());
        }
      }
    }

    const nowMs = this.now();
    const batchId = `wbatch_${nowMs.toString(36)}_${randomUUID().slice(0, 8)}`;
    const collector = new BatchSheetsMetricsCollector({
      accountScope: params.accountScope,
      batchId,
      phase: 'preview',
      initialStage: 'check_sheet',
    });
    const readHost = createMeteredReadHostForWrite(this.rawHost, this.metrics, {
      accountScope: params.accountScope,
      collector,
      quota: this.quotaScheduler,
      priority: 'high',
    });

    const snapshot = await collector.run(async () => {
      collector.setStage('check_sheet');
      return loadSparseBackfillSnapshot({
        host: readHost,
        spreadsheetId: page.subSheetSpreadsheetId,
        sheetGid: subSheetGid,
        platform: page.platform,
        candidateRowNumbers,
        ...(resolveExactPostIds.length > 0 ? { resolveExactPostIds } : {}),
      });
    });

    const snapMetrics = collector.snapshot();

    const activeGrant = this.sandbox.getActiveScopedGrant();
    const { preview, stagedPlan } = buildTargetedBackfillPlan({
      batchId,
      accountScope: params.accountScope,
      directory,
      page,
      masterSheetGid,
      pagePosts: activeGrant
        ? pagePosts.filter((p) =>
            this.sandbox.isPostIdAllowedForBackfillUnderGrant(
              page.subSheetSpreadsheetId,
              subSheetGid,
              p.postId,
            ),
          )
        : pagePosts,
      snapshot,
      mode: params.mode,
      selectedPostRowIds: params.selectedPostRowIds,
      rowSpec: params.rowSpec,
      fieldGroup: params.fieldGroup,
      serviceOptions,
      previewSheetsReadCount: snapMetrics.readCount,
      metricsSource: snapMetrics.metricsSource,
      nowMs,
    });

    let telemetry = createInitialBackfillTelemetry(nowMs);
    telemetry = this.updateStage(
      telemetry,
      'check_sheet',
      'done',
      `已稀疏核对子表「${snapshot.sheetTitle}」(gid=${snapshot.sheetGid})`,
      {
        plannedUpdateCells: preview.plannedCellCount,
        previewSheetsReadCount: snapMetrics.readCount,
        previewSheetsWriteCount: 0,
        sheetsReadCount: 0,
        sheetsWriteCount: 0,
        totalOperationReadCount: snapMetrics.readCount,
        totalOperationWriteCount: 0,
        metricsSource: snapMetrics.metricsSource,
        quotaWaitCount: snapMetrics.quotaWaitCount,
        quotaWaitMs: snapMetrics.quotaWaitMs,
        stageReadCounts: snapMetrics.stageReadCounts,
        stageWriteCounts: {},
      },
    );
    telemetry = this.updateStage(
      telemetry,
      'read_posts',
      preview.actionablePostCount > 0 ? 'done' : 'warn',
      preview.confirmationSummaryText,
      {
        foundPostsCount: preview.matchedCount,
        enrich: {
          translateDone: 0,
          translateTotal:
            preview.zhTranslateCount +
            (preview.ocrTranslateCount ?? 0) +
            preview.audioTranslateCount,
          ocrDone: 0,
          ocrTotal: preview.ocrExtractCount ?? 0,
          audioDone: 0,
          audioTotal: preview.audioTranscribeCount,
          waitingService: null,
          waitingSinceMs: null,
        },
      },
    );

    const initialSummary: BackfillBatchSummary = {
      mode: params.mode,
      fieldGroup: params.fieldGroup,
      serviceOptions,
      selectedCount: preview.selectedCount,
      matchedCount: preview.matchedCount,
      actionablePostCount: preview.actionablePostCount,
      audioProcessCount: preview.audioProcessCount,
      audioTranscribeCount: preview.audioTranscribeCount,
      audioTranslateCount: preview.audioTranslateCount,
      zhTranslateCount: preview.zhTranslateCount,
      ...(preview.ocrProcessCount !== undefined
        ? { ocrProcessCount: preview.ocrProcessCount }
        : {}),
      ...(preview.ocrExtractCount !== undefined
        ? { ocrExtractCount: preview.ocrExtractCount }
        : {}),
      ...(preview.ocrTranslateCount !== undefined
        ? { ocrTranslateCount: preview.ocrTranslateCount }
        : {}),
      ...(preview.skippedBelowMinLikesCount !== undefined
        ? { skippedBelowMinLikesCount: preview.skippedBelowMinLikesCount }
        : {}),
      plannedCellCount: preview.plannedCellCount,
      confirmedCellCount: 0,
      confirmedPostCount: 0,
      failedFieldCount: 0,
      conflictFieldCount: 0,
      quarantinedFieldCount: 0,
      skippedFieldCount: 0,
      pendingFieldCount: preview.plannedCellCount,
      unconfirmedFieldCount: 0,
      backfilledPostIds: [],
      serviceCalls: { audioTranscribe: 0, audioTranslate: 0, zhTranslate: 0 },
      confirmationSummaryText: preview.confirmationSummaryText,
    };

    const batch = this.writeStore.createBatch({
      id: batchId,
      accountScope: params.accountScope,
      directoryId: directory.id,
      pageId: page.id,
      pageName: preview.pageName,
      platform: page.platform,
      mode: 'targeted_backfill',
      status: 'previewed',
      currentStage: 'read_posts',
      masterStatus: 'skipped',
      target: preview.target,
      bindingGuardJson: JSON.stringify(guard),
      filterScope: {
        recentDays: null,
        maxCount: Math.max(1, preview.selectedCount),
        minLikes: 0,
        onlyReels: false,
        duplicatePolicy: 'skip',
        isPartialScope: true,
      },
      preview: null,
      telemetry,
      backfillSummary: initialSummary,
      previewOptionsFingerprint: preview.optionsFingerprint,
      previewExpiresAtMs: preview.previewExpiresAtMs,
      stagedPlanJson: JSON.stringify(stagedPlan),
      nowMs,
    });

    return { batch, preview };
  }

  async startTargetedBackfill(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly previewBatchId: string;
    readonly confirmSandboxTarget: boolean;
    readonly optionsFingerprint: string;
  }): Promise<WriteBatchRecord> {
    const started = await this.prepareAndStartInternal(params);
    return await started.done;
  }

  async startTargetedBackfillAsync(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly previewBatchId: string;
    readonly confirmSandboxTarget: boolean;
    readonly optionsFingerprint: string;
  }): Promise<WriteBatchRecord> {
    const started = await this.prepareAndStartInternal(params);
    void started.done.catch(() => {});
    return started.batch;
  }

  private async prepareAndStartInternal(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly previewBatchId: string;
    readonly confirmSandboxTarget: boolean;
    readonly optionsFingerprint: string;
  }): Promise<{ readonly batch: WriteBatchRecord; readonly done: Promise<WriteBatchRecord> }> {
    if (!params.confirmSandboxTarget) {
      throw Error('SANDBOX_CONFIRMATION_REQUIRED: 必须确认目标测试副本及回填范围后才可启动');
    }

    const { directory, page, guard, masterSheetGid, subSheetGid } = resolveValidatedBindingHelper({
      libraryStore: this.libraryStore,
      sandbox: this.sandbox,
      accountScope: params.accountScope,
      pageId: params.pageId,
    });
    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);

    const previewBatch = this.mustGetBatch(params.accountScope, params.previewBatchId);
    if (previewBatch.pageId !== page.id || previewBatch.directoryId !== directory.id) {
      throw Error('PREVIEW_PAGE_MISMATCH: 核对预览批次与当前专页不匹配，请重新核对');
    }

    const meta = this.writeStore.getBatchInternalMeta(params.accountScope, previewBatch.id);
    if (!meta) throw Error('PREVIEW_META_MISSING: 预览计划元数据缺失，请重新核对');
    if (previewBatch.status !== 'previewed' || meta.previewConsumedAtMs !== null) {
      throw Error('PREVIEW_ALREADY_CONSUMED: 该精准回填预览计划已被使用，禁止重复提交，请重新核对');
    }
    const nowMs = this.now();
    if (meta.previewExpiresAtMs !== null && nowMs > meta.previewExpiresAtMs) {
      throw Error('PREVIEW_EXPIRED: 预览计划已过期，请重新点击核对范围');
    }
    if (meta.previewOptionsFingerprint !== params.optionsFingerprint) {
      throw Error('PREVIEW_OPTIONS_CHANGED: 回填范围、字段或服务配置已变更，请重新核对');
    }

    const storedGuard = meta.bindingGuardJson
      ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
      : null;
    if (
      !storedGuard ||
      storedGuard.directoryId !== guard.directoryId ||
      storedGuard.bindingGeneration !== guard.bindingGeneration ||
      storedGuard.subBindingSignature !== guard.subBindingSignature ||
      storedGuard.subSheetSpreadsheetId !== guard.subSheetSpreadsheetId ||
      storedGuard.subSheetGid !== guard.subSheetGid ||
      directory.spreadsheetId !== previewBatch.target.masterSpreadsheetId ||
      masterSheetGid !== previewBatch.target.masterSheetGid
    ) {
      throw Error('BINDING_STALE_REBOUND: 专页子表绑定或代次在预览后已变化，请重新核对');
    }
    assertBindingStillCurrentHelper({
      libraryStore: this.libraryStore,
      sandbox: this.sandbox,
      accountScope: params.accountScope,
      guard: storedGuard,
    });

    const stagedPlan = parseStagedBackfillPlan(meta.stagedPlanJson);
    if (!stagedPlan || stagedPlan.targets.length === 0) {
      throw Error('BACKFILL_NO_ACTIONABLE_TARGETS: 当前预览无任何可补齐的空白单元格，禁止启动');
    }

    const ownerId = this.acquireBatchOperation(previewBatch.id, 'start');
    const lockRes = this.sandbox.tryAcquireLocks(
      [
        `batch:${previewBatch.id}`,
        `page:${page.id}`,
        `sheet:${page.subSheetSpreadsheetId}:${subSheetGid}`,
      ],
      ownerId,
      previewBatch.id,
    );
    if (!lockRes.ok) {
      this.releaseBatchOperation(previewBatch.id, ownerId);
      throw new SandboxWriteDeniedError(
        'CONCURRENT_WRITE_LOCKED',
        `该专页或子表已有执行中的写入任务 (${lockRes.holderBatchId})，请等待其结束后再启动`,
      );
    }

    if (!this.writeStore.tryConsumePreviewBatch(params.accountScope, previewBatch.id, nowMs)) {
      this.sandbox.releaseLocksForOwner(ownerId);
      this.releaseBatchOperation(previewBatch.id, ownerId);
      throw Error('PREVIEW_ALREADY_CONSUMED: 该预览计划已被并发消费，请重新核对');
    }

    this.backfillStore.saveTargetPlanAndInitialResults({
      batchId: previewBatch.id,
      accountScope: params.accountScope,
      pageId: page.id,
      targets: stagedPlan.targets,
      nowMs,
    });

    const ctrl: RuntimeBackfillControl = {
      ownerId,
      controller: new AbortController(),
      pauseRequested: false,
      stopRequested: false,
    };
    this.activeControls.set(previewBatch.id, ctrl);

    const runningTelemetry = this.updateStage(
      previewBatch.telemetry,
      'enrich',
      'running',
      `已锁定 ${stagedPlan.actionablePostCount} 条贴文 / ${stagedPlan.plannedCellCount} 个空白格，开始生成内容`,
      { pauseRequested: false, waitingReason: null, waitingSinceMs: null, nextRetryAtMs: null },
    );

    const runningBatch =
      this.writeStore.updateBatch(params.accountScope, previewBatch.id, {
        status: 'running',
        currentStage: 'enrich',
        subsheetStatus: 'pending',
        masterStatus: 'skipped',
        telemetry: runningTelemetry,
        newlyAddedPostIds: [],
        lastError: null,
        nowMs,
      }) ?? this.mustGetBatch(params.accountScope, previewBatch.id);
    this.emitWriteUpdate();

    const done = runBackfillPipelineHelper({
      rawHost: this.rawHost,
      libraryStore: this.libraryStore,
      writeStore: this.writeStore,
      backfillStore: this.backfillStore,
      sandbox: this.sandbox,
      metrics: this.metrics,
      quotaScheduler: this.quotaScheduler,
      providers: this.providers,
      accountScope: params.accountScope,
      batchId: previewBatch.id,
      directory,
      page,
      guard: storedGuard,
      masterSheetGid,
      subSheetGid,
      stagedPlan,
      ctrl,
      isResume: false,
      now: () => this.now(),
      ...(this.hooks?.chunkMaxCells !== undefined
        ? { chunkMaxCells: this.hooks.chunkMaxCells }
        : {}),
      ...(this.hooks?.chunkMaxBytes !== undefined
        ? { chunkMaxBytes: this.hooks.chunkMaxBytes }
        : {}),
      ...(this.hooks?.rateLimitBackoffMs
        ? { rateLimitBackoffMs: this.hooks.rateLimitBackoffMs }
        : {}),
      emitWriteUpdate: () => this.emitWriteUpdate(),
      emitLibraryUpdate: () => this.emitLibraryUpdate(),
    }).finally(() => {
      this.activeControls.delete(previewBatch.id);
      this.sandbox.releaseLocksForOwner(ownerId);
      this.releaseBatchOperation(previewBatch.id, ownerId);
    });

    return { batch: runningBatch, done };
  }

  pauseBatch(accountScope: string, batchId: string): WriteBatchRecord {
    const batch = this.mustGetBatch(accountScope, batchId);
    const ctrl = this.activeControls.get(batchId);
    if (ctrl) {
      ctrl.pauseRequested = true;
      ctrl.controller.abort('USER_PAUSED');
      const updated =
        this.writeStore.updateBatch(accountScope, batchId, {
          telemetry: {
            ...batch.telemetry,
            pauseRequested: true,
            waitingReason: '收到暂停请求：在途写片核对完成后停止派发新工作',
            waitingSinceMs: this.now(),
            nextRetryAtMs: null,
          },
          nowMs: this.now(),
        }) ?? batch;
      this.emitWriteUpdate();
      return updated;
    }
    if (batch.status === 'running') {
      const updated =
        this.writeStore.updateBatch(accountScope, batchId, {
          status: 'paused',
          telemetry: { ...batch.telemetry, pauseRequested: true, nextRetryAtMs: null },
          nowMs: this.now(),
        }) ?? batch;
      this.emitWriteUpdate();
      return updated;
    }
    return batch;
  }

  stopBatch(accountScope: string, batchId: string): WriteBatchRecord {
    const batch = this.mustGetBatch(accountScope, batchId);
    if (batch.status === 'previewed' || batch.status === 'completed') {
      return batch;
    }
    const nowMs = this.now();
    // Persist stop intent immediately in SQLite so concurrent resume or reconcile can never undo stop!
    const marked = this.writeStore.markStopRequested(accountScope, batchId, nowMs) ?? batch;
    const ctrl = this.activeControls.get(batchId);
    if (ctrl) {
      ctrl.stopRequested = true;
      ctrl.controller.abort('USER_STOPPED');
      const updated =
        this.writeStore.updateBatch(accountScope, batchId, {
          stopRequestedAtMs: marked.stopRequestedAtMs ?? nowMs,
          telemetry: {
            ...marked.telemetry,
            pauseRequested: false,
            waitingReason: '收到停止请求：停止派发新任务并核对已发分片',
            waitingSinceMs: nowMs,
            nextRetryAtMs: null,
          },
          nowMs,
        }) ?? marked;
      this.emitWriteUpdate();
      return updated;
    }
    const hasUnsettled = this.writeStore
      .listBatchIntents(accountScope, batchId)
      .some(
        (it) =>
          it.status === 'submitting' ||
          it.status === 'submitted_unknown' ||
          it.status === 'pending_review',
      );
    const updated =
      this.writeStore.updateBatch(accountScope, batchId, {
        status: hasUnsettled ? 'pending_review' : 'stopped',
        stopRequestedAtMs: marked.stopRequestedAtMs ?? nowMs,
        telemetry: {
          ...marked.telemetry,
          pauseRequested: false,
          unsubmittedChunks: 0,
          unsubmittedRows: 0,
          waitingReason: hasUnsettled ? '已手动停止：请先只读核对在途分片（不可续跑）' : null,
          waitingSinceMs: hasUnsettled ? nowMs : null,
          nextRetryAtMs: null,
        },
        finishedAtMs: hasUnsettled ? marked.finishedAtMs : nowMs,
        nowMs,
      }) ?? marked;
    this.emitWriteUpdate();
    return updated;
  }

  getBatchDetail(accountScope: string, batchId: string): BackfillBatchDetailResponse {
    const batch = this.mustGetBatch(accountScope, batchId);
    const meta = this.writeStore.getBatchInternalMeta(accountScope, batchId);
    const stagedPlan = parseStagedBackfillPlan(meta?.stagedPlanJson ?? null);
    const items = this.backfillStore.listCombinedItems(accountScope, batchId);
    const rows = this.backfillStore.buildPerRowOutcomeDetails({
      accountScope,
      batchId,
      previewRows: stagedPlan?.previewRows ?? [],
    });
    const intents = this.writeStore.listBatchIntents(accountScope, batchId);
    const quarantine = this.writeStore.listQuarantine(accountScope, { batchId });
    return { batch, rows, items, intents, quarantine };
  }

  async reconcileBatch(accountScope: string, batchId: string): Promise<BackfillReconcileOutcome> {
    const ownerId = this.acquireBatchOperation(batchId, 'reconcile');
    try {
      const batch = this.mustGetBatch(accountScope, batchId);
      if (batch.status === 'previewed') {
        throw Error(
          'CANNOT_RECONCILE_PREVIEW_ONLY: 仅预览尚未启动的批次不得核对，请先确认启动或重新核对范围',
        );
      }
      const meta = this.writeStore.getBatchInternalMeta(accountScope, batchId);
      const stagedPlan = parseStagedBackfillPlan(meta?.stagedPlanJson ?? null);
      if (!stagedPlan) {
        throw Error('BACKFILL_PLAN_MISSING: 缺少精准回填计划元数据，无法核对');
      }
      const storedGuard = meta?.bindingGuardJson
        ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
        : null;
      const earlyPage = this.libraryStore.getPage(accountScope, batch.pageId);
      const earlyDirectory = this.libraryStore.getDirectory(accountScope, batch.directoryId);
      const isStopped = Boolean(
        (batch.stopRequestedAtMs !== null && batch.stopRequestedAtMs !== undefined) ||
        batch.status === 'stopped',
      );

      await assertLiveAuthorizedAccountMatches(this.rawHost, accountScope);

      const baseReadCount = batch.telemetry.sheetsReadCount;
      const baseWriteCount = batch.telemetry.sheetsWriteCount;
      const collector = new BatchSheetsMetricsCollector({
        accountScope,
        batchId,
        phase: 'reconcile',
        initialStage: 'verify',
      });

      const verifyReadHost = createMeteredReadHostForWrite(this.rawHost, this.metrics, {
        accountScope,
        collector,
        quota: this.quotaScheduler,
        priority: 'high',
        signal: null,
      });

      const unsettled = this.writeStore
        .listBatchIntents(accountScope, batchId)
        .filter(
          (it) =>
            it.status === 'submitting' ||
            it.status === 'submitted_unknown' ||
            it.status === 'pending_review',
        );
      const unsettledSubsheet = unsettled.filter((it) => it.targetKind === 'subsheet_update');
      const inconsistentQIntents = findInconsistentQuarantineTruncateIntentsForBatch({
        libraryStore: this.libraryStore,
        writeStore: this.writeStore,
        backfillStore: this.backfillStore,
        accountScope,
        batch,
      });
      const unsettledQMap = new Map<string, WriteIntentRecord>();
      for (const it of unsettled) {
        if (it.targetKind === 'quarantine_truncate') unsettledQMap.set(it.id, it);
      }
      for (const it of inconsistentQIntents) {
        unsettledQMap.set(it.id, it);
      }
      const unsettledQuarantine = [...unsettledQMap.values()];

      let settledCount = 0;
      let confirmedAnyMirror = false;
      if (unsettledSubsheet.length > 0 || unsettledQuarantine.length > 0) {
        const earlyBindingDrifted = Boolean(
          storedGuard &&
          (!earlyPage ||
            !earlyDirectory ||
            earlyDirectory.accountScope !== storedGuard.accountScope ||
            earlyDirectory.id !== storedGuard.directoryId ||
            earlyDirectory.spreadsheetId !== batch.target.masterSpreadsheetId ||
            earlyDirectory.sheetGid !== batch.target.masterSheetGid ||
            earlyPage.bindingGeneration !== storedGuard.bindingGeneration ||
            earlyPage.subBindingSignature !== storedGuard.subBindingSignature ||
            earlyPage.subSheetSpreadsheetId !== batch.target.subSpreadsheetId ||
            earlyPage.subSheetGid !== batch.target.subSheetGid),
        );

        let liveSnapshot = null;
        if (!earlyBindingDrifted) {
          const rowsToRead = new Set<number>();
          for (const intent of unsettledSubsheet) {
            const payload = parseBackfillIntentPayload(intent.payloadJson);
            if (payload) for (const c of payload.cells) rowsToRead.add(c.sheetRowNumber);
          }
          for (const intent of unsettledQuarantine) {
            const payload = parseQuarantineTruncateIntentPayload(intent.payloadJson);
            if (payload) rowsToRead.add(payload.sheetRowNumber);
          }

          liveSnapshot = await collector.run(async () => {
            collector.setStage('verify');
            return loadSparseBackfillSnapshot({
              host: verifyReadHost,
              spreadsheetId: batch.target.subSpreadsheetId,
              sheetGid: batch.target.subSheetGid,
              platform: batch.platform,
              candidateRowNumbers: [...rowsToRead],
            });
          });
        }

        // GROUP B: ALWAYS re-read fresh page & directory AFTER the final async read and BEFORE
        // confirming or projecting to the local mirror, checking against the ORIGINAL stored guard!
        const postReadPage = this.libraryStore.getPage(accountScope, batch.pageId);
        const postReadDirectory = this.libraryStore.getDirectory(accountScope, batch.directoryId);

        if (unsettledSubsheet.length > 0) {
          const outcome = settleBackfillIntentsFromLiveSnapshot({
            writeStore: this.writeStore,
            backfillStore: this.backfillStore,
            accountScope,
            batch,
            stagedPlan,
            directory: postReadDirectory,
            page: postReadPage,
            bindingGuard: storedGuard,
            intents: unsettledSubsheet,
            liveSnapshot,
            revertBlankToPlanned: !isStopped,
            isStopped,
            now: () => this.now(),
          });
          settledCount += outcome.settledIntentCount;
          if (outcome.confirmedCellCount > 0) confirmedAnyMirror = true;
        }

        if (unsettledQuarantine.length > 0) {
          const qOutcome = reconcileBackfillQuarantineIntentsFromSnapshot({
            libraryStore: this.libraryStore,
            writeStore: this.writeStore,
            backfillStore: this.backfillStore,
            accountScope,
            batch,
            storedGuard,
            intents: unsettledQuarantine,
            liveSnapshot,
            isStopped,
            now: () => this.now(),
          });
          settledCount += qOutcome.settledCount;
          if (qOutcome.confirmedCellCount > 0) confirmedAnyMirror = true;
        }
      }

      const updatedBatch = recomputeAndPersistBackfillBatchState({
        writeStore: this.writeStore,
        backfillStore: this.backfillStore,
        accountScope,
        batchId,
        stagedPlan,
        collector,
        baseReadCount,
        baseWriteCount,
        serviceCalls: batch.backfillSummary?.serviceCalls ?? {
          audioTranscribe: 0,
          audioTranslate: 0,
          zhTranslate: 0,
        },
        ctrl: null,
        lastErrorOverride: undefined,
        now: () => this.now(),
      });
      this.emitWriteUpdate();
      if (settledCount > 0 || confirmedAnyMirror) this.emitLibraryUpdate();

      const ledger = summarizeWriteIntents(this.writeStore.listBatchIntents(accountScope, batchId));
      return {
        batch: updatedBatch,
        settledCount,
        remainingPendingCount: ledger.subUnconfirmed,
        unsubmittedChunks: updatedBatch.telemetry.unsubmittedChunks,
        unsubmittedRows: updatedBatch.telemetry.unsubmittedRows,
        conflictCount: updatedBatch.telemetry.conflictCount,
      };
    } finally {
      this.releaseBatchOperation(batchId, ownerId);
    }
  }

  async resumeBatch(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly confirmResume: boolean;
  }): Promise<WriteBatchRecord> {
    if (!params.confirmResume) {
      throw Error('RESUME_CONFIRMATION_REQUIRED: 续跑精准回填前必须显式确认');
    }
    const existing = this.mustGetBatch(params.accountScope, params.batchId);
    if (existing.status === 'previewed') {
      throw Error('CANNOT_RESUME_PREVIEW_ONLY: 尚未确认执行的预览批次请通过启动接口执行');
    }
    if (
      existing.status === 'stopped' ||
      (existing.stopRequestedAtMs !== null && existing.stopRequestedAtMs !== undefined)
    ) {
      throw Error('CANNOT_RESUME_STOPPED_BATCH: 已手动停止的批次禁止直接续跑，请重新核对预览');
    }

    // Acquire operation lock and register activeControl SYNCHRONOUSLY BEFORE any await so concurrent
    // stopBatch or dual-window resume cannot slip through the async auth window!
    const ownerId = this.acquireBatchOperation(existing.id, 'resume');
    const ctrl: RuntimeBackfillControl = {
      ownerId,
      controller: new AbortController(),
      pauseRequested: false,
      stopRequested: false,
    };
    this.activeControls.set(existing.id, ctrl);
    let sandboxLocksAcquired = false;

    try {
      const { directory, page, guard, masterSheetGid, subSheetGid } = resolveValidatedBindingHelper(
        {
          libraryStore: this.libraryStore,
          sandbox: this.sandbox,
          accountScope: params.accountScope,
          pageId: existing.pageId,
        },
      );
      await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);

      // Re-check stop intent & latest SQLite state AFTER async auth!
      const latestAfterAuth = this.mustGetBatch(params.accountScope, existing.id);
      if (
        ctrl.stopRequested ||
        ctrl.controller.signal.aborted ||
        latestAfterAuth.status === 'stopped' ||
        (latestAfterAuth.stopRequestedAtMs !== null &&
          latestAfterAuth.stopRequestedAtMs !== undefined)
      ) {
        const stoppedHasUnsettled = this.writeStore
          .listBatchIntents(params.accountScope, existing.id)
          .some(
            (it) =>
              it.status === 'submitting' ||
              it.status === 'submitted_unknown' ||
              it.status === 'pending_review',
          );
        if (!stoppedHasUnsettled && latestAfterAuth.status !== 'stopped') {
          this.writeStore.updateBatch(params.accountScope, existing.id, {
            status: 'stopped',
            stopRequestedAtMs: latestAfterAuth.stopRequestedAtMs ?? this.now(),
            telemetry: {
              ...latestAfterAuth.telemetry,
              pauseRequested: false,
              unsubmittedChunks: 0,
              unsubmittedRows: 0,
              waitingReason: null,
              waitingSinceMs: null,
              nextRetryAtMs: null,
            },
            finishedAtMs: latestAfterAuth.finishedAtMs ?? this.now(),
            nowMs: this.now(),
          });
          this.emitWriteUpdate();
        }
        throw Error(
          'CANNOT_RESUME_STOPPED_BATCH: 续跑等待授权期间已收到停止指令，已拒绝续跑旧批次',
        );
      }

      const meta = this.writeStore.getBatchInternalMeta(params.accountScope, existing.id);
      const stagedPlan = parseStagedBackfillPlan(meta?.stagedPlanJson ?? null);
      if (!stagedPlan) {
        throw Error('BACKFILL_PLAN_MISSING: 缺少精准回填计划元数据，无法续跑');
      }
      const storedGuard = meta?.bindingGuardJson
        ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
        : null;
      if (
        !storedGuard ||
        storedGuard.directoryId !== guard.directoryId ||
        storedGuard.bindingGeneration !== guard.bindingGeneration ||
        storedGuard.subBindingSignature !== guard.subBindingSignature ||
        storedGuard.subSheetSpreadsheetId !== guard.subSheetSpreadsheetId ||
        storedGuard.subSheetGid !== guard.subSheetGid ||
        directory.spreadsheetId !== existing.target.masterSpreadsheetId ||
        masterSheetGid !== existing.target.masterSheetGid
      ) {
        throw Error('BINDING_STALE_REBOUND: 专页子表绑定或代次已变化，拒绝续跑旧批次');
      }
      assertBindingStillCurrentHelper({
        libraryStore: this.libraryStore,
        sandbox: this.sandbox,
        accountScope: params.accountScope,
        guard: storedGuard,
      });

      const resumeLedger = summarizeWriteIntents(
        this.writeStore.listBatchIntents(params.accountScope, existing.id),
      );
      if (resumeLedger.subUnconfirmed > 0) {
        throw Error(
          'UNCONFIRMED_INTENT_RECONCILE_FIRST: 当前批次尚有未确认的写入意图，请先执行只读核对（禁止跳过核对直接续跑）',
        );
      }

      const lockRes = this.sandbox.tryAcquireLocks(
        [
          `batch:${existing.id}`,
          `page:${page.id}`,
          `sheet:${page.subSheetSpreadsheetId}:${subSheetGid}`,
        ],
        ownerId,
        existing.id,
      );
      if (!lockRes.ok) {
        throw new SandboxWriteDeniedError(
          'CONCURRENT_WRITE_LOCKED',
          `该专页或子表已有执行中的任务 (${lockRes.holderBatchId})，禁止并发续跑`,
        );
      }
      sandboxLocksAcquired = true;

      // Conditional atomic DB claim: fails if stop_requested_at_ms IS NOT NULL or status changed!
      if (!this.writeStore.tryClaimBatchForResume(params.accountScope, existing.id, this.now())) {
        throw Error('CANNOT_RESUME_STOPPED_BATCH: 批次已被停止或状态已变化，无法原子领取续跑权');
      }

      this.writeStore.updateBatch(params.accountScope, existing.id, {
        status: 'running',
        telemetry: {
          ...latestAfterAuth.telemetry,
          pauseRequested: false,
          waitingReason: null,
          waitingSinceMs: null,
          nextRetryAtMs: null,
        },
        lastError: null,
        nowMs: this.now(),
      });
      this.emitWriteUpdate();

      return await runBackfillPipelineHelper({
        rawHost: this.rawHost,
        libraryStore: this.libraryStore,
        writeStore: this.writeStore,
        backfillStore: this.backfillStore,
        sandbox: this.sandbox,
        metrics: this.metrics,
        quotaScheduler: this.quotaScheduler,
        providers: this.providers,
        accountScope: params.accountScope,
        batchId: existing.id,
        directory,
        page,
        guard: storedGuard,
        masterSheetGid,
        subSheetGid,
        stagedPlan,
        ctrl,
        isResume: true,
        now: () => this.now(),
        ...(this.hooks?.chunkMaxCells !== undefined
          ? { chunkMaxCells: this.hooks.chunkMaxCells }
          : {}),
        ...(this.hooks?.chunkMaxBytes !== undefined
          ? { chunkMaxBytes: this.hooks.chunkMaxBytes }
          : {}),
        ...(this.hooks?.rateLimitBackoffMs
          ? { rateLimitBackoffMs: this.hooks.rateLimitBackoffMs }
          : {}),
        emitWriteUpdate: () => this.emitWriteUpdate(),
        emitLibraryUpdate: () => this.emitLibraryUpdate(),
      });
    } finally {
      if (this.activeControls.get(existing.id)?.ownerId === ownerId) {
        this.activeControls.delete(existing.id);
      }
      if (sandboxLocksAcquired) {
        this.sandbox.releaseLocksForOwner(ownerId);
      }
      this.releaseBatchOperation(existing.id, ownerId);
    }
  }
}
