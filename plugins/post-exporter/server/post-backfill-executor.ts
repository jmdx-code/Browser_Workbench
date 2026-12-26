import { randomUUID } from 'node:crypto';
import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import { readSheetHeaders, readSparseColumns } from '../../_shared/sheets-kit.js';
import type { AdapterExtractResult } from './adapters/adapter.js';
import {
  formatCompletionBillSummary,
  type BackfillRowSpec,
  type ResolvedBinding,
} from './directory-pipeline-helpers.js';
import { resolveWarningsForPost, runEnrichmentPipeline } from './enrichment-pipeline.js';
import { extractColumnCellValue } from './export-formatter.js';
import type { PostExporterJobRunner } from './job-runner.js';
import { runDynamicPlatformCarrierPool } from './platform-carrier-pool.js';
import {
  DIRECTORY_COLUMN_KEYWORDS,
  POST_FIELD_KEYWORDS,
  detectPlatformFromCellOrUrl,
  matchHeaderColumnIndex,
  reconstructPostUrlFromId,
  resolveDemandDrivenEnrich,
} from './sheet-matcher.js';
import { resolveTargetSheetTab } from './sheets-sink.js';
import type { PostExporterStore } from './store.js';
import {
  ExportEnrichOptionsSchema,
  STANDARD_17_PRESET_ID,
  resolveEnrichPolicyDefaults,
  type ExportJobItemRecord,
  type ExportJobRecord,
  type ExportJobStatus,
  type JobRetryMeta,
  type PostBackfillJobRequest,
} from './types.js';
import {
  buildPlatformRoutingPlan,
  extractViaTabWorkerOrMockAdapter,
  prepareWorkerProfiles,
  resolveServiceReadyByPlatform,
  runHybridProfileWorker,
  type PlatformRoutingPlan,
} from './worker-routing.js';

export interface ActiveTableJobRuntime {
  readonly jobId: string;
  readonly controller: AbortController;
  readonly activeProfiles: Set<string>;
}

export interface PostBackfillExecutorDeps {
  readonly host: PluginHostSdk;
  readonly store: PostExporterStore;
  readonly jobRunner: PostExporterJobRunner;
  readonly activeJobs: Map<string, ActiveTableJobRuntime>;
  readonly isProfileRunningInTable: (profileId: string) => boolean;
  readonly getNowMs: () => number;
  readonly getInterTargetDelayFn: () => ((platform: PostPlatform) => number) | undefined;
  readonly tiktokWarmupSettleMs?: number;
  readonly workerNotRegisteredRetryMs?: number;
  readonly consecutiveFailuresToTrip: number;
  readonly handleUnhandledJobError: (jobId: string, logCode: string, err: unknown) => void;
}

export async function createAndStartPostBackfillJobImpl(
  deps: PostBackfillExecutorDeps,
  req: PostBackfillJobRequest,
  internalOpts?: { readonly onlyRowNumbers?: ReadonlySet<number> },
): Promise<{
  job: ExportJobRecord;
  items: ExportJobItemRecord[];
  skippedPreFilledRows: number;
}> {
  const { host, store, jobRunner } = deps;
  const resolvedTarget = await resolveTargetSheetTab({
    host,
    spreadsheetUrlOrId: req.spreadsheetUrlOrId,
    ...(req.sheetName ? { legacySheetName: req.sheetName } : {}),
  });
  const spreadsheetId = resolvedTarget.spreadsheetId;
  const targetSheetName = resolvedTarget.sheetName;
  const headers = await readSheetHeaders(host, spreadsheetId, targetSheetName);
  if (headers.every((h) => h.length === 0)) {
    throw Error(`工作表「${targetSheetName}」第 1 行表头为空`);
  }

  const urlIdx = matchHeaderColumnIndex(headers, req.postUrlHeader, POST_FIELD_KEYWORDS.postUrl);
  const idIdx = matchHeaderColumnIndex(headers, req.postIdHeader, POST_FIELD_KEYWORDS.postId);
  const platIdx = matchHeaderColumnIndex(
    headers,
    req.platformHeader,
    DIRECTORY_COLUMN_KEYWORDS.platformHeader,
  );

  if (urlIdx < 0 && idIdx < 0) {
    throw Error(`未在「${targetSheetName}」表头中匹配到“贴文链接”或“贴文 ID”列`);
  }

  const resolvedBindings: ResolvedBinding[] = [];
  for (const binding of req.bindings) {
    const colIndex = matchHeaderColumnIndex(
      headers,
      binding.targetHeader,
      POST_FIELD_KEYWORDS[binding.fieldKey],
    );
    if (colIndex >= 0) {
      resolvedBindings.push({ fieldKey: binding.fieldKey, colIndex });
    }
  }
  if (resolvedBindings.length === 0) {
    throw Error('所选回填字段均未匹配到表格中的有效列标题，请先解析表头并核对绑定');
  }

  const onlyRows = internalOpts?.onlyRowNumbers;
  const minOnlyRow = onlyRows && onlyRows.size > 0 ? Math.max(2, Math.min(...onlyRows)) : undefined;
  const maxOnlyRow = onlyRows && onlyRows.size > 0 ? Math.max(2, Math.max(...onlyRows)) : undefined;
  const startRow = minOnlyRow ?? Math.max(2, req.rowRange?.startRow ?? 2);
  const endRow = maxOnlyRow ?? req.rowRange?.endRow;
  const neededCols = [urlIdx, idIdx, platIdx, ...resolvedBindings.map((b) => b.colIndex)].filter(
    (c) => c >= 0,
  );
  const sparse = await readSparseColumns({
    host,
    spreadsheetId,
    sheetTitle: targetSheetName,
    columns: neededCols,
    formulaColumns: urlIdx >= 0 ? [urlIdx] : [],
    startRow,
    ...(endRow ? { endRow } : {}),
    maxSheetRowCount: resolvedTarget.rowCount,
    maxSheetColumnCount: resolvedTarget.columnCount,
  });

  const now = deps.getNowMs();
  const jobId = `bkf_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
  const rowSpecs: BackfillRowSpec[] = [];
  const items: ExportJobItemRecord[] = [];
  const rowNumbersByItemId: Record<string, number> = {};
  let skippedPreFilledRows = 0;

  for (let rowNum = startRow; rowNum <= sparse.lastRow; rowNum += 1) {
    if (onlyRows && !onlyRows.has(rowNum)) continue;
    if (!req.overwriteExisting) {
      const needsAnyCell = resolvedBindings.some(
        (b) => sparse.getFormatted(rowNum, b.colIndex).trim().length === 0,
      );
      if (!needsAnyCell) {
        skippedPreFilledRows += 1;
        continue;
      }
    }

    const rawUrl = urlIdx >= 0 ? sparse.getUrl(rowNum, urlIdx) : '';
    const rawId = idIdx >= 0 ? sparse.getFormatted(rowNum, idIdx).trim() : '';
    const platformCell = platIdx >= 0 ? sparse.getFormatted(rowNum, platIdx) : '';
    const platform = detectPlatformFromCellOrUrl(
      platformCell,
      rawUrl || rawId,
      req.defaultPlatform,
    );
    const targetUrl =
      rawUrl && /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : rawId
          ? reconstructPostUrlFromId(rawId, platform)
          : '';
    if (!targetUrl) continue;

    const existingByCol: Record<number, string> = {};
    for (const b of resolvedBindings) {
      existingByCol[b.colIndex] = sparse.getFormatted(rowNum, b.colIndex);
    }

    const adapter = jobRunner.getAdapter(platform);
    const itemId = `${jobId}_row_${rowNum}`;
    rowNumbersByItemId[itemId] = rowNum;
    rowSpecs.push({
      itemId,
      sheetRowNumber: rowNum,
      platform,
      targetUrl,
      existingByCol,
    });
    items.push({
      id: itemId,
      jobId,
      targetUrl,
      status: adapter.enabled ? 'pending' : 'failed',
      assignedProfileId: null,
      extractedCount: 0,
      errorMessage: adapter.enabled ? null : `${platform} 导出适配器未启用`,
      updatedAtMs: now,
    });
  }

  if (items.length === 0) {
    throw Error(
      skippedPreFilledRows > 0
        ? `全部 ${skippedPreFilledRows} 行目标单元格均已有值（未勾选覆盖已有内容）`
        : `在「${targetSheetName}」选定行范围内未找到有效的贴文链接或贴文 ID`,
    );
  }

  const baseDemandEnrich = resolveDemandDrivenEnrich(
    resolvedBindings.map((b) => b.fieldKey),
    req.targetLang,
    req.allowRehostImages,
  );
  const enrichOptions = ExportEnrichOptionsSchema.parse({
    ...baseDemandEnrich,
    ...(req.requireColabForAudio !== undefined
      ? { requireColabForAudio: req.requireColabForAudio }
      : {}),
    ...(req.maxAudioDurationSec !== undefined
      ? { maxAudioDurationSec: req.maxAudioDurationSec }
      : {}),
    ...(req.textTranslationEngine !== undefined
      ? {
          textTranslationEngine: req.textTranslationEngine,
          ...(req.textTranslationEngine === 'ai-studio' ? { disallowGoogleFallback: true } : {}),
        }
      : {}),
    ...(req.audioTranslationEngine !== undefined
      ? {
          audioTranslationEngine: req.audioTranslationEngine,
          ...(req.audioTranslationEngine === 'ai-studio'
            ? { disallowGoogleFallbackForAudio: true }
            : {}),
        }
      : {}),
    ...(req.aiStudioModelId?.trim() ? { aiStudioModelId: req.aiStudioModelId.trim() } : {}),
    ...(req.aiStudioThinkingLevel !== undefined
      ? { aiStudioThinkingLevel: req.aiStudioThinkingLevel }
      : {}),
    ...(req.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: req.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
  });

  const uniquePlatforms = [...new Set(rowSpecs.map((s) => s.platform))];
  const resolvedJobPlatform =
    uniquePlatforms.length === 1 && uniquePlatforms[0] ? uniquePlatforms[0] : req.defaultPlatform;

  const job: ExportJobRecord = {
    id: jobId,
    platform: resolvedJobPlatform,
    mode: 'single',
    urls: rowSpecs.map((s) => s.targetUrl),
    dateFrom: null,
    dateTo: null,
    maxCount: 1,
    minLikes: 0,
    taskKind: 'post-backfill',
    profileIds: [...req.profileIds],
    enrich: enrichOptions,
    presetId: STANDARD_17_PRESET_ID,
    sheets: {
      spreadsheetUrlOrId: req.spreadsheetUrlOrId,
      sheetName: targetSheetName,
    },
    status: 'queued',
    totalTargets: items.length,
    completedTargets: 0,
    writtenTargets: 0,
    skippedTargets: skippedPreFilledRows,
    failedTargets: 0,
    extractedPosts: 0,
    enrichedPosts: 0,
    appendedPosts: 0,
    updatedPosts: 0,
    skippedPosts: 0,
    warningCount: 0,
    stageSummary: `准备回填 ${items.length} 条贴文`,
    lastError: null,
    createdAtMs: now,
    updatedAtMs: now,
    finishedAtMs: null,
  };

  const retryMeta: JobRetryMeta = {
    kind: 'post-backfill',
    request: req,
    rowNumbersByItemId,
  };
  store.createJob(job, items, retryMeta);
  host.events.emit('post-exporter-updated');

  void executePostBackfillJob(deps, {
    jobId,
    req,
    spreadsheetId,
    targetSheetName,
    resolvedBindings,
    rowSpecs,
    enrichOptions,
    skippedPreFilledRows,
  }).catch((err) => {
    deps.handleUnhandledJobError(jobId, 'POST_BACKFILL_JOB_UNHANDLED', err);
  });

  return {
    job: store.getJob(jobId) ?? job,
    items: store.listJobItems(jobId),
    skippedPreFilledRows,
  };
}

async function executePostBackfillJob(
  deps: PostBackfillExecutorDeps,
  params: {
    readonly jobId: string;
    readonly req: PostBackfillJobRequest;
    readonly spreadsheetId: string;
    readonly targetSheetName: string;
    readonly resolvedBindings: readonly ResolvedBinding[];
    readonly rowSpecs: readonly BackfillRowSpec[];
    readonly enrichOptions: ReturnType<typeof ExportEnrichOptionsSchema.parse>;
    readonly skippedPreFilledRows: number;
  },
): Promise<void> {
  const { host, store, jobRunner, activeJobs } = deps;
  const {
    jobId,
    req,
    spreadsheetId,
    targetSheetName,
    resolvedBindings,
    rowSpecs,
    enrichOptions,
    skippedPreFilledRows,
  } = params;
  const job = store.getJob(jobId);
  if (!job) return;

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

  const needsSocialCrawl = resolvedBindings.some(
    (b) => b.fieldKey !== 'audioText' && b.fieldKey !== 'audioTextTranslated',
  );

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

    const specByItemId = new Map(rowSpecs.map((s) => [s.itemId, s]));
    let completedTargets = 0;
    let failedTargets = 0;
    let extractedPosts = 0;
    let enrichedPosts = 0;
    let warningCount = 0;
    let securityStopStatus: ExportJobStatus | null = null;
    let securityStopReason: string | null = null;
    let workerProfiles: string[] = [...candidates];

    const specExtractedPost = new Map<string, UnifiedPostRecord>();
    const allCollected = new Map<string, UnifiedPostRecord>();

    if (!needsSocialCrawl) {
      // Fast audio-only backfill: sheet rows already provide post URLs, so skip social tab scraping completely
      store.updateJob(jobId, {
        status: 'running',
        lastError: null,
        stageSummary: `音频直通回填准备中 (${rowSpecs.length} 行)`,
      });
      host.events.emit('post-exporter-updated');

      const audioColIdx = resolvedBindings.find((b) => b.fieldKey === 'audioText')?.colIndex;
      const audioTrColIdx = resolvedBindings.find(
        (b) => b.fieldKey === 'audioTextTranslated',
      )?.colIndex;
      const nowMs = deps.getNowMs();

      for (const spec of rowSpecs) {
        const existingAudio =
          !req.overwriteExisting && audioColIdx !== undefined
            ? (spec.existingByCol[audioColIdx] ?? '').trim()
            : '';
        const existingAudioTr =
          !req.overwriteExisting && audioTrColIdx !== undefined
            ? (spec.existingByCol[audioTrColIdx] ?? '').trim()
            : '';
        const derivedId =
          /(?:\/(?:videos?|reel|reels|posts|p|shorts)\/|v=)([A-Za-z0-9_-]{5,})/i.exec(
            spec.targetUrl,
          )?.[1] ?? `row_${spec.sheetRowNumber}`;
        const stubPost: UnifiedPostRecord = {
          platform: spec.platform,
          postId: derivedId,
          postUrl: spec.targetUrl,
          publishedAtIso: null,
          publishedAtEpochMs: null,
          imageUrls: [],
          hostedImageUrl: null,
          likesCount: null,
          commentsCount: null,
          sharesCount: null,
          viewsCount: null,
          contentText: '',
          contentTextTranslated: '',
          ocrText: '',
          ocrTextTranslated: '',
          audioText: existingAudio,
          audioTextTranslated: existingAudioTr,
          postType: '视频',
          originType: '原创贴',
          editedStatus: '无法识别',
          authorId: '',
          authorName: '',
          sourceType: 'single',
          sourceUrl: spec.targetUrl,
          rawPacketSource: 'backfill-audio-direct',
          capturedAtMs: nowMs,
        };
        store.upsertPost(stubPost, jobId, []);
        allCollected.set(`${stubPost.platform}:${stubPost.postId}`, stubPost);
        specExtractedPost.set(spec.itemId, stubPost);
        completedTargets += 1;
        extractedPosts += 1;
        store.updateJobItem(spec.itemId, {
          status: 'completed',
          extractedCount: 1,
          errorMessage: null,
        });
      }
      store.updateJob(jobId, {
        completedTargets,
        extractedPosts,
        stageSummary: `音频直通转录中 (${rowSpecs.length} 行)`,
      });
      host.events.emit('post-exporter-updated');
    } else {
      const runnableSpecs = rowSpecs.filter((s) => jobRunner.getAdapter(s.platform).enabled);
      const carrierRules = store.listCarrierRules();
      const serviceReadyByPlatform = await resolveServiceReadyByPlatform(host);
      const routing: PlatformRoutingPlan<BackfillRowSpec> = buildPlatformRoutingPlan(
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
        const msg =
          '待回填贴文所属平台已分配的 Chrome 载体当前均离线，请先启动对应浏览器或调整载体分配';
        store.updateJob(jobId, {
          status: 'failed',
          completedTargets: rowSpecs.length,
          failedTargets: rowSpecs.length,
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

      workerProfiles = dispatch.workerProfiles;
      routing.setActiveWorkers(workerProfiles);

      completedTargets = rowSpecs.length - runnableSpecs.length + routing.blocked.length;
      failedTargets = rowSpecs.length - runnableSpecs.length + routing.blocked.length;

      store.updateJob(jobId, {
        status: 'running',
        completedTargets,
        failedTargets,
        lastError: null,
        stageSummary: `回填采集中 ${completedTargets}/${rowSpecs.length}`,
      });
      host.events.emit('post-exporter-updated');

      const tripThreshold = Math.max(1, deps.consecutiveFailuresToTrip);
      const consecutiveFailuresByProfile = new Map<string, number>();
      const interTargetDelayFn = deps.getInterTargetDelayFn();
      const riskLedger = jobRunner.getRiskLedger();
      let lastClaimDeniedReason: string | null = null;

      const handleBackfillFailure = (
        profileId: string,
        spec: BackfillRowSpec,
        reason: string,
        gateStatus?: 'verification_required' | 'login_required',
      ): void => {
        const hasSibling = routing.hasOtherHealthyProfileForPlatform(spec.platform, profileId);
        if (gateStatus) {
          const { orphanedItems } = routing.tripProfile(profileId, reason, gateStatus);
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
                errorMessage: `载体 ${profileId} 已熔断(${reason})，已重排至健康载体`,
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
            store.updateJobItem(orphan.itemId, {
              status: 'skipped',
              errorMessage: `平台 ${orphan.platform} 载体已熔断: ${reason}`,
            });
          }
          if (!routing.hasAnyHealthyWorkerWithPendingWork()) {
            securityStopStatus = gateStatus;
            securityStopReason = reason;
            jobCtrl.abort(gateStatus);
          }
          return;
        }

        const consec = (consecutiveFailuresByProfile.get(profileId) ?? 0) + 1;
        consecutiveFailuresByProfile.set(profileId, consec);
        if (consec >= tripThreshold && hasSibling) {
          routing.tripProfile(profileId, `连续失败 ${consec} 次: ${reason}`);
          const requeued = routing.requeue(spec, {
            countAsProfileRetry: true,
            fromProfileId: profileId,
          });
          if (requeued) {
            warningCount += 1;
            store.updateJobItem(spec.itemId, {
              status: 'pending',
              assignedProfileId: null,
              errorMessage: `载体 ${profileId} 连续失败已熔断，已重排至健康载体`,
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

      const absorbBackfillResult = (
        profileId: string,
        spec: BackfillRowSpec,
        extractRes: AdapterExtractResult,
      ): void => {
        warningCount += extractRes.warnings.length;

        if (
          extractRes.status === 'VERIFICATION_REQUIRED' ||
          extractRes.status === 'LOGIN_REQUIRED'
        ) {
          const isVerify = extractRes.status === 'VERIFICATION_REQUIRED';
          handleBackfillFailure(
            profileId,
            spec,
            extractRes.errorMessage ??
              (isVerify ? '触发平台安全验证，已立即停止' : '触发登录门禁，已立即停止'),
            isVerify ? 'verification_required' : 'login_required',
          );
          return;
        }

        const firstPost = extractRes.posts[0];
        if (extractRes.status !== 'OK' || !firstPost) {
          handleBackfillFailure(profileId, spec, extractRes.errorMessage ?? '未抓取到目标贴文数据');
          return;
        }

        consecutiveFailuresByProfile.set(profileId, 0);
        store.upsertPost(firstPost, jobId, extractRes.warnings);
        allCollected.set(`${firstPost.platform}:${firstPost.postId}`, firstPost);
        specExtractedPost.set(spec.itemId, firstPost);
        completedTargets += 1;
        extractedPosts += 1;
        store.updateJobItem(spec.itemId, {
          status: 'completed',
          extractedCount: 1,
          errorMessage: extractRes.warnings[0] ?? null,
        });
      };

      const poolResult = await runDynamicPlatformCarrierPool<BackfillRowSpec>({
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
        createWorkerPromise: async (profileId) => {
          activeRuntime.activeProfiles.add(profileId);
          try {
            await runHybridProfileWorker({
              host,
              profileId,
              purpose: `post-exporter:backfill:${jobId}`,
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
              getTimeoutMs: () => 150_000,
              getTargetSpec: (spec) => ({
                platform: spec.platform,
                mode: 'single',
                targetUrl: spec.targetUrl,
              }),
              ...(riskLedger
                ? {
                    canClaimOnProfile: (claimProfileId: string, spec: BackfillRowSpec) => {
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
              runWithTabWorker: async (spec, handle, itemSignal, navigateToTarget) => {
                const adapter = jobRunner.getAdapter(spec.platform);
                const extractRes = await extractViaTabWorkerOrMockAdapter({
                  adapter,
                  profileId,
                  handle,
                  mode: 'single',
                  targetUrl: spec.targetUrl,
                  dateFromMs: null,
                  dateToMs: null,
                  maxCount: 1,
                  signal: itemSignal,
                  ...(navigateToTarget ? { navigateToTarget } : {}),
                  onProgress: (count) => {
                    store.updateJobItem(spec.itemId, { extractedCount: count });
                  },
                });
                absorbBackfillResult(profileId, spec, extractRes);
              },
              runWithLegacySession: async (spec, session, itemSignal) => {
                const adapter = jobRunner.getAdapter(spec.platform);
                const extractRes = await adapter.extract({
                  mode: 'single',
                  targetUrl: spec.targetUrl,
                  dateFromMs: null,
                  dateToMs: null,
                  maxCount: 1,
                  session,
                  signal: itemSignal,
                  onProgress: (count) => {
                    store.updateJobItem(spec.itemId, { extractedCount: count });
                  },
                });
                absorbBackfillResult(profileId, spec, extractRes);
              },
              onItemAbortedByJob: (spec, msg) => {
                store.updateJobItem(spec.itemId, {
                  status: 'skipped',
                  errorMessage: msg,
                });
              },
              onItemFailed: (spec, msg) => {
                handleBackfillFailure(profileId, spec, msg);
              },
              onItemFinally: (spec) => {
                routing.markItemSettled(spec.itemId, profileId);
                store.updateJob(jobId, {
                  completedTargets,
                  failedTargets,
                  extractedPosts,
                  enrichedPosts,
                  warningCount,
                  stageSummary: `回填采集中 ${completedTargets}/${rowSpecs.length}`,
                });
                host.events.emit('post-exporter-updated');
              },
            });
          } finally {
            activeRuntime.activeProfiles.delete(profileId);
            routing.markWorkerExited(profileId);
          }
        },
      });

      if (poolResult.participatedProfiles.length > 0) {
        workerProfiles = [...poolResult.participatedProfiles];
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
            store.updateJobItem(spec.itemId, {
              status: 'skipped',
              extractedCount: 0,
              errorMessage: securityStopReason ?? '任务已停止',
            });
          }
        }
        store.updateJob(jobId, {
          completedTargets,
          failedTargets,
          extractedPosts,
          enrichedPosts,
          warningCount,
          stageSummary: `回填采集中 ${completedTargets}/${rowSpecs.length}`,
        });
        host.events.emit('post-exporter-updated');
      }

      if (reservedProfiles.length > 0) {
        host.workboard.releaseReservation(reservedProfiles);
        reservedProfiles = [];
      }
    }

    const needsEnrichment =
      enrichOptions.rehostImages ||
      enrichOptions.translateText ||
      enrichOptions.ocrImages ||
      enrichOptions.translateOcr ||
      enrichOptions.transcribeAudio;
    if (!jobCtrl.signal.aborted && needsEnrichment && allCollected.size > 0) {
      const enrichProfileId = workerProfiles[0];
      const enrichPolicy = resolveEnrichPolicyDefaults(enrichOptions);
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
      const enriched = await runEnrichmentPipeline({
        host,
        posts: [...allCollected.values()],
        options: enrichOptions,
        ...(enrichProfileId ? { profileId: enrichProfileId } : {}),
        ...(ocrProfileId ? { ocrProfileId } : {}),
        ...(audioProfileId ? { audioProfileId } : {}),
        signal: jobCtrl.signal,
        onStageProgress: (stageLabel) => {
          store.updateJob(jobId, {
            stageSummary: stageLabel,
          });
          host.events.emit('post-exporter-updated');
        },
      });
      warningCount += enriched.warnings.length;
      enrichedPosts = enriched.enrichedCount;
      for (const p of enriched.posts) {
        allCollected.set(`${p.platform}:${p.postId}`, p);
        store.upsertPost(p, jobId, resolveWarningsForPost(enriched, p.postId));
      }
      store.updateJob(jobId, { enrichedPosts, warningCount });
      host.events.emit('post-exporter-updated');
    }

    let finalLastError: string | null = securityStopReason;
    let writtenTargets = 0;
    let updatedPosts = 0;
    if (!jobCtrl.signal.aborted && specExtractedPost.size > 0) {
      const updates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
      const updatedRows = new Set<number>();
      for (const [itemId, post] of specExtractedPost.entries()) {
        const spec = specByItemId.get(itemId);
        if (!spec) continue;
        const finalPost = allCollected.get(`${post.platform}:${post.postId}`) ?? post;

        for (const binding of resolvedBindings) {
          const existingCell = (spec.existingByCol[binding.colIndex] ?? '').trim();
          if (!req.overwriteExisting && existingCell.length > 0) {
            continue;
          }
          const cellVal = extractColumnCellValue(finalPost, binding.fieldKey);
          if (!cellVal.trim() && existingCell.length === 0) {
            continue;
          }
          updates.push({
            rowNumber: spec.sheetRowNumber,
            colIndex: binding.colIndex,
            value: cellVal,
          });
          updatedRows.add(spec.sheetRowNumber);
        }
      }

      if (updates.length > 0) {
        try {
          await host.googleSheets.batchUpdateCells(spreadsheetId, targetSheetName, updates);
          writtenTargets = updatedRows.size;
          updatedPosts = updatedRows.size;
        } catch (err) {
          warningCount += 1;
          finalLastError = `回填 Google Sheets 单元格失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }

    const currentAfter = store.getJob(jobId);
    const latestItems = store.listJobItems(jobId);
    failedTargets = latestItems.filter(
      (it) =>
        it.status === 'failed' ||
        it.status === 'verification_required' ||
        it.status === 'login_required',
    ).length;

    let finalStatus: ExportJobStatus = 'completed';
    if (securityStopStatus) {
      finalStatus = securityStopStatus;
    } else if (currentAfter?.status === 'stopped' || jobCtrl.signal.aborted) {
      finalStatus = 'stopped';
      finalLastError = finalLastError ?? '任务已停止';
    } else if (extractedPosts === 0 && completedTargets > 0) {
      if (latestItems.length > 0 && latestItems.every((it) => it.status === 'failed')) {
        finalStatus = 'failed';
        finalLastError = latestItems[0]?.errorMessage ?? '所有回填目标均采集失败';
      }
    }

    const abortedSkippedTargets = latestItems.filter((it) => it.status === 'skipped').length;
    store.updateJob(jobId, {
      status: finalStatus,
      completedTargets,
      writtenTargets,
      skippedTargets: skippedPreFilledRows + abortedSkippedTargets,
      failedTargets,
      extractedPosts,
      enrichedPosts,
      updatedPosts,
      warningCount,
      stageSummary: formatCompletionBillSummary({
        status: finalStatus,
        writtenTargets,
        activeTargets: rowSpecs.length,
        appendedPosts: 0,
        updatedPosts,
        skippedPosts: skippedPreFilledRows,
        skippedTodayTargets: 0,
        skippedOtherTargets: abortedSkippedTargets,
        failedTargets,
        unitLabel: '行',
      }),
      lastError: finalLastError,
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
