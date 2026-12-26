import { randomUUID } from 'node:crypto';
import {
  isAbortedBeforeSendError,
  type PluginHostSdk,
  type UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import { partitionFacebookProfileCandidates } from '../shared/fb-page-attribution.js';
import type { PostExporterJobRunner } from './job-runner.js';
import {
  buildPausedOrRevokedStageAPatchHelper,
  type StageACompletedAfterLocksHook,
} from './library-stage-ab-orchestrator.js';
import {
  AccountSheetsQuotaScheduler,
  BatchSheetsMetricsCollector,
  SheetsQuotaAbortedError,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  createLockedRunningBatchHelper,
  enrichPostsForUnlinkedPreviewHelper,
  fetchCandidatesForUnlinkedPreviewHelper,
  keepQuarantineLocalOnlyOp,
  pauseBatchControlOp,
  runLockedTruncatedQuarantineWriteHelper,
  stopBatchControlOp,
} from './library-write-unlinked-ops.js';
import {
  assertBatchOwnershipForWriteAction,
  assertLiveAuthorizedAccountMatches,
  buildFilterScope,
  createMeteredReadHostForWrite,
  executeMasterSheetWriteback,
  executeTargetedCellsTestWriteHelper,
  extractSinglePagePostsLive,
  formatTodayYmd,
  verifySubSheetIntentsAgainstSnapshot,
  type Stage2ACandidateFetchHook,
  type Stage2AEnrichHook,
} from './library-write-helpers.js';
export type { Stage2ACandidateFetchHook, Stage2AEnrichHook };
import {
  buildPreviewPlanManifest,
  captureMasterRowBaseline,
  loadStrictSubSheetFullSnapshot,
  planSinglePageSubSheetWrite,
  verifyPreCommitSnapshot,
  type StrictSubSheetSnapshot,
  type TargetedCellWriteRequestItem,
} from './library-write-planner.js';
import {
  acknowledgeZeroWriteFailedBatchHelper,
  arePreviewPlanManifestsEqual,
  assertBindingStillCurrentHelper,
  buildMasterOutcomeBatchPatch,
  buildTargetDescriptorHelper,
  buildZeroAppendConflictBlockedPatch,
  computeSubSheetSnapshotFingerprint,
  finalizePausedOrStoppedHelper,
  persistOversizeQuarantineForBatchHelper,
  previewSinglePageUpdateHelper,
  resolveValidatedBindingHelper,
  updateStageInTelemetryHelper,
  validateAndConsumePreviewForStartHelper,
} from './library-write-preview.js';
import {
  reconcileBatchHelper,
  resumeRemainingChunksHelper,
  retryMasterOnlyHelper,
  type ReconcileBatchOutcome,
} from './library-write-reconciler.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  SinglePageUpdateOptionsSchema,
  createInitialWriteTelemetry,
  summarizeWriteIntents,
  type MasterRowBaseline,
  type OversizeQuarantineRecord,
  type PreviewPlanManifest,
  type SinglePageUpdateOptions,
  type SinglePageWritePreviewSummary,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteConflictItem,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import {
  createAndSubmitSubSheetIntents,
  runStage3Enrichment,
} from './library-write-stage-runner.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

interface RuntimeBatchControl {
  readonly ownerId: string;
  readonly controller: AbortController;
  pauseRequested: boolean;
  stopRequested: boolean;
}

type BatchOperationKind = 'start' | 'reconcile' | 'retry_master' | 'resume' | 'quarantine';

export class PostLibraryWriteService {
  private readonly activeControls = new Map<string, RuntimeBatchControl>();
  private readonly activeBatchPromises = new Map<string, Promise<WriteBatchRecord>>();
  private readonly activeBatchOwners = new Map<
    string,
    { readonly ownerId: string; readonly op: BatchOperationKind }
  >();

  private acquireBatchOperation(batchId: string, op: BatchOperationKind): string {
    const existing = this.activeBatchOwners.get(batchId);
    if (existing || this.activeControls.has(batchId)) {
      const prefixes: Record<BatchOperationKind, string> = {
        reconcile: 'RECONCILE_CONCURRENT_RUNNING',
        retry_master: 'RETRY_CONCURRENT_RUNNING',
        resume: 'RESUME_CONCURRENT_RUNNING',
        quarantine: 'QUARANTINE_CONCURRENT_RUNNING',
        start: 'BATCH_CONCURRENT_RUNNING',
      };
      throw new SandboxWriteDeniedError(
        'CONCURRENT_WRITE_LOCKED',
        `${prefixes[op]}: 批次 ${batchId} 正在执行 ${existing?.op ?? 'running'}，禁止并发重入`,
      );
    }
    const ownerId = `op_${op}_${batchId}_${randomUUID().slice(0, 8)}`;
    this.activeBatchOwners.set(batchId, { ownerId, op });
    return ownerId;
  }

  private releaseBatchOperation(batchId: string, ownerId: string): void {
    if (this.activeBatchOwners.get(batchId)?.ownerId === ownerId) {
      this.activeBatchOwners.delete(batchId);
    }
  }

  private readonly quotaScheduler: AccountSheetsQuotaScheduler;

  constructor(
    private readonly rawHost: PluginHostSdk,
    private readonly libraryStore: PostLibraryStore,
    private readonly writeStore: PostLibraryWriteStore,
    private readonly sandbox: Stage2ASandboxGuard,
    private readonly syncService: PostLibrarySyncService,
    private readonly metrics: LibraryRequestMetricsTracker,
    private readonly jobRunner?: PostExporterJobRunner,
    private readonly hooks?: {
      readonly fetchCandidates?: Stage2ACandidateFetchHook;
      readonly enrichPosts?: Stage2AEnrichHook;
      readonly todayYmdProvider?: () => string;
      readonly nowProvider?: () => number;
      readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
      readonly quotaScheduler?: AccountSheetsQuotaScheduler;
      readonly onStageAAfterLocksReleased?: StageACompletedAfterLocksHook;
    },
  ) {
    // Use real wall-clock time by default so tests freezing business `nowProvider` never freeze real quota windows.
    this.quotaScheduler = hooks?.quotaScheduler ?? new AccountSheetsQuotaScheduler();
  }

  private now(): number {
    return this.hooks?.nowProvider ? this.hooks.nowProvider() : Date.now();
  }

  private todayYmd(): string {
    return this.hooks?.todayYmdProvider
      ? this.hooks.todayYmdProvider()
      : formatTodayYmd(this.now());
  }

  private emitWriteUpdate(): void {
    this.rawHost.events.emit('post-exporter-write-updated');
  }

  hasActiveExecution(): boolean {
    return this.activeControls.size > 0 || this.activeBatchOwners.size > 0;
  }

  getQuotaScheduler(): AccountSheetsQuotaScheduler {
    return this.quotaScheduler;
  }

  getMetricsTracker(): LibraryRequestMetricsTracker {
    return this.metrics;
  }

  waitForBatchSettled(batchId: string): Promise<WriteBatchRecord | null> {
    return this.activeBatchPromises.get(batchId) ?? Promise.resolve(null);
  }

  private resolveValidatedBinding(accountScope: string, pageId: string) {
    return resolveValidatedBindingHelper({
      libraryStore: this.libraryStore,
      sandbox: this.sandbox,
      accountScope,
      pageId,
    });
  }
  private assertBindingStillCurrent(accountScope: string, guard: LibrarySyncBindingGuard): void {
    assertBindingStillCurrentHelper({
      libraryStore: this.libraryStore,
      sandbox: this.sandbox,
      accountScope,
      guard,
    });
  }
  private updateStageInTelemetry(
    t: WriteBatchTelemetry,
    st: WriteStageId,
    status: WriteStageStatus,
    detail: string,
    patch?: Partial<WriteBatchTelemetry>,
  ): WriteBatchTelemetry {
    return updateStageInTelemetryHelper(t, st, status, detail, this.now(), patch);
  }

  /** Read-only preview; when `preparePlan` is true, fetches/enriches before first write. */
  async previewSinglePageUpdate(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly options?: Partial<SinglePageUpdateOptions>;
    readonly candidatePosts?: readonly UnifiedPostRecord[];
    readonly preparePlan?: boolean;
    readonly parentGroupJobId?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly batch: WriteBatchRecord;
    readonly preview: SinglePageWritePreviewSummary;
  }> {
    const { directory, page, guard, masterSheetGid, subSheetGid } = this.resolveValidatedBinding(
      params.accountScope,
      params.pageId,
    );
    this.sandbox.assertOptionsAllowedForActiveGrant(
      SinglePageUpdateOptionsSchema.parse(params.options ?? {}),
    );
    return previewSinglePageUpdateHelper({
      rawHost: this.rawHost,
      writeStore: this.writeStore,
      metrics: this.metrics,
      quota: this.quotaScheduler,
      ...(this.jobRunner ? { jobRunner: this.jobRunner } : {}),
      ...(this.hooks ? { hooks: this.hooks } : {}),
      accountScope: params.accountScope,
      directory,
      page,
      guard,
      masterSheetGid,
      subSheetGid,
      ...(params.options ? { rawOptions: params.options } : {}),
      ...(params.candidatePosts !== undefined ? { candidatePosts: params.candidatePosts } : {}),
      ...(params.preparePlan !== undefined ? { preparePlan: params.preparePlan } : {}),
      ...(params.parentGroupJobId ? { parentGroupJobId: params.parentGroupJobId } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      buildTargetDescriptor: buildTargetDescriptorHelper,
      updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
      onEmit: () => this.emitWriteUpdate(),
      now: () => this.now(),
      todayYmd: () => this.todayYmd(),
    });
  }

  /** Fetches candidates for an unlinked auto-create preview using the exact same hooks/live adapter path. */
  async fetchCandidatesForUnlinkedPreview(params: {
    readonly page: LibraryPageRecord;
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly posts: readonly UnifiedPostRecord[];
    readonly resolvedTargetOwnerId: string | null;
  }> {
    return fetchCandidatesForUnlinkedPreviewHelper({
      rawHost: this.rawHost,
      ...(this.jobRunner ? { jobRunner: this.jobRunner } : {}),
      ...(this.hooks?.fetchCandidates ? { fetchCandidatesHook: this.hooks.fetchCandidates } : {}),
      page: params.page,
      options: params.options,
      signal: params.signal,
      nowMs: this.now(),
    });
  }

  async enrichPostsForUnlinkedPreview(params: {
    readonly posts: readonly UnifiedPostRecord[];
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
  }): Promise<readonly UnifiedPostRecord[]> {
    return enrichPostsForUnlinkedPreviewHelper({
      rawHost: this.rawHost,
      rawPosts: params.posts,
      options: params.options,
      signal: params.signal,
      now: () => this.now(),
      updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
      ...(this.hooks?.enrichPosts ? { enrichHook: this.hooks.enrichPosts } : {}),
    });
  }

  private createLockedRunningBatch(
    params: Omit<
      Parameters<typeof createLockedRunningBatchHelper>[0],
      | 'writeStore'
      | 'sandbox'
      | 'acquireBatchOperation'
      | 'releaseBatchOperation'
      | 'updateStage'
      | 'now'
    >,
  ) {
    const res = createLockedRunningBatchHelper({
      ...params,
      writeStore: this.writeStore,
      sandbox: this.sandbox,
      acquireBatchOperation: (batchId) => this.acquireBatchOperation(batchId, 'start'),
      releaseBatchOperation: (batchId, ownerId) => this.releaseBatchOperation(batchId, ownerId),
      updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
      now: () => this.now(),
    });
    this.activeControls.set(res.batch.id, res.ctrl);
    this.emitWriteUpdate();
    return res;
  }

  /** Starts a single-page update in the background with a valid, unconsumed preview batch ID. */
  async startSinglePageUpdateAsync(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly confirmSandboxTarget: boolean;
    readonly previewBatchId?: string;
    readonly options?: Partial<SinglePageUpdateOptions>;
    readonly parentGroupJobId?: string;
  }): Promise<WriteBatchRecord> {
    const options = SinglePageUpdateOptionsSchema.parse(params.options ?? {});
    this.sandbox.assertOptionsAllowedForActiveGrant(options);
    const { directory, page, guard, masterSheetGid, subSheetGid } = this.resolveValidatedBinding(
      params.accountScope,
      params.pageId,
    );
    if (params.previewBatchId) this.sandbox.consumeScopedGrantPlanOnce(params.previewBatchId);
    const validated = await validateAndConsumePreviewForStartHelper({
      rawHost: this.rawHost,
      writeStore: this.writeStore,
      accountScope: params.accountScope,
      directory,
      page,
      masterSheetGid,
      subSheetGid,
      ...(params.previewBatchId !== undefined ? { previewBatchId: params.previewBatchId } : {}),
      expectedParentGroupJobId: params.parentGroupJobId ?? null,
      confirmSandboxTarget: params.confirmSandboxTarget,
      options,
      assertBindingStillCurrent: (g) => this.assertBindingStillCurrent(params.accountScope, g),
      nowMs: this.now(),
      fallbackBusinessDateYmd: this.todayYmd(),
    });
    const { previewBatch, stagedPlan, expectedPlanManifest, masterBaselineJson, businessDateYmd } =
      validated;

    const { batch, ctrl } = this.createLockedRunningBatch({
      accountScope: params.accountScope,
      directory,
      page,
      guard,
      masterSheetGid,
      subSheetGid,
      options,
      previewBatch,
      masterBaselineJson,
      businessDateYmd,
      parentGroupJobId: params.parentGroupJobId ?? null,
    });

    const runPromise = this.runPreparedSinglePageBatch({
      accountScope: params.accountScope,
      batchId: batch.id,
      guard,
      directory,
      page,
      masterSheetGid,
      subSheetGid,
      options,
      ctrl,
      candidatePosts: stagedPlan.candidatePosts,
      ...(stagedPlan.resolvedTargetOwnerId
        ? { resolvedTargetOwnerId: stagedPlan.resolvedTargetOwnerId }
        : {}),
      skipEnrich: stagedPlan.alreadyEnriched,
      fromStagedPreview: true,
      expectedPreviewHeaderSignature: stagedPlan.previewHeaderSignature,
      expectedPreviewSnapshotFingerprint: stagedPlan.previewSnapshotFingerprint,
      expectedPlanManifest,
      ...(masterBaselineJson
        ? { initialMasterBaseline: JSON.parse(masterBaselineJson) as MasterRowBaseline }
        : {}),
      previewReadCount: previewBatch.telemetry.sheetsReadCount,
      previewWriteCount: previewBatch.telemetry.sheetsWriteCount,
      businessDateYmd,
    })
      .then((settled) => {
        this.hooks?.onStageAAfterLocksReleased?.({
          accountScope: params.accountScope,
          pageId: params.pageId,
          batch: settled,
          options,
        });
        return settled;
      })
      .catch((err) => {
        this.rawHost.log('ERROR', 'LIBRARY_WRITE_BATCH_UNHANDLED', {
          reason: err instanceof Error ? err.message : String(err),
          data: { batchId: batch.id },
        });
        return this.writeStore.getBatch(params.accountScope, batch.id) ?? batch;
      })
      .finally(() => {
        this.activeBatchPromises.delete(batch.id);
      });
    this.activeBatchPromises.set(batch.id, runPromise);

    return batch;
  }

  /**
   * Synchronous/awaitable single-page update executor for deterministic tests and verified pipelines.
   */
  async executeSinglePageUpdate(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly confirmSandboxTarget: boolean;
    readonly options?: Partial<SinglePageUpdateOptions>;
    readonly candidatePosts?: readonly UnifiedPostRecord[];
    readonly resolvedTargetOwnerId?: string | null;
    readonly skipEnrich?: boolean;
    readonly fromStagedPreview?: boolean;
    readonly onAfterChunkSubmitted?: (chunkIndex: number) => Promise<void> | void;
  }): Promise<WriteBatchRecord> {
    if (!params.confirmSandboxTarget) {
      throw Error('CONFIRMATION_REQUIRED: 请先在预览窗口确认写入测试副本');
    }
    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);
    const options = SinglePageUpdateOptionsSchema.parse(params.options ?? {});
    this.sandbox.assertOptionsAllowedForActiveGrant(options);
    const { directory, page, guard, masterSheetGid, subSheetGid } = this.resolveValidatedBinding(
      params.accountScope,
      params.pageId,
    );
    const businessDateYmd = this.todayYmd();
    const { batch, ctrl } = this.createLockedRunningBatch({
      accountScope: params.accountScope,
      directory,
      page,
      guard,
      masterSheetGid,
      subSheetGid,
      options,
      previewBatch: null,
      masterBaselineJson: null,
      businessDateYmd,
    });

    const settled = await this.runPreparedSinglePageBatch({
      accountScope: params.accountScope,
      batchId: batch.id,
      guard,
      directory,
      page,
      masterSheetGid,
      subSheetGid,
      options,
      ctrl,
      businessDateYmd,
      ...(params.candidatePosts !== undefined ? { candidatePosts: params.candidatePosts } : {}),
      ...(params.skipEnrich !== undefined ? { skipEnrich: params.skipEnrich } : {}),
      ...(params.onAfterChunkSubmitted
        ? { onAfterChunkSubmitted: params.onAfterChunkSubmitted }
        : {}),
    });
    this.hooks?.onStageAAfterLocksReleased?.({
      accountScope: params.accountScope,
      pageId: params.pageId,
      batch: settled,
      options,
    });
    return settled;
  }

  private async runPreparedSinglePageBatch(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly guard: LibrarySyncBindingGuard;
    readonly directory: LibraryDirectoryRecord;
    readonly page: LibraryPageRecord;
    readonly masterSheetGid: number;
    readonly subSheetGid: number;
    readonly options: SinglePageUpdateOptions;
    readonly ctrl: RuntimeBatchControl;
    readonly businessDateYmd: string;
    readonly expectedPreviewHeaderSignature?: string;
    readonly expectedPreviewSnapshotFingerprint?: string;
    readonly expectedPlanManifest?: PreviewPlanManifest;
    readonly initialMasterBaseline?: MasterRowBaseline;
    readonly previewReadCount?: number;
    readonly previewWriteCount?: number;
    readonly candidatePosts?: readonly UnifiedPostRecord[];
    readonly resolvedTargetOwnerId?: string | null;
    readonly skipEnrich?: boolean;
    readonly fromStagedPreview?: boolean;
    readonly onAfterChunkSubmitted?: (chunkIndex: number) => Promise<void> | void;
  }): Promise<WriteBatchRecord> {
    const {
      accountScope,
      batchId,
      guard,
      directory,
      page,
      masterSheetGid,
      subSheetGid,
      options,
      ctrl,
      businessDateYmd,
    } = params;
    const previewReadCount = params.previewReadCount ?? 0;
    const previewWriteCount = params.previewWriteCount ?? 0;
    const collector = new BatchSheetsMetricsCollector({
      accountScope,
      batchId,
      phase: 'execution',
      initialStage: 'check_sheet',
    });
    let telemetry =
      this.writeStore.getBatch(accountScope, batchId)?.telemetry ??
      createInitialWriteTelemetry(buildFilterScope(options).isPartialScope, this.now());

    const pushBatch = (patch: Parameters<PostLibraryWriteStore['updateBatch']>[2]) => {
      const mergedTelemetry = collector.applyToTelemetry(patch.telemetry ?? telemetry, {
        previewReadCount,
        previewWriteCount,
      });
      telemetry = mergedTelemetry;
      const updated = this.writeStore.updateBatch(accountScope, batchId, {
        ...patch,
        telemetry: mergedTelemetry,
      });
      this.emitWriteUpdate();
      return updated;
    };

    const handleQuotaWait = (notice: SheetsQuotaWaitNotice): void => {
      telemetry = this.updateStageInTelemetry(
        telemetry,
        collector.getStage(),
        'warn',
        `${notice.reason}（预计 ${Math.max(1, Math.ceil(notice.waitMs / 1000))}s 后继续）`,
        {
          waitingReason: notice.reason,
          waitingSinceMs: this.now(),
          nextRetryAtMs: notice.retryAtMs,
        },
      );
      pushBatch({ telemetry });
    };

    const readHost = createMeteredReadHostForWrite(this.rawHost, this.metrics, {
      accountScope,
      collector,
      quota: this.quotaScheduler,
      priority: 'high',
      signal: ctrl.controller.signal,
      onQuotaWait: handleQuotaWait,
    });

    try {
      return await collector.run(async () => {
        // STAGE 1: 检查表格（实时授权 + 母表基线 + 子表严格 gid）
        await assertLiveAuthorizedAccountMatches(this.rawHost, accountScope);
        this.assertBindingStillCurrent(accountScope, guard);

        const masterBaseline: MasterRowBaseline =
          params.initialMasterBaseline ??
          (
            await captureMasterRowBaseline({
              host: readHost,
              directory,
              page,
              masterSheetGid,
              subSheetGid,
            })
          ).baseline;

        const previewSnapshot = await loadStrictSubSheetFullSnapshot({
          host: readHost,
          spreadsheetId: page.subSheetSpreadsheetId,
          sheetGid: subSheetGid,
          platform: page.platform,
        });

        if (
          params.expectedPreviewHeaderSignature &&
          previewSnapshot.headerSignature !== params.expectedPreviewHeaderSignature
        ) {
          throw Error('HEADER_CHANGED_AFTER_PREVIEW: 确认后子表表头发生变化，已停下并要求重新预览');
        }
        if (
          params.expectedPreviewSnapshotFingerprint &&
          computeSubSheetSnapshotFingerprint(previewSnapshot) !==
            params.expectedPreviewSnapshotFingerprint
        ) {
          throw Error(
            'SHEET_CHANGED_AFTER_PREVIEW: 确认后子表内容、行位或公式发生变化，已停下并要求重新预览',
          );
        }

        const target = buildTargetDescriptorHelper(
          directory,
          page,
          masterSheetGid,
          previewSnapshot,
        );
        telemetry = this.updateStageInTelemetry(
          telemetry,
          'check_sheet',
          'done',
          `已确认子表「${previewSnapshot.sheetTitle}」(gid=${previewSnapshot.sheetGid})，匹配 ${previewSnapshot.orderedColumns.length} 列`,
          { waitingReason: null, waitingSinceMs: null, nextRetryAtMs: null },
        );
        pushBatch({
          target,
          currentStage: 'read_posts',
          masterBaselineJson: JSON.stringify(masterBaseline),
          businessDateYmd,
          telemetry,
        });
        collector.setStage('read_posts');

        if (ctrl.pauseRequested || ctrl.stopRequested || ctrl.controller.signal.aborted) {
          return this.finalizePausedOrStopped(accountScope, batchId, ctrl, telemetry);
        }

        // ==================== STAGE 2: 读取贴文 ====================
        telemetry = this.updateStageInTelemetry(
          telemetry,
          'read_posts',
          'running',
          `正在读取「${target.pageName}」平台贴文（${options.recentDays ? `近 ${options.recentDays} 天` : '不限天数'}，最多 ${options.maxCount} 条）…`,
        );
        pushBatch({ currentStage: 'read_posts', telemetry });

        let rawPosts: readonly UnifiedPostRecord[];
        let resolvedTargetOwnerId: string | null = params.resolvedTargetOwnerId ?? null;
        if (params.candidatePosts !== undefined) {
          rawPosts = params.candidatePosts;
        } else if (this.hooks?.fetchCandidates) {
          rawPosts = await this.hooks.fetchCandidates({
            page,
            options,
            signal: ctrl.controller.signal,
            reportProgress: (foundCount, newestIso) => {
              telemetry = this.updateStageInTelemetry(
                telemetry,
                'read_posts',
                'running',
                `已读取 ${foundCount} 条贴文${newestIso ? ` · 最新 ${newestIso.slice(0, 10)}` : ''}`,
                { foundPostsCount: foundCount, newestFoundPublishedAtIso: newestIso },
              );
              pushBatch({ telemetry });
            },
          });
        } else {
          rawPosts = await extractSinglePagePostsLive({
            rawHost: this.rawHost,
            jobRunner: this.jobRunner,
            page,
            options,
            signal: ctrl.controller.signal,
            nowMs: this.now(),
            onResolvedTargetOwnerId: (ownerId) => {
              resolvedTargetOwnerId = ownerId;
            },
            onFound: (foundCount, newestIso) => {
              telemetry = this.updateStageInTelemetry(
                telemetry,
                'read_posts',
                'running',
                `已读取 ${foundCount} 条贴文${newestIso ? ` · 最新 ${newestIso.slice(0, 10)}` : ''}`,
                { foundPostsCount: foundCount, newestFoundPublishedAtIso: newestIso },
              );
              pushBatch({ telemetry });
            },
          });
        }

        const newestFoundIso = rawPosts.reduce<string | null>((best, p) => {
          if (!p.publishedAtIso) return best;
          if (!best || p.publishedAtIso > best) return p.publishedAtIso;
          return best;
        }, null);

        const initialPlan = planSinglePageSubSheetWrite({
          snapshot: previewSnapshot,
          incomingPosts: rawPosts,
          duplicatePolicy: options.duplicatePolicy,
          accountScope,
          pageId: page.id,
          subBindingSignature: page.subBindingSignature,
          targetPageUrl: page.pageUrl,
          ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
        });

        telemetry = this.updateStageInTelemetry(
          telemetry,
          'read_posts',
          'done',
          params.fromStagedPreview
            ? `已在预览完成读取（复用 ${rawPosts.length} 条，新增 ${initialPlan.plannedAppends.length} 条，跳过 ${initialPlan.skippedUnchangedCount} 条，不重复采集）`
            : `找到 ${rawPosts.length} 条贴文，新增 ${initialPlan.plannedAppends.length} 条，跳过重复/无变化 ${initialPlan.skippedUnchangedCount} 条${newestFoundIso ? ` · 最新 ${newestFoundIso.slice(0, 10)}` : ''}`,
          {
            foundPostsCount: rawPosts.length,
            newestFoundPublishedAtIso: newestFoundIso,
            skippedDuplicateCount: initialPlan.skippedUnchangedCount,
          },
        );
        pushBatch({ currentStage: 'enrich', telemetry });

        if (ctrl.pauseRequested || ctrl.stopRequested || ctrl.controller.signal.aborted) {
          return this.finalizePausedOrStopped(accountScope, batchId, ctrl, telemetry);
        }

        // STAGE 3: 补齐内容（归属冲突项不进入自动补齐）
        const partForEnrich = partitionFacebookProfileCandidates(
          rawPosts,
          page.pageUrl,
          resolvedTargetOwnerId,
        );
        const enrichStageResult = await runStage3Enrichment({
          rawHost: this.rawHost,
          rawPosts: partForEnrich.accepted,
          options,
          skipEnrich: Boolean(params.skipEnrich),
          signal: ctrl.controller.signal,
          initialTelemetry: telemetry,
          now: () => this.now(),
          updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
          onTelemetry: (nextT) => {
            telemetry = nextT;
            pushBatch({ currentStage: 'enrich', telemetry: nextT });
          },
          ...(this.hooks?.enrichPosts ? { enrichHook: this.hooks.enrichPosts } : {}),
        });
        const enrichedPosts = [...enrichStageResult.posts, ...partForEnrich.conflictedPosts];
        telemetry = params.fromStagedPreview
          ? {
              ...this.updateStageInTelemetry(
                enrichStageResult.telemetry,
                'enrich',
                'done',
                '已在预览完成补齐（直接复用已确认结果，不重复调用外部服务）',
              ),
              crawlCompleted: true,
            }
          : { ...enrichStageResult.telemetry, crawlCompleted: true };
        pushBatch({ currentStage: 'write_subsheet', telemetry });

        if (ctrl.pauseRequested || ctrl.stopRequested || ctrl.controller.signal.aborted) {
          return this.finalizePausedOrStopped(accountScope, batchId, ctrl, telemetry);
        }

        // STAGE 4: 写回子表（预检 + 隔离超长 + 分片写前存意图）
        collector.setStage('write_subsheet');
        this.assertBindingStillCurrent(accountScope, guard);
        let preCommitSnapshot: StrictSubSheetSnapshot;
        if (params.fromStagedPreview && params.skipEnrich) {
          // Zero crawl/enrich occurred after Stage 1's post-confirm full read: safely reuse identical snapshot!
          preCommitSnapshot = previewSnapshot;
          collector.recordCacheHit(1);
        } else {
          preCommitSnapshot = await loadStrictSubSheetFullSnapshot({
            host: readHost,
            spreadsheetId: page.subSheetSpreadsheetId,
            sheetGid: subSheetGid,
            platform: page.platform,
          });
        }

        const writePlan = planSinglePageSubSheetWrite({
          snapshot: previewSnapshot,
          incomingPosts: enrichedPosts,
          duplicatePolicy: options.duplicatePolicy,
          accountScope,
          pageId: page.id,
          subBindingSignature: page.subBindingSignature,
          targetPageUrl: page.pageUrl,
          ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
        });

        if (params.expectedPlanManifest) {
          const liveManifest = buildPreviewPlanManifest(writePlan);
          if (!arePreviewPlanManifestsEqual(params.expectedPlanManifest, liveManifest)) {
            const reason =
              'PREVIEW_PLAN_CHANGED: 写入前重新核对发现有效贴文 ID、操作类型或冲突清单与已确认计划不一致，已中止零写入，请重新预览';
            telemetry = this.updateStageInTelemetry(telemetry, 'write_subsheet', 'error', reason, {
              conflictCount: writePlan.conflicts.length,
            });
            return (
              pushBatch({
                status: 'failed',
                subsheetStatus: 'skipped',
                masterStatus: 'skipped',
                telemetry,
                lastError: reason,
                finishedAtMs: this.now(),
              }) ?? this.mustGetBatch(accountScope, batchId)
            );
          }
        }

        const verifiedPreCommit = verifyPreCommitSnapshot({
          previewHeaderSignature: previewSnapshot.headerSignature,
          liveSnapshot: preCommitSnapshot,
          platform: page.platform,
          plannedUpdates: writePlan.plannedUpdates,
          plannedAppends: writePlan.plannedAppends,
        });

        const allConflicts: WriteConflictItem[] = [
          ...writePlan.conflicts,
          ...verifiedPreCommit.conflicts,
        ];

        if (verifiedPreCommit.headerChanged || verifiedPreCommit.rowIdentityChanged) {
          const reason = verifiedPreCommit.headerChanged
            ? '提交前检测到子表表头变化，已停止本次写入，请重新预览'
            : '提交前检测到子表行位置或贴文 ID 变化，已停止本次写入，请重新预览';
          telemetry = this.updateStageInTelemetry(telemetry, 'write_subsheet', 'error', reason, {
            conflictCount: allConflicts.length,
          });
          return (
            pushBatch({
              status: 'failed',
              subsheetStatus: 'failed',
              telemetry,
              lastError: reason,
              finishedAtMs: this.now(),
            }) ?? this.mustGetBatch(accountScope, batchId)
          );
        }

        // Persist ALL valid oversize cells (> 49,500 chars) into SQLite & verify BEFORE touching remote sheet!
        const qRes = persistOversizeQuarantineForBatchHelper({
          writeStore: this.writeStore,
          accountScope,
          batchId,
          directoryId: directory.id,
          page,
          pageName: target.pageName,
          preCommitSnapshot,
          oversizeCells: writePlan.oversizeCells,
          nowMs: this.now(),
        });
        const quarantinedRecords = qRes.quarantinedRecords;
        allConflicts.push(...qRes.conflicts);

        // Partition, persist durable intents, and submit chunks via SandboxGuardedSheetsFacade
        const submitRes = await createAndSubmitSubSheetIntents({
          rawHost: this.rawHost,
          writeStore: this.writeStore,
          sandbox: this.sandbox,
          metrics: this.metrics,
          collector,
          quota: this.quotaScheduler,
          onQuotaWait: handleQuotaWait,
          readHost,
          accountScope,
          batchId,
          directory,
          platform: page.platform,
          targetPageUrl: page.pageUrl,
          ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
          masterSheetGid,
          preCommitSnapshot,
          approvedUpdates: verifiedPreCommit.approvedUpdates,
          approvedAppends: verifiedPreCommit.approvedAppends,
          conflictCount: allConflicts.length,
          quarantineCount: quarantinedRecords.length,
          guard,
          assertBindingStillCurrent: () => this.assertBindingStillCurrent(accountScope, guard),
          isPauseOrStopRequested: () =>
            ctrl.pauseRequested || ctrl.stopRequested || ctrl.controller.signal.aborted,
          signal: ctrl.controller.signal,
          ...(this.hooks?.rateLimitBackoffMs
            ? { rateLimitBackoffMs: this.hooks.rateLimitBackoffMs }
            : {}),
          initialTelemetry: telemetry,
          now: () => this.now(),
          updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
          pushBatch,
          ...(params.onAfterChunkSubmitted
            ? { onAfterChunkSubmitted: params.onAfterChunkSubmitted }
            : {}),
        });
        const {
          plannedIntents,
          submittedChunks,
          hasUncertainSubsheet,
          abortedByAuthSwitch,
          stoppedByPreChunkDrift,
          pausedDuringWrite,
          revokedPermitReason,
          driftReason,
        } = submitRes;
        telemetry = submitRes.telemetry;

        if (hasUncertainSubsheet || abortedByAuthSwitch) {
          return this.mustGetBatch(accountScope, batchId);
        }

        if (stoppedByPreChunkDrift) {
          const ledger = summarizeWriteIntents(
            this.writeStore.listBatchIntents(accountScope, batchId),
          );
          telemetry = this.updateStageInTelemetry(
            telemetry,
            'write_subsheet',
            'warn',
            driftReason ?? '分片提交前检测到目标变化，已停止后续分片',
            {
              unsubmittedChunks: ledger.subPlanned,
              unsubmittedRows: ledger.subPlannedRows,
              unconfirmedChunks: ledger.subUnconfirmed,
              conflictChunks: ledger.subConflict,
              conflictCount: allConflicts.length + ledger.subConflict,
            },
          );
          return (
            pushBatch({
              status: 'pending_review',
              subsheetStatus: 'pending_review',
              masterStatus: 'pending',
              telemetry,
              lastError: driftReason ?? '分片提交前检测到目标变化，已停止后续分片',
            }) ?? this.mustGetBatch(accountScope, batchId)
          );
        }

        if (pausedDuringWrite && submittedChunks === 0) {
          return this.finalizePausedOrStopped(accountScope, batchId, ctrl, telemetry);
        }

        // STAGE 5: 核对结果（先回读子表逐字段核对 -> 更新本地镜像 -> 再写回母表）
        collector.setStage('verify');
        await assertLiveAuthorizedAccountMatches(this.rawHost, accountScope);
        telemetry = this.updateStageInTelemetry(
          telemetry,
          'verify',
          'running',
          plannedIntents.length > 0
            ? '正在回读子表逐字段核对已提交行与唯一 ID…'
            : '本次子表无改写，复用刚校验快照核对母表统计…',
        );
        pushBatch({ currentStage: 'verify', telemetry });

        // Post-write readback MUST NOT be aborted by Stop so in-flight completed chunks can settle!
        const verifyReadHost = createMeteredReadHostForWrite(this.rawHost, this.metrics, {
          accountScope,
          collector,
          quota: this.quotaScheduler,
          priority: 'high',
          signal: null,
          onQuotaWait: handleQuotaWait,
        });

        let postWriteSnapshot: StrictSubSheetSnapshot;
        if (plannedIntents.length === 0 && quarantinedRecords.length === 0) {
          postWriteSnapshot = preCommitSnapshot;
          collector.recordCacheHit(1);
        } else {
          postWriteSnapshot = await loadStrictSubSheetFullSnapshot({
            host: verifyReadHost,
            spreadsheetId: page.subSheetSpreadsheetId,
            sheetGid: subSheetGid,
            platform: page.platform,
          });
        }

        const subVerify = verifySubSheetIntentsAgainstSnapshot({
          writeStore: this.writeStore,
          accountScope,
          batchId,
          platform: page.platform,
          snapshot: postWriteSnapshot,
          quarantinedRecords,
          nowMs: this.now(),
        });

        const totalConflicts = allConflicts.length + subVerify.conflicts.length;
        if (subVerify.unconfirmedCount > 0 || subVerify.conflictCount > 0) {
          telemetry = this.updateStageInTelemetry(
            telemetry,
            'verify',
            'warn',
            `子表回读确认 ${subVerify.confirmedChunks}/${plannedIntents.length} 分片 · 冲突/待核对 ${subVerify.unconfirmedCount} · 尚未提交 ${subVerify.plannedChunks}（不写母表）`,
            {
              confirmedChunks: subVerify.confirmedChunks,
              confirmedRows: subVerify.confirmedRows,
              unsubmittedChunks: subVerify.plannedChunks,
              unsubmittedRows: subVerify.plannedRows,
              unconfirmedChunks: subVerify.ledger.subUnconfirmed,
              conflictChunks: subVerify.conflictCount,
              conflictCount: totalConflicts,
            },
          );
          return (
            pushBatch({
              status: 'pending_review',
              subsheetStatus: 'pending_review',
              masterStatus: 'pending',
              telemetry,
              newlyAddedPostIds: subVerify.confirmedAddedPostIds,
              lastError:
                subVerify.conflicts[0]?.message ??
                '子表回读存在字段不一致或未确认写入，已暂停母表写回并保留待核对',
            }) ?? this.mustGetBatch(accountScope, batchId)
          );
        }

        if (pausedDuringWrite || revokedPermitReason !== null || subVerify.plannedChunks > 0) {
          collector.recordCacheHit(1);
          const patch = buildPausedOrRevokedStageAPatchHelper({
            syncService: this.syncService,
            page,
            guard,
            postWriteSnapshot,
            revokedPermitReason,
            stopRequested: ctrl.stopRequested,
            confirmedRows: subVerify.confirmedRows,
            confirmedChunks: subVerify.confirmedChunks,
            plannedChunksLength: plannedIntents.length,
            plannedRows: subVerify.plannedRows,
            plannedChunksCount: subVerify.plannedChunks,
            confirmedAddedPostIds: subVerify.confirmedAddedPostIds,
            telemetry,
            nowMs: this.now(),
          });
          telemetry = patch.telemetry;
          return pushBatch(patch) ?? this.mustGetBatch(accountScope, batchId);
        }

        // All sub-sheet chunks 100% confirmed (0 planned, 0 unconfirmed, 0 conflicts)!
        telemetry = this.updateStageInTelemetry(
          telemetry,
          'write_subsheet',
          'done',
          `已确认 ${subVerify.confirmedChunks}/${plannedIntents.length} 分片（更新 ${verifiedPreCommit.approvedUpdates.length} 格 · 追加 ${subVerify.confirmedAddedPostIds.length} 行 · 超长隔离 ${quarantinedRecords.length} 格）`,
          {
            confirmedChunks: subVerify.confirmedChunks,
            confirmedRows: subVerify.confirmedRows,
            unsubmittedChunks: 0,
            unsubmittedRows: 0,
            unconfirmedChunks: 0,
            conflictChunks: 0,
          },
        );

        const blockZeroWriteConflict =
          plannedIntents.length === 0 &&
          quarantinedRecords.length === 0 &&
          totalConflicts > 0 &&
          (options.duplicatePolicy === 'skip' ||
            allConflicts.some((c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT'));
        if (blockZeroWriteConflict) {
          const blockedPatch = buildZeroAppendConflictBlockedPatch({
            telemetry,
            totalConflicts,
            firstConflictMessage: allConflicts[0]?.message ?? null,
            updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
            nowMs: this.now(),
          });
          return pushBatch(blockedPatch) ?? this.mustGetBatch(accountScope, batchId);
        }

        // Refresh local SQLite mirror directly from verified post-write snapshot (0 extra GETs!)
        this.syncService.applyVerifiedSubSheetSnapshot({
          page,
          guard,
          snapshot: postWriteSnapshot,
          nowMs: this.now(),
        });
        collector.recordCacheHit(1);
        this.writeStore.updatePageCrawlMetadata(accountScope, page.id, {
          lastCrawlSucceededAtMs: this.now(),
        });

        this.sandbox.recordScopedGrantNewlyAddedPostIds(
          page.subSheetSpreadsheetId,
          subSheetGid,
          subVerify.confirmedAddedPostIds,
        );
        const masterOutcome = await executeMasterSheetWriteback({
          rawHost: this.rawHost,
          writeStore: this.writeStore,
          sandbox: this.sandbox,
          metrics: this.metrics,
          collector,
          quota: this.quotaScheduler,
          signal: ctrl.controller.signal,
          onQuotaWait: handleQuotaWait,
          readHost,
          accountScope,
          batchId,
          directory,
          page,
          masterSheetGid,
          masterBaseline,
          confirmedUniquePostCount: postWriteSnapshot.uniqueExactPostCount,
          businessDateYmd,
          skipExportDateUpdate: Boolean(options.historyBackfillMode),
          assertBindingStillCurrent: () => this.assertBindingStillCurrent(accountScope, guard),
          isControlAborted: () =>
            ctrl.pauseRequested || ctrl.stopRequested || ctrl.controller.signal.aborted,
          now: () => this.now(),
        });

        const masterPatch = buildMasterOutcomeBatchPatch({
          masterOutcome,
          confirmedAddedPostIds: subVerify.confirmedAddedPostIds,
          uniqueExactPostCount: postWriteSnapshot.uniqueExactPostCount,
          totalConflicts,
          quarantinedCount: quarantinedRecords.length,
          stopRequested: ctrl.stopRequested || ctrl.controller.signal.aborted,
          pauseRequested: ctrl.pauseRequested,
          telemetry,
          updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
          nowMs: this.now(),
        });
        return pushBatch(masterPatch) ?? this.mustGetBatch(accountScope, batchId);
      });
    } catch (err) {
      if (
        err instanceof SheetsQuotaAbortedError ||
        isAbortedBeforeSendError(err) ||
        ctrl.stopRequested ||
        ctrl.pauseRequested
      ) {
        return this.finalizePausedOrStopped(
          accountScope,
          batchId,
          ctrl,
          collector.applyToTelemetry(telemetry, { previewReadCount, previewWriteCount }),
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      const currentBatch = this.writeStore.getBatch(accountScope, batchId);
      const activeStage = currentBatch?.currentStage ?? 'check_sheet';
      telemetry = this.updateStageInTelemetry(telemetry, activeStage, 'error', msg, {
        waitingReason: null,
        waitingSinceMs: null,
        nextRetryAtMs: null,
      });
      return (
        pushBatch({
          status: 'failed',
          telemetry,
          lastError: msg,
          finishedAtMs: this.now(),
        }) ?? this.mustGetBatch(accountScope, batchId)
      );
    } finally {
      this.activeControls.delete(batchId);
      this.releaseBatchOperation(batchId, ctrl.ownerId);
      this.sandbox.releaseLocksForOwner(ctrl.ownerId);
    }
  }

  private assertOwnership(
    accountScope: string,
    batchId: string,
    expected: string | null = null,
  ): void {
    assertBatchOwnershipForWriteAction(this.writeStore, accountScope, batchId, expected);
  }

  /** Soft pause: stops claiming new work/chunks while allowing in-flight requests to finish & verify. */
  pauseBatch(
    accountScope: string,
    batchId: string,
    opts?: { readonly expectedParentGroupJobId?: string | null },
  ): WriteBatchRecord {
    this.assertOwnership(accountScope, batchId, opts?.expectedParentGroupJobId ?? null);
    return pauseBatchControlOp({
      writeStore: this.writeStore,
      emitWriteUpdate: () => this.emitWriteUpdate(),
      nowMs: this.now(),
      accountScope,
      batch: this.mustGetBatch(accountScope, batchId),
      ctrl: this.activeControls.get(batchId),
    });
  }

  /** Stops a batch while preserving all unsettled intents & quarantine records cleanly. */
  stopBatch(
    accountScope: string,
    batchId: string,
    opts?: { readonly expectedParentGroupJobId?: string | null },
  ): WriteBatchRecord {
    this.assertOwnership(accountScope, batchId, opts?.expectedParentGroupJobId ?? null);
    return stopBatchControlOp({
      writeStore: this.writeStore,
      emitWriteUpdate: () => this.emitWriteUpdate(),
      nowMs: this.now(),
      accountScope,
      batch: this.mustGetBatch(accountScope, batchId),
      ctrl: this.activeControls.get(batchId),
    });
  }

  /** Read-only recovery/reconcile for submitted/unconfirmed batches (0 remote writes). */
  async reconcileBatch(accountScope: string, batchId: string): Promise<ReconcileBatchOutcome> {
    const ownerId = this.acquireBatchOperation(batchId, 'reconcile');
    try {
      const batch = this.mustGetBatch(accountScope, batchId);
      const { directory, page, guard, masterSheetGid, subSheetGid } = this.resolveValidatedBinding(
        accountScope,
        batch.pageId,
      );
      const res = await reconcileBatchHelper({
        rawHost: this.rawHost,
        writeStore: this.writeStore,
        sandbox: this.sandbox,
        syncService: this.syncService,
        metrics: this.metrics,
        quota: this.quotaScheduler,
        accountScope,
        batch,
        directory,
        page,
        guard,
        masterSheetGid,
        subSheetGid,
        assertBindingStillCurrent: (g) => this.assertBindingStillCurrent(accountScope, g),
        updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
        now: () => this.now(),
        todayYmd: () => this.todayYmd(),
      });
      this.emitWriteUpdate();
      return res;
    } finally {
      this.releaseBatchOperation(batchId, ownerId);
    }
  }

  private async runWithBatchControl(
    accountScope: string,
    batchId: string,
    op: 'start' | 'reconcile' | 'resume' | 'retry_master' | 'quarantine',
    expectedParentGroupJobId: string | null | undefined,
    stoppedMsg: string,
    fn: (ctx: {
      batch: WriteBatchRecord;
      directory: LibraryDirectoryRecord;
      page: LibraryPageRecord;
      guard: LibrarySyncBindingGuard;
      masterSheetGid: number;
      subSheetGid: number;
      ctrl: RuntimeBatchControl;
    }) => Promise<WriteBatchRecord>,
  ): Promise<WriteBatchRecord> {
    this.assertOwnership(accountScope, batchId, expectedParentGroupJobId ?? null);
    const ownerId = this.acquireBatchOperation(batchId, op);
    const ctrl: RuntimeBatchControl = {
      ownerId,
      controller: new AbortController(),
      pauseRequested: false,
      stopRequested: false,
    };
    this.activeControls.set(batchId, ctrl);
    try {
      const batch = this.mustGetBatch(accountScope, batchId);
      if (batch.status === 'stopped' || batch.stopRequestedAtMs !== null) {
        throw Error(stoppedMsg);
      }
      const binding = this.resolveValidatedBinding(accountScope, batch.pageId);
      const updated = await fn({ batch, ...binding, ctrl });
      this.emitWriteUpdate();
      return updated;
    } finally {
      if (this.activeControls.get(batchId)?.ownerId === ownerId)
        this.activeControls.delete(batchId);
      this.releaseBatchOperation(batchId, ownerId);
    }
  }

  /** Retries ONLY master sheet metadata writeback when sub-sheet is 100% `confirmed`. */
  async retryMasterOnly(
    accountScope: string,
    batchId: string,
    opts?: { readonly expectedParentGroupJobId?: string | null },
  ): Promise<WriteBatchRecord> {
    return this.runWithBatchControl(
      accountScope,
      batchId,
      'retry_master',
      opts?.expectedParentGroupJobId,
      'RETRY_BLOCKED_STOPPED: 已终止的批次不可仅重试母表，请核对或重新预览',
      ({ batch, directory, page, guard, masterSheetGid, subSheetGid, ctrl }) =>
        retryMasterOnlyHelper({
          rawHost: this.rawHost,
          writeStore: this.writeStore,
          sandbox: this.sandbox,
          metrics: this.metrics,
          quota: this.quotaScheduler,
          accountScope,
          batch,
          directory,
          page,
          guard,
          masterSheetGid,
          subSheetGid,
          assertBindingStillCurrent: (g) => this.assertBindingStillCurrent(accountScope, g),
          isStopRequested: () => ctrl.stopRequested || ctrl.controller.signal.aborted,
          signal: ctrl.controller.signal,
          updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
          now: () => this.now(),
          todayYmd: () => this.todayYmd(),
        }),
    );
  }

  /** Explicitly confirmed continuation of remaining unsubmitted `planned` chunks ONLY. */
  async resumeRemainingChunks(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly confirmResume: boolean;
    readonly expectedParentGroupJobId?: string | null;
  }): Promise<WriteBatchRecord> {
    if (!params.confirmResume) {
      throw Error('RESUME_CONFIRMATION_REQUIRED: 续跑剩余未提交分片前必须明确确认');
    }
    return this.runWithBatchControl(
      params.accountScope,
      params.batchId,
      'resume',
      params.expectedParentGroupJobId,
      'RESUME_BLOCKED_STOPPED: 已终止的批次不可从旧入口续跑，请核对或发起新预览',
      ({ batch, directory, page, guard, masterSheetGid, subSheetGid, ctrl }) =>
        resumeRemainingChunksHelper({
          rawHost: this.rawHost,
          writeStore: this.writeStore,
          sandbox: this.sandbox,
          syncService: this.syncService,
          metrics: this.metrics,
          quota: this.quotaScheduler,
          accountScope: params.accountScope,
          batch,
          directory,
          page,
          guard,
          masterSheetGid,
          subSheetGid,
          assertBindingStillCurrent: (g) => this.assertBindingStillCurrent(params.accountScope, g),
          isPauseRequested: () => ctrl.pauseRequested,
          isStopRequested: () => ctrl.stopRequested || ctrl.controller.signal.aborted,
          signal: ctrl.controller.signal,
          onBatchUpdated: () => this.emitWriteUpdate(),
          ...(this.hooks?.rateLimitBackoffMs
            ? { rateLimitBackoffMs: this.hooks.rateLimitBackoffMs }
            : {}),
          updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
          now: () => this.now(),
          todayYmd: () => this.todayYmd(),
        }),
    );
  }

  /** Explicitly confirmed truncated writeback for a quarantined oversize cell (> 49,500 chars). */
  async executeTruncatedQuarantineWrite(params: {
    readonly accountScope: string;
    readonly quarantineId: string;
    readonly confirmed: boolean;
  }) {
    return runLockedTruncatedQuarantineWriteHelper({
      rawHost: this.rawHost,
      libraryStore: this.libraryStore,
      writeStore: this.writeStore,
      sandbox: this.sandbox,
      syncService: this.syncService,
      metrics: this.metrics,
      quota: this.quotaScheduler,
      accountScope: params.accountScope,
      quarantineId: params.quarantineId,
      confirmed: params.confirmed,
      assertOwnership: (scope, batchId, expected) => this.assertOwnership(scope, batchId, expected),
      acquireBatchOperation: (batchId) => this.acquireBatchOperation(batchId, 'quarantine'),
      releaseBatchOperation: (batchId, ownerId) => this.releaseBatchOperation(batchId, ownerId),
      assertBindingStillCurrent: (g) => this.assertBindingStillCurrent(params.accountScope, g),
      resolveValidatedBinding: (scope, pageId) => this.resolveValidatedBinding(scope, pageId),
      emitWriteUpdate: () => this.emitWriteUpdate(),
      now: () => this.now(),
    });
  }

  keepQuarantineLocalOnly(accountScope: string, quarantineId: string): OversizeQuarantineRecord {
    return keepQuarantineLocalOnlyOp({
      writeStore: this.writeStore,
      emitWriteUpdate: () => this.emitWriteUpdate(),
      now: () => this.now(),
      accountScope,
      quarantineId,
    });
  }

  acknowledgeFailedBatch(accountScope: string, batchId: string): WriteBatchRecord {
    const updated = acknowledgeZeroWriteFailedBatchHelper({
      writeStore: this.writeStore,
      accountScope,
      batchId,
      nowMs: this.now(),
    });
    this.emitWriteUpdate();
    return updated;
  }

  async executeTargetedCellsTestWrite(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly targets: readonly TargetedCellWriteRequestItem[];
    readonly previewSnapshot?: StrictSubSheetSnapshot;
  }) {
    const { directory, page, guard, masterSheetGid, subSheetGid } = this.resolveValidatedBinding(
      params.accountScope,
      params.pageId,
    );
    return executeTargetedCellsTestWriteHelper({
      rawHost: this.rawHost,
      writeStore: this.writeStore,
      sandbox: this.sandbox,
      metrics: this.metrics,
      accountScope: params.accountScope,
      directory,
      page,
      guard,
      masterSheetGid,
      subSheetGid,
      targets: params.targets,
      ...(params.previewSnapshot ? { previewSnapshot: params.previewSnapshot } : {}),
      buildTargetDescriptor: buildTargetDescriptorHelper,
      nowMs: this.now(),
    });
  }

  private finalizePausedOrStopped(
    accountScope: string,
    batchId: string,
    ctrl: RuntimeBatchControl,
    telemetry: WriteBatchTelemetry,
  ): WriteBatchRecord {
    return finalizePausedOrStoppedHelper({
      writeStore: this.writeStore,
      accountScope,
      batchId,
      stopRequested: ctrl.stopRequested,
      telemetry,
      updateStage: (t, s, st, d, p) => this.updateStageInTelemetry(t, s, st, d, p),
      nowMs: this.now(),
    });
  }

  private mustGetBatch(accountScope: string, batchId: string): WriteBatchRecord {
    const batch = this.writeStore.getBatch(accountScope, batchId);
    if (!batch) throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
    return batch;
  }
}
