import { randomUUID } from 'node:crypto';
import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import type { AdapterExtractResult, PlatformPostAdapter } from './adapters/adapter.js';
import type { CrawlRiskLedgerStore } from './crawl-risk-limits.js';
import { createFacebookAdapter } from './adapters/fb-adapter.js';
import { createInstagramAdapter } from './adapters/ig-adapter.js';
import { createTikTokAdapter } from './adapters/tt-adapter.js';
import { createYouTubeAdapter } from './adapters/yt-adapter.js';
import {
  formatCompletionBillSummary,
  formatQuickExportStageSummary,
} from './directory-pipeline-helpers.js';
import { resolveWarningsForPost, runEnrichmentPipeline } from './enrichment-pipeline.js';
import { partitionFacebookProfileCandidates } from '../shared/fb-page-attribution.js';
import { runDynamicPlatformCarrierPool } from './platform-carrier-pool.js';
import { resolveEffectiveEnrichOptions } from './sheet-matcher.js';
import {
  findExistingRowNumber,
  loadSubSheetExistingRowIndex,
  resolveTargetSheetTab,
  writePostsToGoogleSheet,
  type SubSheetExistingIndex,
} from './sheets-sink.js';
import type { PostExporterStore } from './store.js';
import {
  STANDARD_17_COLUMNS,
  isReelPost,
  resolveCrawlLimitPlan,
  resolveEnrichPolicyDefaults,
  type CreateExportJobRequest,
  type ExportJobItemRecord,
  type ExportJobRecord,
  type ExportJobStatus,
} from './types.js';
import {
  buildPlatformRoutingPlan,
  createRiskLedgerExtractionTracker,
  extractViaTabWorkerOrMockAdapter,
  prepareWorkerProfiles,
  resolvePlatformCandidatesWithServices,
  resolveServiceReadyByPlatform,
  runHybridProfileWorker,
  type RiskLedgerExtractionTracker,
} from './worker-routing.js';

interface QuickExportRoutingItem {
  readonly itemId: string;
  readonly platform: PostPlatform;
  readonly item: ExportJobItemRecord;
}

interface ActiveJobRuntime {
  readonly jobId: string;
  readonly controller: AbortController;
  readonly activeProfiles: Set<string>;
}

export interface PostExporterJobRunnerOptions {
  readonly interTargetDelayMs?: number | ((platform: PostPlatform) => number);
  readonly tiktokWarmupSettleMs?: number;
  readonly workerNotRegisteredRetryMs?: number;
  readonly itemIdleTimeoutMs?: number;
  readonly itemMaxTotalTimeoutMs?: number;
  readonly riskLedger?: CrawlRiskLedgerStore;
}

export class PostExporterJobRunner {
  private readonly adapters: Readonly<Record<PostPlatform, PlatformPostAdapter>>;
  private readonly activeJobs = new Map<string, ActiveJobRuntime>();
  private readonly externalActiveProfileCheckers = new Set<(profileId: string) => boolean>();

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: PostExporterStore,
    adaptersOverride?: Partial<Record<PostPlatform, PlatformPostAdapter>>,
    private readonly options: PostExporterJobRunnerOptions = {},
  ) {
    this.adapters = {
      facebook: adaptersOverride?.facebook ?? createFacebookAdapter(),
      instagram: adaptersOverride?.instagram ?? createInstagramAdapter(),
      youtube: adaptersOverride?.youtube ?? createYouTubeAdapter(),
      tiktok: adaptersOverride?.tiktok ?? createTikTokAdapter(),
    };
  }

  hasActiveExecution(): boolean {
    return this.activeJobs.size > 0;
  }

  getActiveJobIds(): string[] {
    return [...this.activeJobs.keys()];
  }

  getActiveProfileIds(): string[] {
    const ids = new Set<string>();
    for (const active of this.activeJobs.values()) {
      for (const pid of active.activeProfiles) {
        ids.add(pid);
      }
    }
    return [...ids];
  }

  registerExternalActiveProfileChecker(checker: (profileId: string) => boolean): () => void {
    this.externalActiveProfileCheckers.add(checker);
    return () => {
      this.externalActiveProfileCheckers.delete(checker);
    };
  }

  isProfileActiveInPlugin(profileId: string): boolean {
    if (this.isProfileRunning(profileId)) return true;
    for (const checker of this.externalActiveProfileCheckers) {
      if (checker(profileId)) return true;
    }
    return false;
  }

  getStore(): PostExporterStore {
    return this.store;
  }

  getAdapter(platform: PostPlatform): PlatformPostAdapter {
    return this.adapters[platform];
  }

  getRiskLedger(): CrawlRiskLedgerStore | undefined {
    return this.options.riskLedger;
  }

  isProfileRunning(profileId: string): boolean {
    for (const active of this.activeJobs.values()) {
      if (active.activeProfiles.has(profileId)) return true;
    }
    return false;
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    const targetSet = new Set(profileIds);
    for (const active of this.activeJobs.values()) {
      for (const pid of active.activeProfiles) {
        if (targetSet.has(pid)) {
          await this.stopJob(active.jobId, '用户停止了相关配置文件任务');
          break;
        }
      }
    }
  }

  async stopAll(reason = '插件卸载停止全部导出任务'): Promise<void> {
    const ids = [...this.activeJobs.keys()];
    for (const id of ids) {
      await this.stopJob(id, reason);
    }
  }

  async stopJob(jobId: string, reason = '任务已被手动停止'): Promise<ExportJobRecord | null> {
    const active = this.activeJobs.get(jobId);
    if (active) {
      active.controller.abort(reason);
    }
    const existing = this.store.getJob(jobId);
    if (!existing) return null;
    if (existing.status === 'queued' || existing.status === 'running') {
      this.store.updateJob(jobId, {
        status: 'stopped',
        lastError: reason,
        finishedAtMs: Date.now(),
      });
      this.host.events.emit('post-exporter-updated');
    }
    return this.store.getJob(jobId);
  }

  async createAndStartJob(req: CreateExportJobRequest): Promise<{
    job: ExportJobRecord;
    items: ExportJobItemRecord[];
  }> {
    const adapter = this.adapters[req.platform];
    if (adapter.supportedModes && !adapter.supportedModes.includes(req.mode)) {
      throw Error(`${req.platform} 平台不支持「小组」模式，请改用单贴、批量或主页模式`);
    }
    const now = Date.now();
    const limitPlan = resolveCrawlLimitPlan({
      limitMode: req.limitMode,
      recentDays: req.recentDays,
      maxCount: req.maxCount,
      dateFrom: req.dateFrom,
      dateTo: req.dateTo,
      nowMs: now,
    });
    const jobId = `exp_${now.toString(36)}_${randomUUID().slice(0, 8)}`;

    const uniqueUrls: string[] = [];
    for (const raw of req.urls) {
      const clean = raw.trim();
      if (clean && !uniqueUrls.includes(clean)) uniqueUrls.push(clean);
    }
    if (uniqueUrls.length === 0) {
      throw Error('请至少提供 1 个有效的目标链接');
    }

    const items: ExportJobItemRecord[] = uniqueUrls.map((targetUrl, idx) => ({
      id: `${jobId}_item_${idx + 1}`,
      jobId,
      targetUrl,
      status: adapter.enabled ? 'pending' : 'failed',
      assignedProfileId: null,
      extractedCount: 0,
      errorMessage: adapter.enabled ? null : 'PLATFORM_ADAPTER_DISABLED',
      updatedAtMs: now,
    }));

    const disabledErrorMessage = adapter.enabled ? null : `${req.platform} 导出适配器当前未启用`;

    const job: ExportJobRecord = {
      id: jobId,
      platform: req.platform,
      mode: req.mode,
      urls: uniqueUrls,
      dateFrom: limitPlan.dateFrom,
      dateTo: limitPlan.dateTo,
      limitMode: limitPlan.limitMode,
      recentDays: limitPlan.recentDays,
      maxCount: limitPlan.maxCount,
      minLikes: req.minLikes,
      onlyReels: req.onlyReels,
      duplicatePolicy: req.duplicatePolicy ?? 'update_metrics',
      taskKind: 'quick-export',
      profileIds: [...req.profileIds],
      enrich: req.enrich,
      presetId: req.presetId,
      customColumns: req.customColumns ?? null,
      sheets: req.sheets ?? null,
      status: adapter.enabled ? 'queued' : 'failed',
      totalTargets: items.length,
      completedTargets: 0,
      extractedPosts: 0,
      enrichedPosts: 0,
      warningCount: 0,
      lastError: disabledErrorMessage,
      createdAtMs: now,
      updatedAtMs: now,
      finishedAtMs: adapter.enabled ? null : now,
    };

    this.store.createJob(job, items);
    this.host.events.emit('post-exporter-updated');

    if (adapter.enabled) {
      void this.executeJob(jobId).catch((err) => {
        this.host.log('ERROR', 'EXPORT_JOB_UNHANDLED', {
          reason: err instanceof Error ? err.message : String(err),
          data: { jobId },
        });
      });
    }

    const saved = this.store.getJob(jobId) ?? job;
    return { job: saved, items: this.store.listJobItems(jobId) };
  }

  async retryFailedQuickExportJob(sourceJobId: string): Promise<{
    job: ExportJobRecord;
    items: ExportJobItemRecord[];
    retriedCount: number;
    sourceJobId: string;
  }> {
    const sourceJob = this.store.getJob(sourceJobId);
    if (!sourceJob) {
      throw Error('JOB_NOT_FOUND');
    }
    if (sourceJob.status === 'queued' || sourceJob.status === 'running') {
      throw Error('任务仍在运行中，请先停止后再重试失败项');
    }
    const retryableItems = this.store.listRetryableJobItems(sourceJobId);
    if (retryableItems.length === 0) {
      throw Error('NO_FAILED_ITEMS');
    }
    const urls = [...new Set(retryableItems.map((it) => it.targetUrl.trim()).filter(Boolean))];
    if (urls.length === 0) {
      throw Error('NO_FAILED_ITEMS');
    }

    const started = await this.createAndStartJob({
      platform: sourceJob.platform,
      mode: sourceJob.mode,
      urls,
      ...(sourceJob.limitMode ? { limitMode: sourceJob.limitMode } : {}),
      ...(sourceJob.recentDays !== undefined && sourceJob.recentDays !== null
        ? { recentDays: sourceJob.recentDays }
        : {}),
      ...(sourceJob.dateFrom ? { dateFrom: sourceJob.dateFrom } : {}),
      ...(sourceJob.dateTo ? { dateTo: sourceJob.dateTo } : {}),
      maxCount: sourceJob.maxCount,
      ...(sourceJob.minLikes !== undefined ? { minLikes: sourceJob.minLikes } : {}),
      ...(sourceJob.onlyReels !== undefined ? { onlyReels: sourceJob.onlyReels } : {}),
      ...(sourceJob.duplicatePolicy ? { duplicatePolicy: sourceJob.duplicatePolicy } : {}),
      profileIds: [...sourceJob.profileIds],
      enrich: sourceJob.enrich,
      presetId: sourceJob.presetId,
      ...(sourceJob.customColumns && sourceJob.customColumns.length > 0
        ? { customColumns: [...sourceJob.customColumns] }
        : {}),
      sheets: sourceJob.sheets,
    });
    return {
      job: started.job,
      items: started.items,
      retriedCount: started.items.length,
      sourceJobId,
    };
  }

  async resolveCandidateProfiles(requestedIds: readonly string[]): Promise<string[]> {
    const allProfiles = await this.host.profiles.list();
    const agentCapable = allProfiles.filter((p) => p.supportsTabWorkers || p.supportsAgentBrowser);
    if (requestedIds.length > 0) {
      const validIds = new Set(agentCapable.map((p) => p.id));
      const filtered = requestedIds.filter((id) => validIds.has(id));
      return this.host.workboard.sortTargetsOnlineFirst(filtered);
    }
    const readyOnline = agentCapable.filter((p) => p.readyForTasks);
    if (readyOnline.length > 0) {
      return this.host.workboard.sortTargetsOnlineFirst(readyOnline.map((p) => p.id));
    }
    const online = agentCapable.filter((p) => p.online);
    return this.host.workboard.sortTargetsOnlineFirst(online.map((p) => p.id));
  }

  async resolveProfilesForPlatform(
    platform: PostPlatform,
    requestedIds: readonly string[],
  ): Promise<{ profiles: string[]; configuredButOffline: boolean }> {
    const base = await this.resolveCandidateProfiles(requestedIds);
    return resolvePlatformCandidatesWithServices(
      this.host,
      this.store,
      platform,
      base,
      requestedIds,
    );
  }

  async resolveProfileForCapability(
    cap: 'ocrTranslate' | 'notebooklm',
    fallbackProfileId?: string,
    options?: { readonly allowGoogleTranslateFallback?: boolean },
  ): Promise<string | undefined> {
    if (cap === 'notebooklm') {
      const readyIds = await this.host.services
        ?.getReadyProfileIds('notebooklm')
        .catch((): string[] => []);
      if (readyIds && readyIds.length > 0) {
        if (fallbackProfileId && readyIds.includes(fallbackProfileId)) {
          return fallbackProfileId;
        }
        if (readyIds[0]) return readyIds[0];
      }
    } else {
      const lensIds = await this.host.services
        ?.getReadyProfileIds('google-lens')
        .catch((): string[] => []);
      if (lensIds && lensIds.length > 0) {
        if (fallbackProfileId && lensIds.includes(fallbackProfileId)) {
          return fallbackProfileId;
        }
        if (lensIds[0]) return lensIds[0];
      }
      if (options?.allowGoogleTranslateFallback !== false) {
        const gtIds = await this.host.services
          ?.getReadyProfileIds('google-translate')
          .catch((): string[] => []);
        if (gtIds && gtIds.length > 0) {
          if (fallbackProfileId && gtIds.includes(fallbackProfileId)) {
            return fallbackProfileId;
          }
          if (gtIds[0]) return gtIds[0];
        }
      }
    }
    const rules = this.store.listCarrierRules();
    const allowedIds = new Set(rules.filter((r) => r.capabilities[cap]).map((r) => r.profileId));
    if (allowedIds.size > 0) {
      const candidates = await this.resolveCandidateProfiles([]);
      const onlineMatch = candidates.find((id) => allowedIds.has(id));
      if (onlineMatch) return onlineMatch;
    }
    return fallbackProfileId;
  }

  private async executeJob(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) return;
    const adapter = this.adapters[job.platform];
    if (!adapter.enabled) {
      this.store.updateJob(jobId, {
        status: 'failed',
        lastError: 'PLATFORM_ADAPTER_PHASE2_NOT_YET_ENABLED',
        finishedAtMs: Date.now(),
      });
      this.host.events.emit('post-exporter-updated');
      return;
    }

    const jobCtrl = new AbortController();
    const onHostAbort = () => jobCtrl.abort('PLUGIN_DEACTIVATED');
    if (this.host.signal.aborted) jobCtrl.abort('PLUGIN_DEACTIVATED');
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    const activeRuntime: ActiveJobRuntime = {
      jobId,
      controller: jobCtrl,
      activeProfiles: new Set<string>(),
    };
    this.activeJobs.set(jobId, activeRuntime);

    let reservedProfiles: string[] = [];
    try {
      const items = this.store.listJobItems(jobId);
      const candidates = await this.resolveCandidateProfiles(job.profileIds);
      if (candidates.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: '未找到在线且支持受控浏览器会话的 Chrome 配置文件，请先启动至少一个浏览器窗口',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('post-exporter-updated');
        return;
      }

      const carrierRules = this.store.listCarrierRules();
      const serviceReadyByPlatform = await resolveServiceReadyByPlatform(this.host);
      const routingSpecs: QuickExportRoutingItem[] = items.map((item) => ({
        itemId: item.id,
        platform: job.platform,
        item,
      }));
      const routing = buildPlatformRoutingPlan(
        routingSpecs,
        carrierRules,
        candidates,
        job.profileIds,
        serviceReadyByPlatform,
        { allowDeferredPlatformCarriers: true },
      );

      if (routing.dispatchable.length === 0 || routing.neededProfiles.length === 0) {
        const { configuredButOffline } = await this.resolveProfilesForPlatform(
          job.platform,
          job.profileIds,
        );
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: configuredButOffline
            ? `平台 ${job.platform} 已分配的 Chrome 载体当前均离线，请先启动对应浏览器或调整载体分配`
            : '未找到在线且支持受控浏览器会话的 Chrome 配置文件，请先启动至少一个浏览器窗口',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('post-exporter-updated');
        return;
      }

      const nonBusyInitial = routing.neededProfiles.filter(
        (pid) => !this.isProfileActiveInPlugin(pid),
      );
      if (nonBusyInitial.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: '所选 Chrome 配置文件当前均被其他任务占用，请稍后重试',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('post-exporter-updated');
        return;
      }

      const unthrottledInitial = this.options.riskLedger
        ? nonBusyInitial.filter(
            (pid) => this.options.riskLedger?.canUseCarrier(pid, job.platform).allowed !== false,
          )
        : nonBusyInitial;
      const initialDispatchPool =
        unthrottledInitial.length > 0 ? unthrottledInitial : nonBusyInitial;

      const dispatch = await prepareWorkerProfiles(this.host, initialDispatchPool);
      reservedProfiles = dispatch.reservedLegacyProfiles;
      if (dispatch.workerProfiles.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: '所选 Chrome 配置文件当前均被其他任务占用，请稍后重试',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('post-exporter-updated');
        return;
      }

      this.store.updateJob(jobId, { status: 'running', lastError: null });
      this.host.events.emit('post-exporter-updated');

      // Recompute crawl bounds via the single shared resolver; preserve dateFrom/dateTo if a legacy
      // persisted job stored dateFrom/dateTo alongside limitMode='max_count'.
      const hasLegacyExplicitDates =
        job.limitMode === 'max_count' && Boolean(job.dateFrom || job.dateTo);
      const effectiveRunLimit = resolveCrawlLimitPlan({
        limitMode: hasLegacyExplicitDates ? 'date_range' : job.limitMode,
        recentDays: job.recentDays,
        maxCount: job.maxCount,
        dateFrom: job.dateFrom,
        dateTo: job.dateTo,
        nowMs: job.createdAtMs,
      });
      const dateFromMs = effectiveRunLimit.dateFromMs;
      const dateToMs = effectiveRunLimit.dateToMs;

      let completedTargets = 0;
      let extractedPosts = 0;
      let enrichedPosts = 0;
      let warningCount = 0;
      let securityStopStatus: ExportJobStatus | null = null;
      let securityStopReason: string | null = null;
      let lastClaimDeniedReason: string | null = null;
      const jobCollectedPosts: UnifiedPostRecord[] = [];

      const workerProfiles = dispatch.workerProfiles.slice(0, Math.max(1, items.length));
      const selectedWorkerSet = new Set(workerProfiles);
      const excessLegacy = reservedProfiles.filter((pid) => !selectedWorkerSet.has(pid));
      if (excessLegacy.length > 0) {
        this.host.workboard.releaseReservation(excessLegacy);
        reservedProfiles = reservedProfiles.filter((pid) => selectedWorkerSet.has(pid));
      }
      routing.setActiveWorkers(workerProfiles);

      const absorbExtractResult = (
        item: ExportJobItemRecord,
        extractRes: AdapterExtractResult,
        riskTracker: RiskLedgerExtractionTracker,
      ): void => {
        const effectiveWarnings = [...extractRes.warnings];
        let safePosts = extractRes.posts;
        if (job.platform === 'facebook' && job.mode === 'profile' && safePosts.length > 0) {
          const part = partitionFacebookProfileCandidates(
            safePosts,
            item.targetUrl,
            extractRes.resolvedTargetOwnerId,
          );
          safePosts = part.accepted;
          for (const conflict of part.attributionConflicts) {
            effectiveWarnings.push(
              `归属待核对(${conflict.post.postId}): ${conflict.evaluation.message ?? '作者或链接与目标专页不一致'}`,
            );
          }
        }
        warningCount += effectiveWarnings.length;
        riskTracker.recordFinalResult(extractRes, safePosts.length);

        if (
          extractRes.status === 'VERIFICATION_REQUIRED' ||
          extractRes.status === 'LOGIN_REQUIRED'
        ) {
          const isVerify = extractRes.status === 'VERIFICATION_REQUIRED';
          securityStopStatus = isVerify ? 'verification_required' : 'login_required';
          securityStopReason =
            extractRes.errorMessage ??
            (isVerify ? '触发平台安全验证，已立即停止' : '触发登录门禁，已立即停止');
          this.store.updateJobItem(item.id, {
            status: securityStopStatus,
            extractedCount: safePosts.length,
            errorMessage: securityStopReason,
          });
          if (safePosts.length > 0) {
            for (const p of safePosts) {
              this.store.upsertPost(p, jobId, effectiveWarnings);
              jobCollectedPosts.push(p);
            }
            extractedPosts += safePosts.length;
          }
          jobCtrl.abort(securityStopStatus);
          return;
        }

        if (extractRes.status !== 'OK') {
          if (
            extractRes.partialRecoverable &&
            (safePosts.length > 0 || (extractRes.attributionConflicts?.length ?? 0) > 0)
          ) {
            const existingCp = this.store.getItemCheckpoint(item.id);
            const reasonMsg = extractRes.errorMessage ?? extractRes.status;
            this.store.saveItemCheckpoint({
              itemId: item.id,
              jobId,
              platform: job.platform,
              targetUrl: item.targetUrl,
              round: existingCp?.round ?? 0,
              status: jobCtrl.signal.aborted ? 'interrupted' : 'recoverable',
              resolvedTargetOwnerId: extractRes.resolvedTargetOwnerId ?? null,
              posts: safePosts,
              attributionConflicts: extractRes.attributionConflicts ?? [],
              lastError: reasonMsg,
            });
            if (jobCtrl.signal.aborted) {
              this.store.updateJobItem(item.id, {
                status: 'skipped',
                extractedCount: safePosts.length,
                errorMessage: `任务已停止，已保留 ${safePosts.length} 条本地可恢复候选（未直接结算）`,
              });
            } else {
              completedTargets += 1;
              this.store.updateJobItem(item.id, {
                status: 'failed',
                extractedCount: safePosts.length,
                errorMessage: `${reasonMsg}（已保留 ${safePosts.length} 条本地可恢复候选，未直接结算写表）`,
              });
            }
            return;
          }
          completedTargets += 1;
          this.store.updateJobItem(item.id, {
            status: 'failed',
            extractedCount: 0,
            errorMessage: extractRes.errorMessage ?? extractRes.status,
          });
          return;
        }

        const minLikesThreshold = job.minLikes ?? 0;
        let filteredPosts = job.onlyReels ? safePosts.filter(isReelPost) : safePosts;
        if (minLikesThreshold > 0) {
          filteredPosts = filteredPosts.filter((p) => (p.likesCount ?? 0) >= minLikesThreshold);
        }
        for (const post of filteredPosts) {
          this.store.upsertPost(post, jobId, effectiveWarnings);
          jobCollectedPosts.push(post);
        }
        this.store.markItemCheckpointStatus(item.id, 'completed');
        completedTargets += 1;
        extractedPosts += filteredPosts.length;
        this.store.updateJobItem(item.id, {
          status: 'completed',
          extractedCount: filteredPosts.length,
          errorMessage: effectiveWarnings[0] ?? null,
        });
      };

      const itemTimeoutMs =
        this.options.itemIdleTimeoutMs ??
        (job.mode === 'profile' || job.mode === 'group' ? 300_000 : 90_000);
      const itemMaxTotalTimeoutMs =
        this.options.itemMaxTotalTimeoutMs ??
        (job.mode === 'profile' || job.mode === 'group'
          ? Math.max(itemTimeoutMs, 1_200_000)
          : Math.max(itemTimeoutMs, 300_000));
      const configuredDelay = this.options.interTargetDelayMs;
      const interTargetDelayFn =
        configuredDelay === undefined
          ? undefined
          : typeof configuredDelay === 'function'
            ? configuredDelay
            : () => Math.max(0, Math.trunc(configuredDelay));
      const poolResult = await runDynamicPlatformCarrierPool<QuickExportRoutingItem>({
        host: this.host,
        routing,
        requestedProfileIds: job.profileIds,
        initialWorkerProfiles: workerProfiles,
        jobSignal: jobCtrl.signal,
        isStopped: () => Boolean(securityStopStatus),
        isProfileActiveInPlugin: (pid) => this.isProfileActiveInPlugin(pid),
        canProfileServePlatform: (pid, plat) => {
          if (!this.host.services && carrierRules.length > 0) {
            const configuredForPlat = carrierRules
              .filter((r) => r.platforms[plat])
              .map((r) => r.profileId);
            if (configuredForPlat.length > 0 && !configuredForPlat.includes(pid)) {
              return false;
            }
          }
          if (this.options.riskLedger) {
            const check = this.options.riskLedger.canUseCarrier(pid, plat, Date.now());
            if (!check.allowed) {
              lastClaimDeniedReason = check.message ?? check.reason ?? lastClaimDeniedReason;
              return false;
            }
          }
          return true;
        },
        getRemainingUnservedCount: () => routing.getUnclaimedPendingCount(),
        createWorkerPromise: async (profileId) => {
          activeRuntime.activeProfiles.add(profileId);
          try {
            await runHybridProfileWorker<QuickExportRoutingItem>({
              host: this.host,
              profileId,
              purpose: `post-exporter:${jobId}`,
              jobSignal: jobCtrl.signal,
              isStopped: () => Boolean(securityStopStatus) || routing.isProfileTripped(profileId),
              claimNext: () => routing.claimNextForProfile(profileId),
              requeueItem: (wrapped) => {
                routing.requeue(wrapped, { fromProfileId: profileId });
              },
              waitForNextItem: (sig) => routing.waitForNextItem(profileId, sig),
              ...(interTargetDelayFn
                ? { getInterTargetDelayMs: (platform) => interTargetDelayFn(platform) }
                : {}),
              ...(this.options.tiktokWarmupSettleMs !== undefined
                ? { tiktokWarmupSettleMs: this.options.tiktokWarmupSettleMs }
                : interTargetDelayFn
                  ? { tiktokWarmupSettleMs: 0 }
                  : {}),
              ...(this.options.workerNotRegisteredRetryMs !== undefined
                ? { workerNotRegisteredRetryMs: this.options.workerNotRegisteredRetryMs }
                : interTargetDelayFn
                  ? { workerNotRegisteredRetryMs: 0 }
                  : {}),
              getTimeoutMs: () => itemTimeoutMs,
              getMaxTotalTimeoutMs: () => itemMaxTotalTimeoutMs,
              ...(this.options.riskLedger
                ? {
                    canClaimOnProfile: (claimProfileId: string) => {
                      const check = this.options.riskLedger?.canUseCarrier(
                        claimProfileId,
                        job.platform,
                      );
                      if (!check || check.allowed) return { allowed: true };
                      const reasonText = check.message ?? check.reason ?? 'CRAWL_THROTTLED';
                      lastClaimDeniedReason = reasonText;
                      return {
                        allowed: false,
                        reason: reasonText,
                        ...(check.cooldownRemainingMs > 0
                          ? { cooldownMs: check.cooldownRemainingMs }
                          : {}),
                      };
                    },
                  }
                : {}),
              getTargetSpec: (wrapped) => ({
                platform: job.platform,
                mode: job.mode,
                targetUrl: wrapped.item.targetUrl,
              }),
              onWorkerStart: () => {
                activeRuntime.activeProfiles.add(profileId);
              },
              onWorkerEnd: () => {
                activeRuntime.activeProfiles.delete(profileId);
                routing.markWorkerExited(profileId);
              },
              onItemStart: (wrapped) => {
                this.store.updateJobItem(wrapped.item.id, {
                  status: 'running',
                  assignedProfileId: profileId,
                  errorMessage: null,
                });
                this.host.events.emit('post-exporter-updated');
              },
              runWithTabWorker: async (
                wrapped,
                handle,
                itemSignal,
                navigateToTarget,
                reportProgress,
              ) => {
                const riskTracker = createRiskLedgerExtractionTracker(
                  this.options.riskLedger,
                  profileId,
                  job.platform,
                );
                const extractRes = await extractViaTabWorkerOrMockAdapter({
                  adapter,
                  profileId,
                  handle,
                  mode: job.mode,
                  targetUrl: wrapped.item.targetUrl,
                  dateFromMs,
                  dateToMs,
                  maxCount: job.maxCount,
                  ...(job.minLikes !== undefined ? { minLikes: job.minLikes } : {}),
                  onlyReels: Boolean(job.onlyReels),
                  signal: itemSignal,
                  ...(navigateToTarget ? { navigateToTarget } : {}),
                  onPageOutcome: riskTracker.onPageOutcome,
                  onProgress: (count: number, progressToken?: string) => {
                    reportProgress?.(progressToken ?? count);
                    this.store.updateJobItem(wrapped.item.id, { extractedCount: count });
                  },
                  onCheckpoint: (snapshot) => {
                    reportProgress?.(snapshot.posts.length);
                    this.store.saveItemCheckpoint({
                      itemId: wrapped.item.id,
                      jobId,
                      platform: job.platform,
                      targetUrl: wrapped.item.targetUrl,
                      round: snapshot.round,
                      status: 'in_progress',
                      resolvedTargetOwnerId: snapshot.resolvedTargetOwnerId ?? null,
                      posts: snapshot.posts,
                      attributionConflicts: snapshot.attributionConflicts ?? [],
                      stopReason: snapshot.stopReason ?? snapshot.coverage?.stopReason ?? null,
                      earliestPublishedAtIso:
                        snapshot.coverage?.earliestFoundPublishedAtIso ?? null,
                      requestedDateFromIso: snapshot.coverage?.requestedDateFromIso ?? null,
                      pendingGapFromIso: snapshot.coverage?.pendingDateGapFromIso ?? null,
                      pendingGapToIso: snapshot.coverage?.pendingDateGapToIso ?? null,
                    });
                  },
                });
                absorbExtractResult(wrapped.item, extractRes, riskTracker);
              },
              runWithLegacySession: async (wrapped, session, itemSignal, reportProgress) => {
                const riskTracker = createRiskLedgerExtractionTracker(
                  this.options.riskLedger,
                  profileId,
                  job.platform,
                );
                const extractRes = await adapter.extract({
                  mode: job.mode,
                  targetUrl: wrapped.item.targetUrl,
                  dateFromMs,
                  dateToMs,
                  maxCount: job.maxCount,
                  onlyReels: Boolean(job.onlyReels),
                  session,
                  signal: itemSignal,
                  onProgress: (count: number, progressToken?: string) => {
                    reportProgress?.(progressToken ?? count);
                    this.store.updateJobItem(wrapped.item.id, { extractedCount: count });
                  },
                  onCheckpoint: (snapshot) => {
                    reportProgress?.(snapshot.posts.length);
                    this.store.saveItemCheckpoint({
                      itemId: wrapped.item.id,
                      jobId,
                      platform: job.platform,
                      targetUrl: wrapped.item.targetUrl,
                      round: snapshot.round,
                      status: 'in_progress',
                      resolvedTargetOwnerId: snapshot.resolvedTargetOwnerId ?? null,
                      posts: snapshot.posts,
                      attributionConflicts: snapshot.attributionConflicts ?? [],
                      stopReason: snapshot.stopReason ?? snapshot.coverage?.stopReason ?? null,
                      earliestPublishedAtIso:
                        snapshot.coverage?.earliestFoundPublishedAtIso ?? null,
                      requestedDateFromIso: snapshot.coverage?.requestedDateFromIso ?? null,
                      pendingGapFromIso: snapshot.coverage?.pendingDateGapFromIso ?? null,
                      pendingGapToIso: snapshot.coverage?.pendingDateGapToIso ?? null,
                    });
                  },
                });
                absorbExtractResult(wrapped.item, extractRes, riskTracker);
              },
              onItemAbortedByJob: (wrapped, msg) => {
                this.store.markItemCheckpointStatus(wrapped.item.id, 'interrupted', msg);
                this.store.updateJobItem(wrapped.item.id, {
                  status: 'skipped',
                  errorMessage: msg,
                });
              },
              onItemFailed: (wrapped, msg) => {
                this.store.markItemCheckpointStatus(wrapped.item.id, 'recoverable', msg);
                completedTargets += 1;
                this.store.updateJobItem(wrapped.item.id, {
                  status: 'failed',
                  errorMessage: msg,
                });
              },
              onItemFinally: (wrapped) => {
                routing.markItemSettled(wrapped.itemId, profileId);
                this.store.updateJob(jobId, {
                  completedTargets,
                  extractedPosts,
                  enrichedPosts,
                  warningCount,
                });
                this.host.events.emit('post-exporter-updated');
              },
            });
          } finally {
            activeRuntime.activeProfiles.delete(profileId);
            routing.markWorkerExited(profileId);
          }
        },
      });

      const unservedItems = routing.drainUnservedPendingItems();
      if (unservedItems.length > 0) {
        if (!jobCtrl.signal.aborted && !securityStopStatus) {
          for (const wrapped of unservedItems) {
            completedTargets += 1;
            this.store.updateJobItem(wrapped.item.id, {
              status: 'failed',
              errorMessage:
                lastClaimDeniedReason ??
                `平台 ${wrapped.platform} 在任务结束前始终无可用就绪载体（载体当前均离线）`,
            });
          }
        } else {
          for (const wrapped of unservedItems) {
            this.store.updateJobItem(wrapped.item.id, {
              status: 'skipped',
              errorMessage: securityStopReason ?? '任务已停止',
            });
          }
        }
        this.store.updateJob(jobId, {
          completedTargets,
          extractedPosts,
          enrichedPosts,
          warningCount,
        });
        this.host.events.emit('post-exporter-updated');
      }

      if (!jobCtrl.signal.aborted && !securityStopStatus && this.options.riskLedger) {
        const leftoverPending = this.store
          .listJobItems(jobId)
          .filter((it) => it.status === 'pending');
        if (leftoverPending.length > 0) {
          const throttleMsg =
            lastClaimDeniedReason ?? '可用载体均已触达风控冷却或每日软上限，无法继续采集';
          for (const pendingItem of leftoverPending) {
            completedTargets += 1;
            this.store.updateJobItem(pendingItem.id, {
              status: 'failed',
              errorMessage: throttleMsg,
            });
          }
          this.store.updateJob(jobId, {
            completedTargets,
            extractedPosts,
            enrichedPosts,
            warningCount,
          });
          this.host.events.emit('post-exporter-updated');
        }
      }

      // Only legacy CDP reservations hold the Chrome global lock; TabWorker workers run locklessly without releaseReservation race.
      if (reservedProfiles.length > 0) {
        this.host.workboard.releaseReservation(reservedProfiles);
        reservedProfiles = [];
      }

      const dedupByKey = new Map<string, UnifiedPostRecord>();
      for (const post of jobCollectedPosts) {
        dedupByKey.set(`${post.platform}:${post.postId}`, post);
      }
      let finalJobPosts = [...dedupByKey.values()];

      const preset = this.store.getPreset(job.presetId);
      const effectiveColumns =
        job.customColumns && job.customColumns.length > 0
          ? job.customColumns
          : (preset?.columns ?? STANDARD_17_COLUMNS);
      const effectiveEnrich = resolveEffectiveEnrichOptions(job.enrich, effectiveColumns);
      const duplicatePolicy = job.duplicatePolicy ?? 'update_metrics';

      let preloadedSheetIndex: SubSheetExistingIndex | null | undefined;
      const needsEnrichment =
        effectiveEnrich.rehostImages ||
        effectiveEnrich.translateText ||
        effectiveEnrich.ocrImages ||
        effectiveEnrich.translateOcr ||
        effectiveEnrich.transcribeAudio;

      let postsForEnrichment = finalJobPosts;
      if (
        !jobCtrl.signal.aborted &&
        job.sheets &&
        duplicatePolicy !== 'overwrite_all' &&
        needsEnrichment &&
        finalJobPosts.length > 0
      ) {
        try {
          const resolvedSheet = await resolveTargetSheetTab({
            host: this.host,
            spreadsheetUrlOrId: job.sheets.spreadsheetUrlOrId,
            ...(job.sheets.sheetName ? { legacySheetName: job.sheets.sheetName } : {}),
          });
          if (resolvedSheet.sheetId !== null) {
            preloadedSheetIndex = await loadSubSheetExistingRowIndex({
              host: this.host,
              spreadsheetId: resolvedSheet.spreadsheetId,
              gid: resolvedSheet.sheetId,
              sheetNameHint: resolvedSheet.sheetName,
              fallbackDefaultIdUrlCols: true,
            });
            if (preloadedSheetIndex) {
              const idx = preloadedSheetIndex;
              postsForEnrichment = finalJobPosts.filter(
                (p) => findExistingRowNumber(idx, p) === null,
              );
            }
          }
        } catch {
          // Proceed normally if pre-indexing fails
        }
      }

      if (!jobCtrl.signal.aborted && needsEnrichment && postsForEnrichment.length > 0) {
        const enrichProfileId = poolResult.participatedProfiles[0] ?? workerProfiles[0];
        const enrichPolicy = resolveEnrichPolicyDefaults(effectiveEnrich);
        const allowGoogleTranslateFallback =
          enrichPolicy.disallowGoogleFallback !== true &&
          enrichPolicy.textTranslationEngine !== 'ai-studio' &&
          enrichPolicy.audioTranslationEngine !== 'ai-studio';
        const [ocrProfileId, audioProfileId] = await Promise.all([
          this.resolveProfileForCapability('ocrTranslate', enrichProfileId, {
            allowGoogleTranslateFallback,
          }),
          this.resolveProfileForCapability('notebooklm', enrichProfileId),
        ]);
        const enriched = await runEnrichmentPipeline({
          host: this.host,
          posts: postsForEnrichment,
          options: effectiveEnrich,
          ...(enrichProfileId ? { profileId: enrichProfileId } : {}),
          ...(ocrProfileId ? { ocrProfileId } : {}),
          ...(audioProfileId ? { audioProfileId } : {}),
          signal: jobCtrl.signal,
        });
        warningCount += enriched.warnings.length;
        enrichedPosts = enriched.enrichedCount;
        const enrichedByKey = new Map(enriched.posts.map((p) => [`${p.platform}:${p.postId}`, p]));
        finalJobPosts = finalJobPosts.map(
          (p) => enrichedByKey.get(`${p.platform}:${p.postId}`) ?? p,
        );
        for (const post of enriched.posts) {
          this.store.upsertPost(post, jobId, resolveWarningsForPost(enriched, post.postId));
        }
        this.store.updateJob(jobId, {
          enrichedPosts,
          warningCount,
        });
        this.host.events.emit('post-exporter-updated');
      }

      // Phase 3: Optional automatic Google Sheets sink if configured on the job
      let finalLastError: string | null = securityStopReason;
      let appendedPosts = 0;
      let updatedPosts = 0;
      let skippedPosts = 0;
      let writtenTargets = 0;
      if (!jobCtrl.signal.aborted && job.sheets && finalJobPosts.length > 0) {
        try {
          const summary = await writePostsToGoogleSheet({
            host: this.host,
            spreadsheetUrlOrId: job.sheets.spreadsheetUrlOrId,
            ...(job.sheets.sheetName ? { sheetName: job.sheets.sheetName } : {}),
            posts: finalJobPosts,
            columns: effectiveColumns,
            duplicatePolicy,
            ...(preloadedSheetIndex !== undefined ? { preloadedIndex: preloadedSheetIndex } : {}),
          });
          appendedPosts = summary.appendedCount;
          updatedPosts = summary.updatedCount;
          skippedPosts = summary.skippedDuplicateCount;
          writtenTargets = this.store
            .listJobItems(jobId)
            .filter((it) => it.status === 'completed').length;
        } catch (err) {
          warningCount += 1;
          finalLastError = `Google Sheets 写入失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      const currentAfter = this.store.getJob(jobId);
      const latestItems = this.store.listJobItems(jobId);
      const failedTargets = latestItems.filter(
        (it) =>
          it.status === 'failed' ||
          it.status === 'verification_required' ||
          it.status === 'login_required',
      ).length;
      const skippedTargets = latestItems.filter((it) => it.status === 'skipped').length;

      let finalStatus: ExportJobStatus = 'completed';
      if (securityStopStatus) {
        finalStatus = securityStopStatus;
      } else if (currentAfter?.status === 'stopped' || jobCtrl.signal.aborted) {
        finalStatus = 'stopped';
        finalLastError = finalLastError ?? '任务已停止';
      } else if (extractedPosts === 0 && completedTargets > 0) {
        const allFailed =
          latestItems.length > 0 && latestItems.every((it) => it.status === 'failed');
        if (allFailed) {
          finalStatus = 'failed';
          finalLastError = latestItems[0]?.errorMessage ?? '所有目标均采集失败';
        }
      }

      const succeededTargets = latestItems.filter((it) => it.status === 'completed').length;
      const stageSummary = job.sheets
        ? formatCompletionBillSummary({
            status: finalStatus,
            writtenTargets,
            activeTargets: items.length,
            appendedPosts,
            updatedPosts,
            skippedPosts,
            skippedTodayTargets: 0,
            skippedOtherTargets: skippedTargets,
            failedTargets,
            unitLabel: '目标',
          })
        : formatQuickExportStageSummary({
            status: finalStatus,
            succeededTargets,
            totalTargets: items.length,
            extractedPosts,
            failedTargets,
            skippedTargets,
          });

      this.store.updateJob(jobId, {
        status: finalStatus,
        completedTargets,
        writtenTargets,
        skippedTargets,
        failedTargets,
        extractedPosts,
        enrichedPosts,
        appendedPosts,
        updatedPosts,
        skippedPosts,
        warningCount,
        stageSummary,
        lastError: finalLastError,
        finishedAtMs: Date.now(),
      });
      this.host.events.emit('post-exporter-updated');
    } finally {
      this.host.signal.removeEventListener('abort', onHostAbort);
      if (reservedProfiles.length > 0) {
        this.host.workboard.releaseReservation(reservedProfiles);
      }
      this.activeJobs.delete(jobId);
    }
  }
}
