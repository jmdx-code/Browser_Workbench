import { randomUUID } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  createEmptyQuickImportMetrics,
  formatLocalCalendarYmd,
  isDeterministicQuickImportConflict,
  isFatalQuickImportGroupError,
  type QuickImportJobMemberRecord,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportJobStatus,
  type QuickImportMemberMetrics,
} from '../shared/library-quick-import-shared.js';
import {
  type QuickImportAudioEngine,
  type QuickImportThinkingLevel,
} from './library-write-enrich-bridge.js';
import { previewAutoCreateMemberForQuickImport } from './library-auto-create-subsheet.js';
import {
  buildPendingTodosByPageHelper,
  findOrphanExecutionChildBatch,
  resolveMembersForPreviewHelper,
  stopGroupJobHelper,
  summarizeQuickImportMemberPreviewOutcome,
} from './library-group-import-helpers.js';
import {
  runReconcileGroupJobHelper,
  validateAndQueueGroupConfirmMembers,
} from './library-group-import-reconcile.js';
import {
  finalizeGroupJobStatusImpl,
  markRemainingQueuedMembersStoppedImpl,
  runGroupSerialLoopImpl,
  settleMemberFromChildBatchImpl,
  type GroupImportRunnerDeps,
} from './library-group-import-runner.js';
import { type PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { PostLibraryGroupsStore } from './library-groups-store.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryDirectoryRecord } from './library-types.js';
import { assertLiveAuthorizedAccountMatches } from './library-write-helpers.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import { computeUpdateOptionsFingerprint, type WriteBatchRecord } from './library-write-schema.js';
import type { PostLibraryWriteService } from './library-write-service.js';
import {
  createQuickImportJobWithStageAB,
  resolveJobOptionsWithStageAB,
} from './library-stage-ab-orchestrator.js';
import type { BackfillFieldGroup } from './library-backfill-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export interface GroupImportServiceHooks {
  readonly nowProvider?: () => number;
  readonly timeZoneProvider?: () => string | undefined;
  readonly onBeforeMemberLinkPersisted?: (
    jobId: string,
    memberId: string,
    childBatchId: string,
  ) => Promise<void> | void;
}

export class PostLibraryGroupImportService {
  private readonly activePreviewControllers = new Map<string, AbortController>();
  private readonly activeRunTokens = new Map<string, string>();
  private readonly activeRunPromises = new Map<string, Promise<QuickImportJobRecord>>();
  private readonly activeReconcileJobs = new Set<string>();
  private readonly activeChildBatchByJob = new Map<string, string>();

  constructor(
    private readonly rawHost: PluginHostSdk,
    private readonly libraryStore: PostLibraryStore,
    private readonly writeStore: PostLibraryWriteStore,
    private readonly groupsStore: PostLibraryGroupsStore,
    private readonly groupImportStore: PostLibraryGroupImportStore,
    private readonly sandbox: Stage2ASandboxGuard,
    private readonly writeService: PostLibraryWriteService,
    private readonly hooks?: GroupImportServiceHooks,
  ) {}

  private now(): number {
    return this.hooks?.nowProvider ? this.hooks.nowProvider() : Date.now();
  }

  private timeZone(): string | undefined {
    return this.hooks?.timeZoneProvider ? this.hooks.timeZoneProvider() : undefined;
  }

  private emitUpdate(): void {
    this.rawHost.events.emit('post-exporter-write-updated');
    this.rawHost.events.emit('post-exporter-library-updated');
  }

  hasActiveExecution(): boolean {
    return (
      this.activePreviewControllers.size > 0 ||
      this.activeRunTokens.size > 0 ||
      this.activeReconcileJobs.size > 0
    );
  }

  waitForJobSettled(jobId: string): Promise<QuickImportJobRecord | null> {
    return this.activeRunPromises.get(jobId) ?? Promise.resolve(null);
  }

  private isCurrentRunOwner(jobId: string, runToken: string): boolean {
    return this.activeRunTokens.get(jobId) === runToken;
  }

  private assertSandboxEnabledForQuickImport(): void {
    if (!this.sandbox.hasWriteAuthorityEnabled()) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_DISABLED',
        '当前处于只读浏览模式（未启用隔离沙盒写入或任务授权），已拒绝查新与写表请求',
      );
    }
  }

  private resolveDirectoryAndMaster(
    accountScope: string,
    directoryId: string,
  ): { readonly directory: LibraryDirectoryRecord; readonly masterSheetGid: number } {
    const directory = this.libraryStore.getDirectory(accountScope, directoryId);
    if (!directory) {
      throw Error('DIRECTORY_NOT_FOUND: 未找到指定目录或不属于当前账号');
    }
    this.sandbox.assertWriteTargetAllowed({
      accountScope,
      directoryId: directory.id,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid: directory.sheetGid,
      targetKind: 'master',
      targetSpreadsheetId: directory.spreadsheetId,
      targetSheetGid: directory.sheetGid,
    });
    if (directory.sheetGid === null) {
      throw new SandboxWriteDeniedError('SANDBOX_GID_INVALID', '母表缺少有效数字 gid，拒绝操作');
    }
    return { directory, masterSheetGid: directory.sheetGid };
  }

  /**
   * Generates a real, frozen group quick-import plan (D2.1 + D2.2).
   * Strictly 0 remote writes; enforces sandbox allowlist & live account match BEFORE any candidate fetch.
   */
  async previewGroupImport(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly mode: QuickImportJobMode;
    readonly groupId?: string;
    readonly pageIds?: readonly string[];
    readonly recentDays?: number;
    readonly dateFrom?: string | null;
    readonly dateTo?: string | null;
    readonly timeZone?: string | null;
    readonly minLikes?: number;
    readonly historyBackfillMode?: boolean;
    readonly maxCount?: number;
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: QuickImportAudioEngine;
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: BackfillFieldGroup;
    readonly minLikesForAudio?: number;
    readonly autoCreateUnlinked?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<QuickImportJobRecord> {
    this.assertSandboxEnabledForQuickImport();
    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);
    const { directory, masterSheetGid } = this.resolveDirectoryAndMaster(
      params.accountScope,
      params.directoryId,
    );

    const nowMs = this.now();
    const tz = params.timeZone?.trim() || this.timeZone();
    const isHistoryBackfill = Boolean(
      params.historyBackfillMode || (params.dateFrom && params.dateTo),
    );
    const pendingTodoByPageId = buildPendingTodosByPageHelper({
      libraryStore: this.libraryStore,
      groupsStore: this.groupsStore,
      groupImportStore: this.groupImportStore,
      accountScope: params.accountScope,
      directoryId: directory.id,
      nowMs,
    });
    const resolved = resolveMembersForPreviewHelper({
      libraryStore: this.libraryStore,
      groupsStore: this.groupsStore,
      sandbox: this.sandbox,
      accountScope: params.accountScope,
      directory,
      masterSheetGid,
      mode: params.mode,
      ...(params.groupId ? { groupId: params.groupId } : {}),
      ...(params.pageIds ? { pageIds: params.pageIds } : {}),
      ...(params.recentDays !== undefined ? { recentDays: params.recentDays } : {}),
      ...(params.maxCount !== undefined ? { maxCount: params.maxCount } : {}),
      ...(isHistoryBackfill ? { historyBackfillMode: true } : {}),
      ...(params.autoCreateUnlinked !== undefined
        ? { autoCreateUnlinked: params.autoCreateUnlinked }
        : {}),
      pendingTodoByPageId,
      nowMs,
      ...(tz ? { timeZone: tz } : {}),
    });

    const { options, optionsFingerprint, job, hasExecutable } = createQuickImportJobWithStageAB({
      groupImportStore: this.groupImportStore,
      accountScope: params.accountScope,
      directory,
      masterSheetGid,
      resolved,
      previewParams: params,
      tz,
      isHistoryBackfill,
      assertOptionsAllowed: (o) => this.sandbox.assertOptionsAllowedForActiveGrant(o),
      computeOptionsFingerprint: computeUpdateOptionsFingerprint,
      nowMs,
    });

    if (!hasExecutable) {
      this.emitUpdate();
      return job;
    }

    const previewAc = new AbortController();
    this.activePreviewControllers.set(job.id, previewAc);
    const onExternalAbort = () => previewAc.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });
    this.emitUpdate();

    try {
      for (const member of job.members) {
        if (member.status === 'blocked') continue;

        const latestJob = this.groupImportStore.getJob(params.accountScope, job.id);
        if (previewAc.signal.aborted || latestJob?.stopRequestedAtMs !== null) {
          this.markRemainingPreviewMembersStopped(params.accountScope, job.id);
          break;
        }

        this.groupImportStore.updateJob(params.accountScope, job.id, {
          activeMemberId: member.id,
          waitingReason: `正在生成「${member.pageName}」的真实计划（尚未写入）…`,
          nowMs: this.now(),
        });
        this.groupImportStore.updateMember(member.id, {
          waitingReason: '正在读取目标表与候选贴文（尚未写入）…',
          nowMs: this.now(),
        });
        this.emitUpdate();

        try {
          if (
            !member.subSpreadsheetId &&
            (member.subsheetPlanKind === 'create_new' ||
              member.subsheetPlanKind === 'same_name_disambiguated')
          ) {
            await previewAutoCreateMemberForQuickImport({
              rawHost: this.rawHost,
              libraryStore: this.libraryStore,
              writeStore: this.writeStore,
              groupImportStore: this.groupImportStore,
              sandbox: this.sandbox,
              metrics: this.writeService.getMetricsTracker(),
              quota: this.writeService.getQuotaScheduler(),
              accountScope: params.accountScope,
              directory,
              masterSheetGid,
              job,
              member,
              options,
              fetchCandidates: (inp) => this.writeService.fetchCandidatesForUnlinkedPreview(inp),
              enrichPosts: (inp) => this.writeService.enrichPostsForUnlinkedPreview(inp),
              signal: previewAc.signal,
              now: () => this.now(),
              ...(this.timeZone() ? { timeZone: this.timeZone() } : {}),
            });
            this.emitUpdate();
            continue;
          }
          const { batch, preview } = await this.writeService.previewSinglePageUpdate({
            accountScope: params.accountScope,
            pageId: member.pageId,
            options,
            preparePlan: true,
            parentGroupJobId: job.id,
            signal: previewAc.signal,
          });
          const batchMeta = this.writeStore.getBatchInternalMeta(params.accountScope, batch.id);
          const fetchedAtMs = this.now();
          const fetchedLocalYmd = formatLocalCalendarYmd(fetchedAtMs, this.timeZone());
          const truncated = preview.incomingCount >= options.maxCount;
          const previewOutcome = summarizeQuickImportMemberPreviewOutcome({
            newAppendCount: preview.newAppendCount,
            conflictCount: preview.conflictCount,
            conflicts: preview.conflicts,
            historyBackfillMode: isHistoryBackfill,
          });
          const { zeroNewWithConflict, plannedMasterAction, blockedError, previewConflicts } =
            previewOutcome;

          const metrics: QuickImportMemberMetrics = {
            ...createEmptyQuickImportMetrics(),
            previewReadRequests: batch.telemetry.sheetsReadCount,
            quotaWaitCount: batch.telemetry.quotaWaitCount ?? 0,
            quotaWaitMs: batch.telemetry.quotaWaitMs ?? 0,
            candidateFetchCalls: 1,
            enrichCalls: 0,
          };

          this.groupImportStore.updateMember(member.id, {
            status: zeroNewWithConflict ? 'conflict' : 'previewed',
            subsheetPlanKind: zeroNewWithConflict
              ? 'blocked'
              : preview.newAppendCount > 0
                ? 'reuse_existing'
                : 'zero_new_no_create',
            previewBatchId: batch.id,
            previewExpiresAtMs: batchMeta?.previewExpiresAtMs ?? null,
            candidateFetchedAtMs: fetchedAtMs,
            candidateFetchedLocalYmd: fetchedLocalYmd,
            optionsFingerprint: batchMeta?.previewOptionsFingerprint ?? optionsFingerprint,
            candidateCount: preview.incomingCount,
            duplicateCount: preview.skippedUnchangedCount,
            plannedAppendCount: preview.newAppendCount,
            skippedCount: preview.skippedUnchangedCount,
            conflictCount: preview.conflictCount,
            previewConflicts,
            truncated,
            plannedMasterAction,
            ...(zeroNewWithConflict
              ? { subsheetStatus: 'skipped', masterStatus: 'skipped', lastError: blockedError }
              : { lastError: null }),
            waitingReason: null,
            metrics,
            nowMs: fetchedAtMs,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const checkJob = this.groupImportStore.getJob(params.accountScope, job.id);
          if (
            previewAc.signal.aborted ||
            checkJob?.stopRequestedAtMs !== null ||
            msg.includes('PREVIEW_ABORTED') ||
            msg.includes('ABORT')
          ) {
            this.markRemainingPreviewMembersStopped(params.accountScope, job.id);
            break;
          }

          this.groupImportStore.updateMember(member.id, {
            status: isDeterministicQuickImportConflict(msg) ? 'conflict' : 'failed',
            waitingReason: null,
            lastError: msg,
            nowMs: this.now(),
          });

          if (isFatalQuickImportGroupError(msg)) {
            this.groupImportStore.updateJob(params.accountScope, job.id, {
              status: 'failed',
              activeMemberId: null,
              waitingReason: null,
              lastError: msg,
              finishedAtMs: this.now(),
              nowMs: this.now(),
            });
            this.emitUpdate();
            return this.mustGetJob(params.accountScope, job.id);
          }
        }
        this.emitUpdate();
      }

      const settled = this.mustGetJob(params.accountScope, job.id);
      if (settled.stopRequestedAtMs !== null || previewAc.signal.aborted) {
        const finalStopped =
          this.groupImportStore.updateJob(params.accountScope, job.id, {
            status: 'stopped',
            activeMemberId: null,
            waitingReason: null,
            lastError: '计划生成已手动停止，未产生任何远端写入',
            finishedAtMs: this.now(),
            nowMs: this.now(),
          }) ?? settled;
        this.emitUpdate();
        return finalStopped;
      }

      const readyCount = settled.members.filter((m) => m.status === 'previewed').length;
      const finalStatus: QuickImportJobStatus = readyCount > 0 ? 'previewed' : 'failed';
      const updated =
        this.groupImportStore.updateJob(params.accountScope, job.id, {
          status: finalStatus,
          activeMemberId: null,
          waitingReason: readyCount > 0 ? '真实写入计划已就绪，尚未写入，等待确认' : null,
          lastError: readyCount > 0 ? null : '没有可执行的目标页（全部阻断或预览失败）',
          ...(finalStatus === 'failed' ? { finishedAtMs: this.now() } : {}),
          nowMs: this.now(),
        }) ?? settled;
      this.emitUpdate();
      return updated;
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort);
      this.activePreviewControllers.delete(job.id);
    }
  }

  private markRemainingPreviewMembersStopped(accountScope: string, jobId: string): void {
    const job = this.groupImportStore.getJob(accountScope, jobId);
    if (!job) return;
    const nowMs = this.now();
    for (const m of job.members) {
      if (m.status === 'previewing') {
        this.groupImportStore.updateMember(m.id, {
          status: 'stopped',
          waitingReason: null,
          lastError: '预览已停止，未生成计划',
          nowMs,
        });
      }
    }
  }

  /**
   * Single-executor frozen confirmation (D2.3 + D2.4).
   * Atomically claims the previewed job in SQLite so two windows / replay clicks can NEVER double-execute.
   */
  async confirmGroupImport(params: {
    readonly accountScope: string;
    readonly jobId: string;
    readonly confirmSandboxTarget: boolean;
    readonly optionsFingerprint?: string;
    readonly expectedPageIds?: readonly string[];
  }): Promise<QuickImportJobRecord> {
    if (!params.confirmSandboxTarget) {
      throw Error('CONFIRMATION_REQUIRED: 请先在计划预览中明确确认写入');
    }
    this.assertSandboxEnabledForQuickImport();
    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);

    const job = this.groupImportStore.getJob(params.accountScope, params.jobId);
    if (!job) {
      throw Error(`GROUP_JOB_NOT_FOUND: 未找到组任务「${params.jobId}」或不属于当前账号`);
    }
    if (job.stopRequestedAtMs !== null || job.status === 'stopped') {
      throw Error('GROUP_JOB_STOPPED_IRREVERSIBLE: 该任务已终止，禁止启动，请重新预览');
    }
    if (job.confirmedAtMs !== null || job.status !== 'previewed') {
      throw Error(
        'GROUP_CONFIRM_ALREADY_CLAIMED: 该组计划已被确认执行或已失效，禁止重复点击或双窗抢跑',
      );
    }
    if (params.optionsFingerprint && params.optionsFingerprint !== job.optionsFingerprint) {
      throw Error('GROUP_OPTIONS_CHANGED: 参数指纹与已冻结计划不符，拒绝改参确认');
    }
    // Verify master directory is still valid & sandboxed BEFORE claiming
    this.resolveDirectoryAndMaster(params.accountScope, job.directoryId);
    const jobOptions = resolveJobOptionsWithStageAB(job);
    this.sandbox.assertOptionsAllowedForActiveGrant(jobOptions);

    // Atomic SQLite single-executor claim (D07 + Group B):
    // Recompute confirmable members inside BEGIN IMMEDIATE using the server's own clock AFTER
    // the async OAuth wait above. Reject all-expired, reject any clicked-then-expired mismatch
    // (never silently shrink!), preserve frozen full set & exact order, mark already-expired
    // members as `expired` (keeping yesterday's check history untouched), and queue only valid members.
    const claimNowMs = this.now();
    const claimed = this.groupImportStore.tryClaimJobForConfirm(
      params.accountScope,
      job.id,
      job.optionsFingerprint,
      claimNowMs,
      () =>
        validateAndQueueGroupConfirmMembers({
          libraryStore: this.libraryStore,
          writeStore: this.writeStore,
          groupsStore: this.groupsStore,
          groupImportStore: this.groupImportStore,
          sandbox: this.sandbox,
          accountScope: params.accountScope,
          jobId: job.id,
          ...(params.optionsFingerprint ? { optionsFingerprint: params.optionsFingerprint } : {}),
          ...(params.expectedPageIds !== undefined
            ? { expectedPageIds: params.expectedPageIds }
            : {}),
          claimNowMs,
          resolveDirectoryAndMaster: (scope, dirId) => this.resolveDirectoryAndMaster(scope, dirId),
        }),
    );
    if (!claimed) {
      throw Error(
        'GROUP_CONFIRM_ALREADY_CLAIMED: 该组计划已被确认执行或已失效，禁止重复点击或双窗抢跑',
      );
    }
    this.sandbox.consumeScopedGrantPlanOnce(job.id);

    this.groupImportStore.updateJob(params.accountScope, job.id, {
      waitingReason: '已确认计划，正在准备串行执行…',
      nowMs: claimNowMs,
    });
    this.emitUpdate();

    const startedJob = this.mustGetJob(params.accountScope, job.id);
    const runToken = randomUUID();
    this.activeRunTokens.set(job.id, runToken);
    const runPromise = this.runGroupSerialLoop(params.accountScope, job.id, false, runToken)
      .catch((err) => {
        if (!this.isCurrentRunOwner(job.id, runToken)) {
          return this.mustGetJob(params.accountScope, job.id);
        }
        const cur = this.mustGetJob(params.accountScope, job.id);
        if (cur.stopRequestedAtMs !== null) {
          this.markRemainingQueuedMembersStopped(params.accountScope, job.id);
          return this.finalizeGroupJobStatus(params.accountScope, job.id, '任务已手动停止');
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.groupImportStore.updateJob(params.accountScope, job.id, {
          status: 'failed',
          activeMemberId: null,
          waitingReason: null,
          lastError: msg,
          finishedAtMs: this.now(),
          nowMs: this.now(),
        });
        this.emitUpdate();
        return this.mustGetJob(params.accountScope, job.id);
      })
      .finally(() => {
        if (this.isCurrentRunOwner(job.id, runToken)) {
          this.activeRunTokens.delete(job.id);
          this.activeRunPromises.delete(job.id);
          this.activeChildBatchByJob.delete(job.id);
        }
      });
    this.activeRunPromises.set(job.id, runPromise);

    return startedJob;
  }

  private buildRunnerDeps(): GroupImportRunnerDeps {
    return {
      rawHost: this.rawHost,
      libraryStore: this.libraryStore,
      writeStore: this.writeStore,
      groupsStore: this.groupsStore,
      groupImportStore: this.groupImportStore,
      sandbox: this.sandbox,
      writeService: this.writeService,
      activeChildBatchByJob: this.activeChildBatchByJob,
      ...(this.hooks ? { hooks: this.hooks } : {}),
      isCurrentRunOwner: (jobId, runToken) => this.isCurrentRunOwner(jobId, runToken),
      mustGetJob: (accountScope, jobId) => this.mustGetJob(accountScope, jobId),
      emitUpdate: () => this.emitUpdate(),
      assertSandboxEnabledForQuickImport: () => this.assertSandboxEnabledForQuickImport(),
      resolveDirectoryAndMaster: (accountScope, directoryId) =>
        this.resolveDirectoryAndMaster(accountScope, directoryId),
      now: () => this.now(),
      timeZone: () => this.timeZone(),
    };
  }

  private async runGroupSerialLoop(
    accountScope: string,
    jobId: string,
    isResume: boolean,
    runToken: string,
  ): Promise<QuickImportJobRecord> {
    return runGroupSerialLoopImpl(this.buildRunnerDeps(), accountScope, jobId, isResume, runToken);
  }

  private settleMemberFromChildBatch(
    accountScope: string,
    job: QuickImportJobRecord,
    member: QuickImportJobMemberRecord,
    batch: WriteBatchRecord,
  ): { readonly canContinueGroup: boolean; readonly stopReason: string | null } {
    return settleMemberFromChildBatchImpl(this.buildRunnerDeps(), accountScope, job, member, batch);
  }

  private markRemainingQueuedMembersStopped(accountScope: string, jobId: string): void {
    markRemainingQueuedMembersStoppedImpl(this.buildRunnerDeps(), accountScope, jobId);
  }

  private finalizeGroupJobStatus(
    accountScope: string,
    jobId: string,
    stopReason: string | null,
  ): QuickImportJobRecord {
    return finalizeGroupJobStatusImpl(this.buildRunnerDeps(), accountScope, jobId, stopReason);
  }

  pauseGroupJob(accountScope: string, jobId: string): QuickImportJobRecord {
    const job = this.mustGetJob(accountScope, jobId);
    if (job.stopRequestedAtMs !== null || job.status === 'stopped') {
      throw Error('GROUP_JOB_STOPPED_IRREVERSIBLE: 已停止的任务不可暂停');
    }
    if (job.status !== 'running') {
      return job;
    }
    this.groupImportStore.updateJob(accountScope, jobId, {
      pauseRequested: true,
      waitingReason: '已请求暂停：当前在途专页收尾后将停止派发后续专页…',
      nowMs: this.now(),
    });
    this.emitUpdate();
    return this.mustGetJob(accountScope, jobId);
  }

  stopGroupJob(
    accountScope: string,
    jobId: string,
    opts?: { readonly onlyIfUnconfirmed?: boolean },
  ): QuickImportJobRecord {
    const job = this.mustGetJob(accountScope, jobId);
    const changed = stopGroupJobHelper({
      groupImportStore: this.groupImportStore,
      writeStore: this.writeStore,
      accountScope,
      job,
      ...(opts?.onlyIfUnconfirmed !== undefined
        ? { onlyIfUnconfirmed: opts.onlyIfUnconfirmed }
        : {}),
      nowMs: this.now(),
      previewAc: this.activePreviewControllers.get(jobId),
      activeChildId: this.activeChildBatchByJob.get(jobId),
      hasActiveRunToken: this.activeRunTokens.has(jobId),
      stopChildBatch: (batchId) =>
        this.writeService.stopBatch(accountScope, batchId, { expectedParentGroupJobId: jobId }),
      markRemainingQueuedMembersStopped: () =>
        this.markRemainingQueuedMembersStopped(accountScope, jobId),
    });
    if (!changed) return job;
    this.emitUpdate();
    return this.mustGetJob(accountScope, jobId);
  }

  /**
   * Strictly READ-ONLY reconcile (D10 + Group A/C):
   * - Rejects when an active executor/preview/reconcile already owns this job (Case 14).
   * - Rejects unconfirmed / preview-only jobs with 0 side effects (Case 04).
   * - Relinks orphaned execution child batches (never preview batches) and runs idempotent
   *   settlement even when the child batch already completed (Cases 08 & 10, 0 remote writes).
   */
  async reconcileGroupJob(accountScope: string, jobId: string): Promise<QuickImportJobRecord> {
    this.assertSandboxEnabledForQuickImport();
    if (
      this.activeRunTokens.has(jobId) ||
      this.activePreviewControllers.has(jobId) ||
      this.activeReconcileJobs.has(jobId)
    ) {
      throw Error(
        'GROUP_JOB_ACTIVE_EXECUTOR: 该组任务正在执行或核对中，请等待当前步骤结束后再核对',
      );
    }

    const initialJob = this.mustGetJob(accountScope, jobId);
    const childBatchesPre = this.writeStore.listChildBatchesByGroupJob(accountScope, jobId);
    const hasExecutionEvidence = initialJob.members.some(
      (m) =>
        (m.executionBatchId !== null && m.executionBatchId !== m.previewBatchId) ||
        findOrphanExecutionChildBatch(childBatchesPre, m) !== null,
    );
    if (
      initialJob.status === 'previewing' ||
      initialJob.status === 'previewed' ||
      (initialJob.confirmedAtMs === null && !hasExecutionEvidence)
    ) {
      throw Error(
        'GROUP_RECONCILE_NOT_ALLOWED: 任务尚未确认执行且无在途写入依据，请先确认计划或重新预览',
      );
    }

    this.activeReconcileJobs.add(jobId);
    try {
      return await runReconcileGroupJobHelper({
        rawHost: this.rawHost,
        libraryStore: this.libraryStore,
        writeStore: this.writeStore,
        groupImportStore: this.groupImportStore,
        writeService: this.writeService,
        accountScope,
        jobId,
        isActiveOwner: () =>
          this.activeRunTokens.has(jobId) || this.activePreviewControllers.has(jobId),
        mustGetJob: (scope, id) => this.mustGetJob(scope, id),
        resolveDirectoryAndMaster: (scope, dirId) => this.resolveDirectoryAndMaster(scope, dirId),
        settleMemberFromChildBatch: (scope, j, m, b) =>
          this.settleMemberFromChildBatch(scope, j, m, b),
        finalizeGroupJobStatus: (scope, id, err) => this.finalizeGroupJobStatus(scope, id, err),
        now: () => this.now(),
      });
    } finally {
      this.activeReconcileJobs.delete(jobId);
    }
  }

  /**
   * Resumes a confirmed paused / pending_review / master_pending group job (D09 + D10 + Group A).
   * Strictly rejects unconfirmed, stopped, active, or zero-resumable-member jobs.
   */
  async resumeGroupJob(params: {
    readonly accountScope: string;
    readonly jobId: string;
    readonly confirmResume: boolean;
  }): Promise<QuickImportJobRecord> {
    if (!params.confirmResume) {
      throw Error('CONFIRMATION_REQUIRED: 请明确确认继续执行组任务');
    }
    this.assertSandboxEnabledForQuickImport();
    if (
      this.activeRunTokens.has(params.jobId) ||
      this.activePreviewControllers.has(params.jobId) ||
      this.activeReconcileJobs.has(params.jobId)
    ) {
      throw Error('GROUP_RESUME_CONFLICT: 该组任务正在执行或核对中，禁止并发续跑');
    }

    let job = this.mustGetJob(params.accountScope, params.jobId);
    if (job.stopRequestedAtMs !== null || job.status === 'stopped') {
      throw Error('GROUP_JOB_STOPPED_IRREVERSIBLE: 已手动停止的任务不可复活或续跑，请重新预览');
    }
    if (job.confirmedAtMs === null) {
      throw Error('GROUP_NOT_CONFIRMED: 该任务尚未确认执行，禁止直接续跑，请重新预览并确认');
    }
    if (
      job.status === 'running' ||
      job.status === 'previewing' ||
      job.status === 'previewed' ||
      job.status === 'completed'
    ) {
      throw Error('GROUP_RESUME_CONFLICT: 该组任务当前状态不可续跑');
    }
    const hasResumable = job.members.some(
      (m) =>
        m.status === 'queued' ||
        m.status === 'paused' ||
        m.status === 'partial' ||
        m.status === 'master_pending' ||
        m.status === 'pending_review',
    );
    if (!hasResumable) {
      throw Error('GROUP_NOTHING_TO_RESUME: 当前没有可续跑或待重试的专页成员，请重新预览');
    }

    await assertLiveAuthorizedAccountMatches(this.rawHost, params.accountScope);

    // Re-check active mutex AFTER async auth check
    if (
      this.activeRunTokens.has(params.jobId) ||
      this.activePreviewControllers.has(params.jobId) ||
      this.activeReconcileJobs.has(params.jobId)
    ) {
      throw Error('GROUP_RESUME_CONFLICT: 该组任务已被其他执行者接管');
    }

    // Read-only reconcile first if any member has unknown write status!
    const needsReconcile = job.members.some((m) => m.status === 'pending_review');
    if (needsReconcile) {
      job = await this.reconcileGroupJob(params.accountScope, params.jobId);
      if (job.members.some((m) => m.status === 'pending_review')) {
        return job;
      }
      if (job.status === 'completed') {
        return job;
      }
    }

    const claimed = this.groupImportStore.tryClaimJobForResume(
      params.accountScope,
      params.jobId,
      this.now(),
    );
    if (!claimed) {
      throw Error('GROUP_RESUME_CONFLICT: 该组任务当前不可续跑或已被其他请求接管');
    }
    this.emitUpdate();

    const startedJob = this.mustGetJob(params.accountScope, params.jobId);
    const runToken = randomUUID();
    this.activeRunTokens.set(params.jobId, runToken);
    const runPromise = this.runGroupSerialLoop(params.accountScope, params.jobId, true, runToken)
      .catch((err) => {
        if (!this.isCurrentRunOwner(params.jobId, runToken)) {
          return this.mustGetJob(params.accountScope, params.jobId);
        }
        const cur = this.mustGetJob(params.accountScope, params.jobId);
        if (cur.stopRequestedAtMs !== null) {
          this.markRemainingQueuedMembersStopped(params.accountScope, params.jobId);
          return this.finalizeGroupJobStatus(params.accountScope, params.jobId, '任务已手动停止');
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.groupImportStore.updateJob(params.accountScope, params.jobId, {
          status: 'failed',
          activeMemberId: null,
          waitingReason: null,
          lastError: msg,
          finishedAtMs: this.now(),
          nowMs: this.now(),
        });
        this.emitUpdate();
        return this.mustGetJob(params.accountScope, params.jobId);
      })
      .finally(() => {
        if (this.isCurrentRunOwner(params.jobId, runToken)) {
          this.activeRunTokens.delete(params.jobId);
          this.activeRunPromises.delete(params.jobId);
          this.activeChildBatchByJob.delete(params.jobId);
        }
      });
    this.activeRunPromises.set(params.jobId, runPromise);

    return startedJob;
  }

  private mustGetJob(accountScope: string, jobId: string): QuickImportJobRecord {
    const job = this.groupImportStore.getJob(accountScope, jobId);
    if (!job) throw Error(`GROUP_JOB_NOT_FOUND: ${jobId}`);
    return job;
  }
}
