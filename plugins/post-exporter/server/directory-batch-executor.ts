import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import type { AdapterExtractResult } from './adapters/adapter.js';
import type { CrawlRiskLedgerStore } from './crawl-risk-limits.js';
import {
  BoundedAsyncCommitQueue,
  SerializedMasterSheetUpdater,
  commitDirectoryTarget,
  formatCompletionBillSummary,
  formatLiveStageSummary,
  type DirectoryRowSpec,
} from './directory-pipeline-helpers.js';
import type { PostExporterJobRunner } from './job-runner.js';
import { runDynamicPlatformCarrierPool } from './platform-carrier-pool.js';
import type { ActiveTableJobRuntime } from './post-backfill-executor.js';
import { resolveEffectiveEnrichOptions } from './sheet-matcher.js';
import type { PostExporterStore } from './store.js';
import {
  SKIPPED_TODAY_REASON,
  STANDARD_17_COLUMNS,
  STANDARD_17_PRESET_ID,
  isReelPost,
  parseDateEndMs,
  resolveEnrichPolicyDefaults,
  type DirectoryBatchJobRequest,
  type ExportJobStatus,
} from './types.js';
import {
  buildPlatformRoutingPlan,
  createRiskLedgerExtractionTracker,
  extractViaTabWorkerOrMockAdapter,
  prepareWorkerProfiles,
  resolveServiceReadyByPlatform,
  runHybridProfileWorker,
  type RiskLedgerExtractionTracker,
} from './worker-routing.js';

interface DirectoryCommitTask {
  readonly spec: DirectoryRowSpec;
  readonly posts: readonly UnifiedPostRecord[];
  readonly rawExtractedCount?: number;
  readonly warnings: readonly string[];
}

export interface DirectoryBatchExecutorDeps {
  readonly host: PluginHostSdk;
  readonly store: PostExporterStore;
  readonly jobRunner: PostExporterJobRunner;
  readonly activeJobs: Map<string, ActiveTableJobRuntime>;
  readonly isProfileRunningInTable: (profileId: string) => boolean;
  readonly getNowMs: () => number;
  readonly getInterTargetDelayFn: () => ((platform: PostPlatform) => number) | undefined;
  readonly tiktokWarmupSettleMs?: number;
  readonly workerNotRegisteredRetryMs?: number;
  readonly masterWriteMinIntervalMs: number;
  readonly consecutiveFailuresToTrip: number;
  readonly commitConcurrency: number;
  readonly itemIdleTimeoutMs?: number;
  readonly itemMaxTotalTimeoutMs?: number;
  readonly riskLedger?: CrawlRiskLedgerStore;
}

export async function executeDirectoryBatchJobImpl(
  deps: DirectoryBatchExecutorDeps,
  params: {
    readonly jobId: string;
    readonly req: DirectoryBatchJobRequest;
    readonly masterSpreadsheetId: string;
    readonly masterSheetName: string;
    readonly subColIdx: number;
    readonly lastDateColIdx: number;
    readonly countColIdx: number;
    readonly rowSpecs: readonly DirectoryRowSpec[];
    readonly skippedTodayRows: number;
    readonly todayYmd: string;
  },
): Promise<void> {
  const { host, store, jobRunner, activeJobs } = deps;
  const {
    jobId,
    req,
    masterSpreadsheetId,
    masterSheetName,
    subColIdx,
    lastDateColIdx,
    countColIdx,
    rowSpecs,
    skippedTodayRows,
    todayYmd,
  } = params;
  const job = store.getJob(jobId);
  if (!job) return;

  const unitLabel = req.targetKind === 'group' ? '小组' : '专页';
  const jobCtrl = new AbortController();
  const onHostAbort = () => jobCtrl.abort('PLUGIN_DEACTIVATED');
  if (host.signal.aborted) jobCtrl.abort('PLUGIN_DEACTIVATED');
  host.signal.addEventListener('abort', onHostAbort, { once: true });

  const activeRuntime: ActiveTableJobRuntime = {
    jobId,
    controller: jobCtrl,
    activeProfiles: new Set<string>(),
  };
  activeJobs.set(jobId, activeRuntime);

  let reservedProfiles: string[] = [];
  try {
    const candidates = await jobRunner.resolveCandidateProfiles(req.profileIds);
    if (candidates.length === 0) {
      const msg = '未找到在线且支持受控浏览器会话的 Chrome 配置文件，请先启动至少一个浏览器窗口';
      store.updateJob(jobId, {
        status: 'failed',
        failedTargets: rowSpecs.length,
        stageSummary: `失败 · ${msg}`,
        lastError: msg,
        finishedAtMs: Date.now(),
      });
      host.events.emit('post-exporter-updated');
      return;
    }

    const runnableSpecs = rowSpecs.filter((spec) => {
      const adapter = jobRunner.getAdapter(spec.platform);
      const modeOk = !adapter.supportedModes || adapter.supportedModes.includes(req.targetKind);
      return adapter.enabled && modeOk;
    });
    const initialDisabledCount = rowSpecs.length - runnableSpecs.length;
    const carrierRules = store.listCarrierRules();
    const serviceReadyByPlatform = await resolveServiceReadyByPlatform(host);
    const routing = buildPlatformRoutingPlan(
      runnableSpecs,
      carrierRules,
      candidates,
      req.profileIds,
      serviceReadyByPlatform,
      { allowDeferredPlatformCarriers: true },
    );
    for (const blockedSpec of routing.blocked) {
      store.updateJobItem(blockedSpec.itemId, {
        status: 'failed',
        extractedCount: 0,
        errorMessage: `平台 ${blockedSpec.platform} 已分配的 Chrome 载体当前均离线`,
      });
    }

    if (routing.dispatchable.length === 0 || routing.neededProfiles.length === 0) {
      const msg = '目标行所属平台已分配的 Chrome 载体当前均离线，请先启动对应浏览器或调整载体分配';
      store.updateJob(jobId, {
        status: 'failed',
        completedTargets: rowSpecs.length,
        failedTargets: rowSpecs.length,
        skippedTargets: skippedTodayRows,
        stageSummary: `失败 · ${msg}`,
        lastError: msg,
        finishedAtMs: Date.now(),
      });
      host.events.emit('post-exporter-updated');
      return;
    }

    const nonBusyInitial = routing.neededProfiles.filter(
      (pid) => !(deps.isProfileRunningInTable(pid) || jobRunner.isProfileRunning(pid)),
    );
    if (nonBusyInitial.length === 0) {
      const msg = '所选 Chrome 配置文件当前均被其他任务占用，请稍后重试';
      store.updateJob(jobId, {
        status: 'failed',
        stageSummary: `失败 · ${msg}`,
        lastError: msg,
        finishedAtMs: Date.now(),
      });
      host.events.emit('post-exporter-updated');
      return;
    }

    const dispatch = await prepareWorkerProfiles(host, nonBusyInitial);
    reservedProfiles = dispatch.reservedLegacyProfiles;
    if (dispatch.workerProfiles.length === 0) {
      const msg = '所选 Chrome 配置文件当前均被其他任务占用，请稍后重试';
      store.updateJob(jobId, {
        status: 'failed',
        stageSummary: `失败 · ${msg}`,
        lastError: msg,
        finishedAtMs: Date.now(),
      });
      host.events.emit('post-exporter-updated');
      return;
    }

    const workerProfiles = dispatch.workerProfiles;
    routing.setActiveWorkers(workerProfiles);
    const participatedSet = new Set<string>(workerProfiles);
    const participatedOrder: string[] = [...workerProfiles];

    const basePreset = store.getPreset(req.presetId) ??
      store.getPreset(STANDARD_17_PRESET_ID) ?? {
        id: STANDARD_17_PRESET_ID,
        name: '标准 17 列导出模板',
        isBuiltin: true,
        columns: [...STANDARD_17_COLUMNS],
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      };
    const effectivePreset =
      req.customColumns && req.customColumns.length > 0
        ? { ...basePreset, columns: [...req.customColumns] }
        : basePreset;
    const effectiveEnrich = resolveEffectiveEnrichOptions(req.enrich, effectivePreset.columns);
    const needsEnrichment =
      effectiveEnrich.rehostImages ||
      effectiveEnrich.translateText ||
      effectiveEnrich.ocrImages ||
      effectiveEnrich.translateOcr ||
      effectiveEnrich.transcribeAudio;
    const duplicatePolicy = req.duplicatePolicy ?? 'update_metrics';

    let warningCount = 0;
    let archiveSpreadsheetId = masterSpreadsheetId;
    if (req.defaultArchiveSpreadsheetUrl && req.defaultArchiveSpreadsheetUrl.trim()) {
      try {
        archiveSpreadsheetId = host.googleSheets.parseSpreadsheetId(
          req.defaultArchiveSpreadsheetUrl.trim(),
        );
      } catch {
        warningCount += 1;
      }
    }
    let templateSpreadsheetId: string | null = null;
    if (req.subSheetTemplateUrl && req.subSheetTemplateUrl.trim()) {
      templateSpreadsheetId = host.googleSheets.parseSpreadsheetId(req.subSheetTemplateUrl.trim());
    }
    let targetFolderId: string | null = null;
    if (
      req.subSheetFolderUrl &&
      req.subSheetFolderUrl.trim() &&
      host.googleSheets.parseDriveFolderId
    ) {
      targetFolderId = host.googleSheets.parseDriveFolderId(req.subSheetFolderUrl.trim());
    }

    const activeTargets = rowSpecs.length;
    let completedTargets = initialDisabledCount + routing.blocked.length;
    let failedTargets = initialDisabledCount + routing.blocked.length;
    let writtenTargets = 0;
    let skippedTargets = skippedTodayRows;
    let extractedPosts = 0;
    let enrichedPosts = 0;
    let appendedPosts = 0;
    let updatedPosts = 0;
    let skippedPosts = 0;
    let securityStopStatus: ExportJobStatus | null = null;
    let securityStopReason: string | null = null;
    let finalLastError: string | null = null;
    let activeCommitDetail: string | null = null;

    const masterUpdater = new SerializedMasterSheetUpdater(
      host,
      masterSpreadsheetId,
      masterSheetName,
      deps.masterWriteMinIntervalMs,
    );

    let cachedEnrichProfiles: {
      readonly enrichProfileId?: string;
      readonly ocrProfileId?: string;
      readonly audioProfileId?: string;
    } | null = null;
    const resolveEnrichProfiles = async () => {
      if (cachedEnrichProfiles) return cachedEnrichProfiles;
      const enrichProfileId = participatedOrder[0] ?? workerProfiles[0];
      const enrichPolicy = resolveEnrichPolicyDefaults(effectiveEnrich);
      const allowGoogleTranslateFallback =
        enrichPolicy.disallowGoogleFallback !== true &&
        enrichPolicy.textTranslationEngine !== 'ai-studio' &&
        enrichPolicy.audioTranslationEngine !== 'ai-studio';
      const [ocrProfileId, audioProfileId] = await Promise.all([
        jobRunner.resolveProfileForCapability('ocrTranslate', enrichProfileId, {
          allowGoogleTranslateFallback,
        }),
        jobRunner.resolveProfileForCapability('notebooklm', enrichProfileId),
      ]);
      cachedEnrichProfiles = {
        ...(enrichProfileId ? { enrichProfileId } : {}),
        ...(ocrProfileId ? { ocrProfileId } : {}),
        ...(audioProfileId ? { audioProfileId } : {}),
      };
      return cachedEnrichProfiles;
    };

    let commitQueue: BoundedAsyncCommitQueue<DirectoryCommitTask>;

    const emitLiveProgress = (detailOverride?: string | null): void => {
      const detail = detailOverride !== undefined ? detailOverride : activeCommitDetail;
      const stageSummary = formatLiveStageSummary({
        writtenTargets,
        activeTargets,
        skippedTodayTargets: skippedTodayRows,
        queuedCommits: commitQueue.getQueuedCount(),
        inFlightCommits: commitQueue.getInFlightCount(),
        activeDetail: detail,
        unitLabel,
      });
      store.updateJob(jobId, {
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
      });
      host.events.emit('post-exporter-updated');
    };

    commitQueue = new BoundedAsyncCommitQueue<DirectoryCommitTask>({
      maxPending: Math.max(
        4,
        Math.max(workerProfiles.length, host.workboard.getBrowserConcurrency()) * 2,
      ),
      concurrency: Math.max(1, deps.commitConcurrency),
      worker: async (task) => {
        activeCommitDetail = `正在处理 ${task.spec.targetName}`;
        emitLiveProgress();
        const res = await commitDirectoryTarget({
          host,
          store,
          jobId,
          req,
          spec: task.spec,
          posts: task.posts,
          effectivePreset,
          effectiveEnrich,
          needsEnrichment,
          duplicatePolicy,
          archiveSpreadsheetId,
          templateSpreadsheetId,
          targetFolderId,
          subColIdx,
          lastDateColIdx,
          countColIdx,
          todayYmd,
          masterUpdater,
          resolveEnrichProfiles,
          signal: jobCtrl.signal,
          onStageDetail: (detail) => {
            activeCommitDetail = detail;
            emitLiveProgress(detail);
          },
        });

        activeCommitDetail = null;
        warningCount += res.warningCount;
        enrichedPosts += res.enrichedCount;

        if (res.status === 'committed') {
          writtenTargets += 1;
          completedTargets += 1;
          appendedPosts += res.appendedCount;
          updatedPosts += res.updatedCount;
          skippedPosts += res.skippedDuplicateCount;
          const filterNote =
            task.posts.length === 0 && (task.rawExtractedCount ?? 0) > 0 && !task.warnings[0]
              ? `已采集 ${task.rawExtractedCount} 贴，经筛选条件过滤后为 0 贴${req.minLikes > 0 ? `（赞≥${req.minLikes}）` : ''}${req.onlyReels ? '（仅Reels）' : ''}`
              : null;
          store.updateJobItem(task.spec.itemId, {
            status: 'completed',
            extractedCount: task.posts.length,
            errorMessage: filterNote ?? task.warnings[0] ?? null,
          });
        } else if (res.status === 'skipped_no_subsheet') {
          completedTargets += 1;
          store.updateJobItem(task.spec.itemId, {
            status: 'completed',
            extractedCount: task.posts.length,
            errorMessage: '未配置子表链接且未开启自动建表，仅本地存档',
          });
        } else if (res.status === 'aborted') {
          skippedTargets += 1;
          store.updateJobItem(task.spec.itemId, {
            status: 'skipped',
            extractedCount: task.posts.length,
            errorMessage: '任务已停止，未写入子表',
          });
        } else {
          completedTargets += 1;
          failedTargets += 1;
          if (res.errorMessage) {
            finalLastError = res.errorMessage;
          }
          store.updateJobItem(task.spec.itemId, {
            status: 'failed',
            extractedCount: task.posts.length,
            errorMessage: res.errorMessage ?? '子表写入失败',
          });
        }
        emitLiveProgress();
      },
      onDroppedAborted: (task) => {
        skippedTargets += 1;
        store.updateJobItem(task.spec.itemId, {
          status: 'skipped',
          extractedCount: task.posts.length,
          errorMessage: '任务已停止，未写入子表',
        });
      },
    });

    store.updateJob(jobId, {
      status: 'running',
      completedTargets,
      failedTargets,
      skippedTargets,
      lastError: null,
      stageSummary: formatLiveStageSummary({
        writtenTargets: 0,
        activeTargets,
        skippedTodayTargets: skippedTodayRows,
        queuedCommits: 0,
        inFlightCommits: 0,
        activeDetail: `正在采集中 (${workerProfiles.length} 载体)`,
        unitLabel,
      }),
    });
    host.events.emit('post-exporter-updated');

    const dateToMs =
      req.limitMode === 'recent_days' || req.limitMode === 'max_count'
        ? null
        : parseDateEndMs(req.dateTo);
    const effectiveMaxCount = job.maxCount;
    const tripThreshold = Math.max(1, deps.consecutiveFailuresToTrip);
    const consecutiveFailuresByProfile = new Map<string, number>();
    const interTargetDelayFn = deps.getInterTargetDelayFn();

    const handleProfileFailure = (
      profileId: string,
      spec: DirectoryRowSpec,
      reason: string,
      gateStatus?: 'verification_required' | 'login_required',
    ): void => {
      const hasSibling = routing.hasOtherHealthyProfileForPlatform(spec.platform, profileId);

      if (gateStatus) {
        const { orphanedItems } = routing.tripProfile(profileId, reason, gateStatus);
        host.log('WARN', 'PROFILE_CIRCUIT_BREAKER_TRIPPED', {
          reason: `[${jobId}] 载体 ${profileId} 触发 ${gateStatus}: ${reason}`,
        });

        if (hasSibling) {
          const requeued = routing.requeue(spec, {
            countAsProfileRetry: true,
            fromProfileId: profileId,
          });
          if (requeued) {
            warningCount += 1;
            store.updateJobItem(spec.itemId, {
              status: 'pending',
              assignedProfileId: null,
              errorMessage: `载体 ${profileId} 已熔断(${reason})，已重排至其他健康载体`,
            });
            return;
          }
        }

        completedTargets += 1;
        failedTargets += 1;
        store.updateJobItem(spec.itemId, {
          status: gateStatus,
          extractedCount: 0,
          errorMessage: reason,
        });
        for (const orphan of orphanedItems) {
          skippedTargets += 1;
          store.updateJobItem(orphan.itemId, {
            status: 'skipped',
            errorMessage: `平台 ${orphan.platform} 载体均已熔断: ${reason}`,
          });
        }
        if (!routing.hasAnyHealthyWorkerWithPendingWork()) {
          securityStopStatus = gateStatus;
          securityStopReason = reason;
          finalLastError = reason;
          jobCtrl.abort(gateStatus);
        } else {
          warningCount += 1;
          finalLastError = reason;
        }
        return;
      }

      const consec = (consecutiveFailuresByProfile.get(profileId) ?? 0) + 1;
      consecutiveFailuresByProfile.set(profileId, consec);

      if (consec >= tripThreshold && hasSibling) {
        const tripReason = `连续失败 ${consec} 次，已熔断载体 ${profileId}: ${reason}`;
        routing.tripProfile(profileId, tripReason);
        host.log('WARN', 'PROFILE_CIRCUIT_BREAKER_TRIPPED', {
          reason: `[${jobId}] ${tripReason}`,
        });
        const requeued = routing.requeue(spec, {
          countAsProfileRetry: true,
          fromProfileId: profileId,
        });
        if (requeued) {
          warningCount += 1;
          store.updateJobItem(spec.itemId, {
            status: 'pending',
            assignedProfileId: null,
            errorMessage: `载体 ${profileId} 连续失败已熔断，已重排至其他健康载体`,
          });
          return;
        }
      }

      completedTargets += 1;
      failedTargets += 1;
      store.updateJobItem(spec.itemId, {
        status: 'failed',
        extractedCount: 0,
        errorMessage: reason,
      });
    };

    const riskLedger = deps.riskLedger ?? jobRunner.getRiskLedger();
    let lastClaimDeniedReason: string | null = null;

    const absorbDirExtractResult = async (
      profileId: string,
      spec: DirectoryRowSpec,
      extractRes: AdapterExtractResult,
      riskTracker: RiskLedgerExtractionTracker,
    ): Promise<void> => {
      warningCount += extractRes.warnings.length;
      riskTracker.recordFinalResult(extractRes);

      if (extractRes.status === 'VERIFICATION_REQUIRED' || extractRes.status === 'LOGIN_REQUIRED') {
        const isVerify = extractRes.status === 'VERIFICATION_REQUIRED';
        const gateStatus = isVerify ? 'verification_required' : 'login_required';
        const reason =
          extractRes.errorMessage ??
          (isVerify ? '触发平台安全验证，已立即停止该载体' : '触发登录门禁，已立即停止该载体');
        handleProfileFailure(profileId, spec, reason, gateStatus);
        return;
      }

      if (extractRes.status !== 'OK') {
        if (
          extractRes.partialRecoverable &&
          (extractRes.posts.length > 0 || (extractRes.attributionConflicts?.length ?? 0) > 0)
        ) {
          const existingCp = store.getItemCheckpoint(spec.itemId);
          const reasonMsg = extractRes.errorMessage ?? extractRes.status;
          store.saveItemCheckpoint({
            itemId: spec.itemId,
            jobId,
            platform: spec.platform,
            targetUrl: spec.targetUrl,
            round: existingCp?.round ?? 0,
            status: jobCtrl.signal.aborted ? 'interrupted' : 'recoverable',
            resolvedTargetOwnerId: extractRes.resolvedTargetOwnerId ?? null,
            posts: extractRes.posts,
            attributionConflicts: extractRes.attributionConflicts ?? [],
            lastError: reasonMsg,
          });
          if (jobCtrl.signal.aborted) {
            skippedTargets += 1;
            store.updateJobItem(spec.itemId, {
              status: 'skipped',
              extractedCount: extractRes.posts.length,
              errorMessage: `任务已停止，已保留 ${extractRes.posts.length} 条本地可恢复候选（未写表）`,
            });
          } else {
            handleProfileFailure(
              profileId,
              spec,
              `${reasonMsg}（已保留 ${extractRes.posts.length} 条本地可恢复候选，未直接结算写表）`,
            );
          }
          return;
        }
        handleProfileFailure(profileId, spec, extractRes.errorMessage ?? extractRes.status);
        return;
      }

      store.markItemCheckpointStatus(spec.itemId, 'completed');
      consecutiveFailuresByProfile.set(profileId, 0);
      let filtered = req.onlyReels ? extractRes.posts.filter(isReelPost) : extractRes.posts;
      if (req.minLikes > 0) {
        filtered = filtered.filter((p) => (p.likesCount ?? 0) >= req.minLikes);
      }
      for (const post of filtered) {
        store.upsertPost(post, jobId, extractRes.warnings);
      }
      extractedPosts += filtered.length;
      store.updateJobItem(spec.itemId, {
        status: 'running',
        extractedCount: filtered.length,
        errorMessage: null,
      });
      emitLiveProgress();

      await commitQueue.enqueue(
        {
          spec,
          posts: [...filtered],
          rawExtractedCount: extractRes.posts.length,
          warnings: [...extractRes.warnings],
        },
        jobCtrl.signal,
      );
    };

    const poolResult = await runDynamicPlatformCarrierPool<DirectoryRowSpec>({
      host,
      routing,
      requestedProfileIds: req.profileIds,
      initialWorkerProfiles: workerProfiles,
      jobSignal: jobCtrl.signal,
      isStopped: () => Boolean(securityStopStatus),
      isProfileActiveInPlugin: (pid) =>
        deps.isProfileRunningInTable(pid) || jobRunner.isProfileRunning(pid),
      canProfileServePlatform: (pid, plat) => {
        if (!host.services && carrierRules.length > 0) {
          const configuredForPlat = carrierRules
            .filter((r) => r.platforms[plat])
            .map((r) => r.profileId);
          if (configuredForPlat.length > 0 && !configuredForPlat.includes(pid)) {
            return false;
          }
        }
        if (riskLedger) {
          const check = riskLedger.canUseCarrier(pid, plat, deps.getNowMs());
          if (!check.allowed) {
            lastClaimDeniedReason = check.message ?? check.reason ?? lastClaimDeniedReason;
            return false;
          }
        }
        return true;
      },
      getRemainingUnservedCount: () => routing.getUnclaimedPendingCount(),
      onWorkerJoined: (pid) => {
        if (!participatedSet.has(pid)) {
          participatedSet.add(pid);
          participatedOrder.push(pid);
        }
      },
      createWorkerPromise: async (profileId) => {
        activeRuntime.activeProfiles.add(profileId);
        try {
          await runHybridProfileWorker({
            host,
            profileId,
            purpose: `post-exporter:dir:${jobId}`,
            jobSignal: jobCtrl.signal,
            isStopped: () => Boolean(securityStopStatus) || routing.isProfileTripped(profileId),
            claimNext: () => routing.claimNextForProfile(profileId),
            requeueItem: (spec) => {
              routing.requeue(spec, { fromProfileId: profileId });
            },
            waitForNextItem: (sig) => routing.waitForNextItem(profileId, sig),
            ...(interTargetDelayFn
              ? { getInterTargetDelayMs: (platform) => interTargetDelayFn(platform) }
              : {}),
            ...(deps.tiktokWarmupSettleMs !== undefined
              ? { tiktokWarmupSettleMs: deps.tiktokWarmupSettleMs }
              : interTargetDelayFn
                ? { tiktokWarmupSettleMs: 0 }
                : {}),
            ...(deps.workerNotRegisteredRetryMs !== undefined
              ? { workerNotRegisteredRetryMs: deps.workerNotRegisteredRetryMs }
              : interTargetDelayFn
                ? { workerNotRegisteredRetryMs: 0 }
                : {}),
            getTimeoutMs: () => deps.itemIdleTimeoutMs ?? 300_000,
            getMaxTotalTimeoutMs: () =>
              deps.itemMaxTotalTimeoutMs ?? Math.max(deps.itemIdleTimeoutMs ?? 300_000, 1_200_000),
            getTargetSpec: (spec) => ({
              platform: spec.platform,
              mode: req.targetKind,
              targetUrl: spec.targetUrl,
            }),
            ...(riskLedger
              ? {
                  canClaimOnProfile: (claimProfileId: string, spec: DirectoryRowSpec) => {
                    const check = riskLedger.canUseCarrier(
                      claimProfileId,
                      spec.platform,
                      deps.getNowMs(),
                    );
                    if (check.allowed) return { allowed: true };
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
            onWorkerStart: () => {
              activeRuntime.activeProfiles.add(profileId);
            },
            onWorkerEnd: () => {
              activeRuntime.activeProfiles.delete(profileId);
              routing.markWorkerExited(profileId);
            },
            onItemStart: (spec) => {
              store.updateJobItem(spec.itemId, {
                status: 'running',
                assignedProfileId: profileId,
                errorMessage: null,
              });
              host.events.emit('post-exporter-updated');
            },
            runWithTabWorker: async (
              spec,
              handle,
              itemSignal,
              navigateToTarget,
              reportProgress,
            ) => {
              const adapter = jobRunner.getAdapter(spec.platform);
              const riskTracker = createRiskLedgerExtractionTracker(
                riskLedger,
                profileId,
                spec.platform,
              );
              const extractRes = await extractViaTabWorkerOrMockAdapter({
                adapter,
                profileId,
                handle,
                mode: req.targetKind,
                targetUrl: spec.targetUrl,
                dateFromMs: spec.rowDateFromMs,
                dateToMs,
                maxCount: effectiveMaxCount,
                minLikes: req.minLikes,
                onlyReels: req.onlyReels,
                signal: itemSignal,
                ...(navigateToTarget ? { navigateToTarget } : {}),
                onPageOutcome: riskTracker.onPageOutcome,
                onProgress: (count: number, progressToken?: string) => {
                  reportProgress?.(progressToken ?? count);
                  store.updateJobItem(spec.itemId, { extractedCount: count });
                },
                onCheckpoint: (snapshot) => {
                  reportProgress?.(snapshot.posts.length);
                  store.saveItemCheckpoint({
                    itemId: spec.itemId,
                    jobId,
                    platform: spec.platform,
                    targetUrl: spec.targetUrl,
                    round: snapshot.round,
                    status: 'in_progress',
                    resolvedTargetOwnerId: snapshot.resolvedTargetOwnerId ?? null,
                    posts: snapshot.posts,
                    attributionConflicts: snapshot.attributionConflicts ?? [],
                    stopReason: snapshot.stopReason ?? snapshot.coverage?.stopReason ?? null,
                    earliestPublishedAtIso: snapshot.coverage?.earliestFoundPublishedAtIso ?? null,
                    requestedDateFromIso: snapshot.coverage?.requestedDateFromIso ?? null,
                    pendingGapFromIso: snapshot.coverage?.pendingDateGapFromIso ?? null,
                    pendingGapToIso: snapshot.coverage?.pendingDateGapToIso ?? null,
                  });
                },
              });
              await absorbDirExtractResult(profileId, spec, extractRes, riskTracker);
            },
            runWithLegacySession: async (spec, session, itemSignal, reportProgress) => {
              const adapter = jobRunner.getAdapter(spec.platform);
              const riskTracker = createRiskLedgerExtractionTracker(
                riskLedger,
                profileId,
                spec.platform,
              );
              const extractRes = await adapter.extract({
                mode: req.targetKind,
                targetUrl: spec.targetUrl,
                dateFromMs: spec.rowDateFromMs,
                dateToMs,
                maxCount: effectiveMaxCount,
                onlyReels: req.onlyReels,
                session,
                signal: itemSignal,
                onProgress: (count: number, progressToken?: string) => {
                  reportProgress?.(progressToken ?? count);
                  store.updateJobItem(spec.itemId, { extractedCount: count });
                },
                onCheckpoint: (snapshot) => {
                  reportProgress?.(snapshot.posts.length);
                  store.saveItemCheckpoint({
                    itemId: spec.itemId,
                    jobId,
                    platform: spec.platform,
                    targetUrl: spec.targetUrl,
                    round: snapshot.round,
                    status: 'in_progress',
                    resolvedTargetOwnerId: snapshot.resolvedTargetOwnerId ?? null,
                    posts: snapshot.posts,
                    attributionConflicts: snapshot.attributionConflicts ?? [],
                    stopReason: snapshot.stopReason ?? snapshot.coverage?.stopReason ?? null,
                    earliestPublishedAtIso: snapshot.coverage?.earliestFoundPublishedAtIso ?? null,
                    requestedDateFromIso: snapshot.coverage?.requestedDateFromIso ?? null,
                    pendingGapFromIso: snapshot.coverage?.pendingDateGapFromIso ?? null,
                    pendingGapToIso: snapshot.coverage?.pendingDateGapToIso ?? null,
                  });
                },
              });
              await absorbDirExtractResult(profileId, spec, extractRes, riskTracker);
            },
            onItemAbortedByJob: (spec, msg) => {
              store.markItemCheckpointStatus(spec.itemId, 'interrupted', msg);
              skippedTargets += 1;
              store.updateJobItem(spec.itemId, {
                status: 'skipped',
                errorMessage: msg,
              });
            },
            onItemFailed: (spec, msg) => {
              store.markItemCheckpointStatus(spec.itemId, 'recoverable', msg);
              handleProfileFailure(profileId, spec, msg);
            },
            onItemFinally: (spec) => {
              routing.markItemSettled(spec.itemId, profileId);
              emitLiveProgress();
            },
          });
        } finally {
          activeRuntime.activeProfiles.delete(profileId);
          routing.markWorkerExited(profileId);
        }
      },
    });

    if (poolResult.participatedProfiles.length > 0 && participatedOrder.length === 0) {
      participatedOrder.push(...poolResult.participatedProfiles);
    }

    const unservedItems = routing.drainUnservedPendingItems();
    if (unservedItems.length > 0) {
      if (!jobCtrl.signal.aborted && !securityStopStatus) {
        for (const spec of unservedItems) {
          completedTargets += 1;
          failedTargets += 1;
          store.updateJobItem(spec.itemId, {
            status: 'failed',
            extractedCount: 0,
            errorMessage:
              lastClaimDeniedReason ??
              `平台 ${spec.platform} 在任务结束前始终无可用就绪载体（载体当前均离线）`,
          });
        }
      } else {
        for (const spec of unservedItems) {
          skippedTargets += 1;
          store.updateJobItem(spec.itemId, {
            status: 'skipped',
            extractedCount: 0,
            errorMessage: securityStopReason ?? '任务已停止',
          });
        }
      }
      emitLiveProgress();
    }

    if (!jobCtrl.signal.aborted && !securityStopStatus && riskLedger) {
      const leftoverPending = store.listJobItems(jobId).filter((it) => it.status === 'pending');
      if (leftoverPending.length > 0) {
        const throttleMsg =
          lastClaimDeniedReason ?? '可用载体均已触达风控冷却或每日软上限，无法继续采集';
        for (const pendingItem of leftoverPending) {
          completedTargets += 1;
          failedTargets += 1;
          store.updateJobItem(pendingItem.id, {
            status: 'failed',
            extractedCount: 0,
            errorMessage: throttleMsg,
          });
        }
        emitLiveProgress();
      }
    }

    if (reservedProfiles.length > 0) {
      host.workboard.releaseReservation(reservedProfiles);
      reservedProfiles = [];
    }

    await commitQueue.closeAndDrain(jobCtrl.signal.aborted);

    try {
      await masterUpdater.flush();
    } catch (err) {
      warningCount += 1;
      finalLastError = `回写母表元数据失败: ${err instanceof Error ? err.message : String(err)}`;
    }

    const currentAfter = store.getJob(jobId);
    const latestItems = store.listJobItems(jobId);
    const actualFailedCount = latestItems.filter(
      (it) =>
        it.status === 'failed' ||
        it.status === 'verification_required' ||
        it.status === 'login_required',
    ).length;
    failedTargets = actualFailedCount;

    let finalStatus: ExportJobStatus = 'completed';
    if (securityStopStatus) {
      finalStatus = securityStopStatus;
    } else if (currentAfter?.status === 'stopped' || jobCtrl.signal.aborted) {
      finalStatus = 'stopped';
      finalLastError = finalLastError ?? '任务已停止';
    } else if (writtenTargets === 0 && actualFailedCount > 0) {
      const nonTodaySkipped = latestItems.filter((it) => it.errorMessage !== SKIPPED_TODAY_REASON);
      if (nonTodaySkipped.length > 0 && nonTodaySkipped.every((it) => it.status === 'failed')) {
        finalStatus = 'failed';
        finalLastError =
          finalLastError ?? nonTodaySkipped[0]?.errorMessage ?? '所有专页/小组均采集失败';
      }
    }

    const actualSkippedOtherCount = latestItems.filter(
      (it) => it.status === 'skipped' && it.errorMessage !== SKIPPED_TODAY_REASON,
    ).length;
    skippedTargets = skippedTodayRows + actualSkippedOtherCount;

    const stageSummary = formatCompletionBillSummary({
      status: finalStatus,
      writtenTargets,
      activeTargets,
      appendedPosts,
      updatedPosts,
      skippedPosts,
      skippedTodayTargets: skippedTodayRows,
      skippedOtherTargets: actualSkippedOtherCount,
      failedTargets,
      unitLabel,
    });

    store.updateJob(jobId, {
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
      lastError: finalLastError ?? securityStopReason,
      finishedAtMs: Date.now(),
    });
    host.events.emit('post-exporter-updated');
  } finally {
    host.signal.removeEventListener('abort', onHostAbort);
    if (reservedProfiles.length > 0) {
      host.workboard.releaseReservation(reservedProfiles);
    }
    activeJobs.delete(jobId);
  }
}
