import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import type {
  QuickImportJobMemberRecord,
  QuickImportJobRecord,
  QuickImportJobMode,
  QuickImportSinglePageOptions,
  QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import {
  buildCreateQuickImportJobPayload,
  buildGroupImportEnrichOptionsBridge,
  buildJobQuickImportEnrichOptionsBridge,
  type QuickImportAudioEngine,
  type QuickImportThinkingLevel,
} from './library-write-enrich-bridge.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import { isRiskGateStopSignal } from './crawl-risk-limits.js';
import type { BackfillFieldGroup, BackfillServiceOptions } from './library-backfill-schema.js';
import type { PostLibraryBackfillService } from './library-backfill-service.js';
import type { PostLibraryStore } from './library-store.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { PostLibrarySyncService } from './library-sync.js';
import type { StrictSubSheetSnapshot } from './library-write-planner.js';
import { updateStageInTelemetryHelper } from './library-write-preview.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import type {
  SinglePageUpdateOptions,
  WriteBatchRecord,
  WriteBatchTelemetry,
} from './library-write-schema.js';

export function buildPausedOrRevokedStageAPatchHelper(params: {
  readonly syncService: PostLibrarySyncService;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly postWriteSnapshot: StrictSubSheetSnapshot;
  readonly revokedPermitReason: string | null;
  readonly stopRequested: boolean;
  readonly confirmedRows: number;
  readonly confirmedChunks: number;
  readonly plannedChunksLength: number;
  readonly plannedRows: number;
  readonly plannedChunksCount: number;
  readonly confirmedAddedPostIds: readonly string[];
  readonly telemetry: WriteBatchTelemetry;
  readonly nowMs: number;
}) {
  const pausedStatus: 'pending_review' | 'stopped' | 'paused' =
    params.revokedPermitReason !== null
      ? 'pending_review'
      : params.stopRequested
        ? 'stopped'
        : 'paused';
  params.syncService.applyVerifiedSubSheetSnapshot({
    page: params.page,
    guard: params.guard,
    snapshot: params.postWriteSnapshot,
    nowMs: params.nowMs,
  });
  let tel = updateStageInTelemetryHelper(
    params.telemetry,
    'write_subsheet',
    'warn',
    params.revokedPermitReason !== null
      ? `许可撤销已拦截后续分片：已只读核对确认 ${params.confirmedRows} 条，尚未提交 ${params.plannedRows} 条`
      : `软暂停生效：已确认 ${params.confirmedRows} 条（${params.confirmedChunks}/${params.plannedChunksLength} 分片），尚未提交 ${params.plannedRows} 条（${params.plannedChunksCount} 分片）`,
    params.nowMs,
    {
      confirmedChunks: params.confirmedChunks,
      confirmedRows: params.confirmedRows,
      unsubmittedChunks: params.plannedChunksCount,
      unsubmittedRows: params.plannedRows,
      unconfirmedChunks: 0,
      conflictChunks: 0,
    },
  );
  tel = updateStageInTelemetryHelper(
    tel,
    'verify',
    'warn',
    params.revokedPermitReason !== null
      ? `已只读核对已发分片（${params.confirmedRows} 条），剩余 ${params.plannedRows} 条因许可撤销未提交（未写母表）`
      : pausedStatus === 'paused'
        ? `已软暂停：已确认 ${params.confirmedRows} 条，仍有 ${params.plannedRows} 条未提交（未写母表）`
        : `已手动停止：已确认 ${params.confirmedRows} 条，仍有 ${params.plannedRows} 条未提交（未写母表）`,
    params.nowMs,
    { pauseRequested: pausedStatus === 'paused', nextRetryAtMs: null },
  );
  return {
    status: pausedStatus,
    subsheetStatus: 'pending_review' as const,
    masterStatus: 'pending' as const,
    telemetry: tel,
    newlyAddedPostIds: params.confirmedAddedPostIds,
    ...(params.revokedPermitReason !== null ? { lastError: params.revokedPermitReason } : {}),
    ...(pausedStatus === 'stopped' ? { finishedAtMs: params.nowMs } : {}),
  };
}

export const CANARY_ABORT_REASON = '金丝雀探针触发风控/验证门禁，已自动止损避免整批雪崩';

export interface StageACompletedAfterLocksCtx {
  readonly accountScope: string;
  readonly pageId: string;
  readonly batch: WriteBatchRecord;
  readonly options: SinglePageUpdateOptions;
}

export type StageACompletedAfterLocksHook = (ctx: StageACompletedAfterLocksCtx) => void;

export function buildGroupOptionsWithStageAB(params: {
  readonly recentDays: number;
  readonly maxCount: number;
  readonly translateWithAiOnly: boolean;
  readonly enrichOcr: boolean;
  readonly enrichAudio: boolean;
  readonly audioTranslationEngine?: QuickImportAudioEngine;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string;
  readonly minLikes?: number;
  readonly isHistoryBackfill: boolean;
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
}): QuickImportSinglePageOptions {
  return {
    ...buildGroupImportEnrichOptionsBridge({
      recentDays: params.recentDays,
      maxCount: params.maxCount,
      translateWithAiOnly: params.translateWithAiOnly,
      enrichOcr: params.enrichOcr,
      enrichAudio: params.enrichAudio,
      ...(params.audioTranslationEngine
        ? { audioTranslationEngine: params.audioTranslationEngine }
        : {}),
      ...(params.aiStudioModelId ? { aiStudioModelId: params.aiStudioModelId } : {}),
      ...(params.aiStudioThinkingLevel
        ? { aiStudioThinkingLevel: params.aiStudioThinkingLevel }
        : {}),
      ...(params.skipVideoCoverOcrWhenAudioEnabled !== undefined
        ? { skipVideoCoverOcrWhenAudioEnabled: params.skipVideoCoverOcrWhenAudioEnabled }
        : {}),
      ...(params.dateFrom ? { dateFrom: params.dateFrom } : {}),
      ...(params.dateTo ? { dateTo: params.dateTo } : {}),
      ...(params.timeZone ? { timeZone: params.timeZone } : {}),
      ...(params.minLikes !== undefined ? { minLikes: params.minLikes } : {}),
      ...(params.isHistoryBackfill ? { historyBackfillMode: true } : {}),
    }),
    ...(params.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(params.backfillFieldGroup ? { backfillFieldGroup: params.backfillFieldGroup } : {}),
    ...(params.minLikesForAudio !== undefined && params.minLikesForAudio > 0
      ? { minLikesForAudio: Math.trunc(params.minLikesForAudio) }
      : {}),
  };
}

export function buildGroupCreateJobPayloadWithStageAB(params: {
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly groupId: string | null;
  readonly groupNameSnapshot: string | null;
  readonly mode: QuickImportJobMode;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly options: QuickImportSinglePageOptions;
  readonly isHistoryBackfill: boolean;
  readonly translateWithAiOnly: boolean;
  readonly enrichOcr: boolean;
  readonly enrichAudio: boolean;
  readonly audioTranslationEngine?: QuickImportAudioEngine;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly autoCreateUnlinked?: boolean;
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
  readonly optionsFingerprint: string;
  readonly nowMs: number;
  readonly candidates: ReadonlyArray<{
    readonly pageId: string;
    readonly pageName: string;
    readonly platform: LibraryPageRecord['platform'];
    readonly sortOrder: number;
    readonly page: LibraryPageRecord | null;
    readonly subsheetPlanKind: QuickImportSubsheetPlanKind;
    readonly plannedSubSheetTitle?: string | null;
    readonly blockCode: string | null;
    readonly blockReason: string | null;
  }>;
}) {
  return {
    ...buildCreateQuickImportJobPayload(params),
    ...(params.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(params.backfillFieldGroup ? { backfillFieldGroup: params.backfillFieldGroup } : {}),
    ...(params.minLikesForAudio !== undefined && params.minLikesForAudio > 0
      ? { minLikesForAudio: Math.trunc(params.minLikesForAudio) }
      : {}),
  };
}

export function createQuickImportJobWithStageAB(params: {
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly resolved: {
    readonly groupId: string | null;
    readonly groupNameSnapshot: string | null;
    readonly effectiveRecentDays: number;
    readonly effectiveMaxCount: number;
    readonly members: Parameters<typeof buildCreateQuickImportJobPayload>[0]['candidates'];
  };
  readonly previewParams: {
    readonly mode: QuickImportJobMode;
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: QuickImportAudioEngine;
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly dateFrom?: string | null;
    readonly dateTo?: string | null;
    readonly minLikes?: number;
    readonly autoCreateUnlinked?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: BackfillFieldGroup;
    readonly minLikesForAudio?: number;
  };
  readonly tz: string | undefined;
  readonly isHistoryBackfill: boolean;
  readonly assertOptionsAllowed: (options: QuickImportSinglePageOptions) => void;
  readonly computeOptionsFingerprint: (options: QuickImportSinglePageOptions) => string;
  readonly nowMs: number;
}): {
  readonly options: QuickImportSinglePageOptions;
  readonly optionsFingerprint: string;
  readonly job: QuickImportJobRecord;
  readonly hasExecutable: boolean;
} {
  const p = params.previewParams;
  const translateWithAiOnly = Boolean(p.translateWithAiOnly);
  const enrichOcr = Boolean(p.enrichOcr);
  const enrichAudio = Boolean(p.enrichAudio);
  const options = buildGroupOptionsWithStageAB({
    recentDays: params.resolved.effectiveRecentDays,
    maxCount: params.resolved.effectiveMaxCount,
    translateWithAiOnly,
    enrichOcr,
    enrichAudio,
    ...(p.audioTranslationEngine ? { audioTranslationEngine: p.audioTranslationEngine } : {}),
    ...(p.aiStudioModelId ? { aiStudioModelId: p.aiStudioModelId } : {}),
    ...(p.aiStudioThinkingLevel ? { aiStudioThinkingLevel: p.aiStudioThinkingLevel } : {}),
    ...(p.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: p.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
    ...(p.dateFrom ? { dateFrom: p.dateFrom } : {}),
    ...(p.dateTo ? { dateTo: p.dateTo } : {}),
    ...(params.tz ? { timeZone: params.tz } : {}),
    ...(p.minLikes !== undefined ? { minLikes: p.minLikes } : {}),
    isHistoryBackfill: params.isHistoryBackfill,
    ...(p.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(p.backfillFieldGroup ? { backfillFieldGroup: p.backfillFieldGroup } : {}),
    ...(p.minLikesForAudio !== undefined ? { minLikesForAudio: p.minLikesForAudio } : {}),
  });
  params.assertOptionsAllowed(options);
  const optionsFingerprint = params.computeOptionsFingerprint(options);
  const candidates = params.resolved.members;
  const hasExecutable = candidates.some((c) => c.blockCode === null);
  const job = params.groupImportStore.createJob(
    buildGroupCreateJobPayloadWithStageAB({
      accountScope: params.accountScope,
      directory: params.directory,
      masterSheetGid: params.masterSheetGid,
      groupId: params.resolved.groupId,
      groupNameSnapshot: params.resolved.groupNameSnapshot,
      mode: p.mode,
      recentDays: params.resolved.effectiveRecentDays,
      maxCount: params.resolved.effectiveMaxCount,
      options,
      isHistoryBackfill: params.isHistoryBackfill,
      translateWithAiOnly,
      enrichOcr,
      enrichAudio,
      ...(p.audioTranslationEngine ? { audioTranslationEngine: p.audioTranslationEngine } : {}),
      ...(p.aiStudioModelId ? { aiStudioModelId: p.aiStudioModelId } : {}),
      ...(p.aiStudioThinkingLevel ? { aiStudioThinkingLevel: p.aiStudioThinkingLevel } : {}),
      ...(p.skipVideoCoverOcrWhenAudioEnabled !== undefined
        ? { skipVideoCoverOcrWhenAudioEnabled: p.skipVideoCoverOcrWhenAudioEnabled }
        : {}),
      ...(p.autoCreateUnlinked !== undefined ? { autoCreateUnlinked: p.autoCreateUnlinked } : {}),
      ...(p.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
      ...(p.backfillFieldGroup ? { backfillFieldGroup: p.backfillFieldGroup } : {}),
      ...(p.minLikesForAudio !== undefined ? { minLikesForAudio: p.minLikesForAudio } : {}),
      optionsFingerprint,
      nowMs: params.nowMs,
      candidates,
    }),
  );
  return { options, optionsFingerprint, job, hasExecutable };
}

export function resolveJobOptionsWithStageAB(
  job: QuickImportJobRecord,
): QuickImportSinglePageOptions {
  return {
    ...buildJobQuickImportEnrichOptionsBridge(job),
    ...(job.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(job.backfillFieldGroup ? { backfillFieldGroup: job.backfillFieldGroup } : {}),
    ...(job.minLikesForAudio !== undefined ? { minLikesForAudio: job.minLikesForAudio } : {}),
  };
}

export function countRunnableQueuedMembers(members: readonly QuickImportJobMemberRecord[]): number {
  let count = 0;
  for (const m of members) {
    if (m.status === 'queued') count += 1;
  }
  return count;
}

export function findFirstRunnableQueuedMemberId(
  members: readonly QuickImportJobMemberRecord[],
): string | null {
  for (const m of members) {
    if (m.status === 'queued') return m.id;
  }
  return null;
}

export function promoteCanaryOnPreDispatchSkip(
  currentCanaryId: string | null,
  skippedMemberId: string,
  members: readonly QuickImportJobMemberRecord[],
): string | null {
  if (!currentCanaryId || currentCanaryId !== skippedMemberId) {
    return currentCanaryId;
  }
  const idx = members.findIndex((m) => m.id === skippedMemberId);
  const trailing = idx >= 0 ? members.slice(idx + 1) : [];
  return countRunnableQueuedMembers(trailing) >= 2
    ? findFirstRunnableQueuedMemberId(trailing)
    : null;
}

export function detectGroupCanaryRiskStop(params: {
  readonly settledBatch?: WriteBatchRecord | null;
  readonly errorMsg?: string | null;
}): string | null {
  const candidates: string[] = [];
  if (params.errorMsg) candidates.push(params.errorMsg);
  if (params.settledBatch?.lastError) candidates.push(params.settledBatch.lastError);
  if (params.settledBatch?.telemetry?.waitingReason) {
    candidates.push(params.settledBatch.telemetry.waitingReason);
  }
  if (params.settledBatch?.telemetry?.stages) {
    for (const st of params.settledBatch.telemetry.stages) {
      if (st.status === 'error' || st.status === 'warn') {
        if (st.detail) candidates.push(st.detail);
      }
    }
  }
  for (const msg of candidates) {
    if (isRiskGateStopSignal(msg)) {
      return CANARY_ABORT_REASON;
    }
  }
  return null;
}

export interface StageBAutoTriggerOutcome {
  readonly stageABatchId: string;
  readonly pageId: string;
  readonly triggered: boolean;
  readonly stageBBatchId?: string;
  readonly reason: string;
  readonly updatedAtMs: number;
}

export interface StageABOrchestratorDeps {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly getBackfillService: () => PostLibraryBackfillService | null;
  readonly defaultServiceOptions?: Partial<BackfillServiceOptions>;
  readonly nowProvider?: () => number;
}

const MAX_RECORDED_OUTCOMES = 200;

export class PostLibraryStageABOrchestrator {
  private readonly inFlight = new Set<Promise<void>>();
  private readonly outcomes = new Map<string, StageBAutoTriggerOutcome>();

  constructor(private readonly deps: StageABOrchestratorDeps) {}

  private now(): number {
    return this.deps.nowProvider ? this.deps.nowProvider() : Date.now();
  }

  private recordOutcome(outcome: StageBAutoTriggerOutcome): StageBAutoTriggerOutcome {
    if (this.outcomes.size >= MAX_RECORDED_OUTCOMES) {
      const oldest = this.outcomes.keys().next().value;
      if (oldest) this.outcomes.delete(oldest);
    }
    this.outcomes.set(outcome.stageABatchId, outcome);
    return outcome;
  }

  getOutcome(stageABatchId: string): StageBAutoTriggerOutcome | null {
    return this.outcomes.get(stageABatchId) ?? null;
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  handleStageACompletedAfterLocksReleased(ctx: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly batch: WriteBatchRecord;
    readonly options: SinglePageUpdateOptions;
  }): void {
    if (ctx.options.autoTriggerBackfill !== true) {
      return;
    }
    const p = this.runStageBForCompletedStageA(ctx)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.inFlight.delete(p);
      });
    this.inFlight.add(p);
  }

  async runStageBForCompletedStageA(ctx: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly batch: WriteBatchRecord;
    readonly options: SinglePageUpdateOptions;
    readonly fieldGroupOverride?: BackfillFieldGroup;
  }): Promise<StageBAutoTriggerOutcome> {
    const { accountScope, pageId, batch, options } = ctx;
    if (options.autoTriggerBackfill !== true) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: 'autoTriggerBackfill 未开启',
        updatedAtMs: this.now(),
      });
    }

    if (batch.status !== 'completed' && batch.status !== 'partial') {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: `阶段 A 终态为 ${batch.status}，不自动触发阶段 B`,
        updatedAtMs: this.now(),
      });
    }

    const backfillService = this.deps.getBackfillService();
    if (!backfillService) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: '精准回填服务未挂载，跳过阶段 B',
        updatedAtMs: this.now(),
      });
    }

    const page = this.deps.libraryStore.getPage(accountScope, pageId);
    if (!page || !page.subSheetSpreadsheetId || page.subSheetGid === null) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: '专页未绑定子表，跳过阶段 B',
        updatedAtMs: this.now(),
      });
    }
    const directory = this.deps.libraryStore.getDirectory(accountScope, page.directoryId);
    if (!directory || directory.sheetGid === null) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: '所属目录缺失，跳过阶段 B',
        updatedAtMs: this.now(),
      });
    }

    // Re-validate sandbox OR active ScopedTaskWriteGrant strictly before Stage B touches the sheet
    try {
      this.deps.sandbox.assertWriteTargetAllowed({
        accountScope,
        masterSpreadsheetId: directory.spreadsheetId,
        masterSheetGid: directory.sheetGid,
        targetKind: 'subsheet',
        targetSpreadsheetId: page.subSheetSpreadsheetId,
        targetSheetGid: page.subSheetGid,
      });
    } catch (err) {
      const msg =
        err instanceof SandboxWriteDeniedError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      this.deps.rawHost.log('WARN', 'STAGE_B_SKIPPED_SANDBOX_OR_GRANT', {
        reason: msg,
        data: { stageABatchId: batch.id, pageId },
      });
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: `授权范围未覆盖阶段 B（阶段 A RAW 写入已保留）：${msg}`,
        updatedAtMs: this.now(),
      });
    }

    const addedIds = new Set(batch.newlyAddedPostIds.map((s) => s.trim()).filter(Boolean));
    if (addedIds.size === 0) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: '阶段 A 本次新增 0 条贴文，无需触发阶段 B',
        updatedAtMs: this.now(),
      });
    }

    const activeGrant = this.deps.sandbox.getActiveScopedGrant();
    const pagePosts = this.deps.libraryStore.getAllPostsForPage(accountScope, pageId);
    const targetRowIds: string[] = [];
    for (const post of pagePosts) {
      if (post.identityKind !== 'exact_id' || !addedIds.has(post.postId.trim())) continue;
      if (
        activeGrant &&
        !this.deps.sandbox.isPostIdAllowedForBackfillUnderGrant(
          page.subSheetSpreadsheetId,
          page.subSheetGid,
          post.postId,
        )
      ) {
        continue;
      }
      targetRowIds.push(post.id);
    }

    if (targetRowIds.length === 0) {
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: '阶段 A 新增贴文未命中可回填授权范围或本地索引，跳过阶段 B',
        updatedAtMs: this.now(),
      });
    }

    const fieldGroup: BackfillFieldGroup =
      ctx.fieldGroupOverride ?? options.backfillFieldGroup ?? 'all';
    const minLikesForAudio = options.minLikesForAudio;
    const aiStudioModelId = options.enrich?.aiStudioModelId?.trim();
    const aiStudioThinkingLevel = options.enrich?.aiStudioThinkingLevel;
    const serviceOptions: Partial<BackfillServiceOptions> = {
      ...this.deps.defaultServiceOptions,
      ...(minLikesForAudio !== undefined ? { minLikesForAudio } : {}),
      ...(aiStudioModelId ? { aiStudioModelId } : {}),
      ...(aiStudioThinkingLevel ? { aiStudioThinkingLevel } : {}),
    };

    try {
      const { batch: previewBatch, preview } = await backfillService.previewTargetedBackfill({
        accountScope,
        pageId,
        mode: 'selected',
        selectedPostRowIds: targetRowIds,
        rowSpec: '',
        fieldGroup,
        ...(minLikesForAudio !== undefined ? { minLikesForAudio } : {}),
        serviceOptions,
      });

      if (preview.actionablePostCount === 0 || preview.plannedCellCount === 0) {
        return this.recordOutcome({
          stageABatchId: batch.id,
          pageId,
          triggered: false,
          stageBBatchId: previewBatch.id,
          reason: preview.confirmationSummaryText,
          updatedAtMs: this.now(),
        });
      }

      const settledStageB = await backfillService.startTargetedBackfill({
        accountScope,
        pageId,
        previewBatchId: previewBatch.id,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });

      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: true,
        stageBBatchId: settledStageB.id,
        reason: `阶段 B 自动补齐结束（状态：${settledStageB.status}）`,
        updatedAtMs: this.now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Stage B errors MUST NEVER roll back or mark Stage A RAW data failed.
      this.deps.rawHost.log('WARN', 'STAGE_B_AUTO_BACKFILL_FAILED', {
        reason: msg,
        data: { stageABatchId: batch.id, pageId },
      });
      return this.recordOutcome({
        stageABatchId: batch.id,
        pageId,
        triggered: false,
        reason: `阶段 B 自动补齐失败（阶段 A RAW 写入已保留）：${msg}`,
        updatedAtMs: this.now(),
      });
    }
  }
}
