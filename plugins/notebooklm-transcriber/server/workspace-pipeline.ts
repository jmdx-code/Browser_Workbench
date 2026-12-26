import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { COLAB_DOWNLOAD_CONCURRENCY_PER_NODE, type ColabController } from './colab-controller.js';
import {
  buildWorkspacePipelineStatus,
  resolveDynamicDownloadCandidates,
  runDynamicColabWorkerJoiner,
} from './direct-stream-helpers.js';
import type { DownloadedMediaFile, LocalMediaEngine } from './local-media-engine.js';
import type { NotebookDriver, NotebookUploadSession } from './notebook-driver.js';
import {
  type NotebookSessionOps,
  delayAbortable,
  isGateErrorMessage,
  runWithNotebookSession,
} from './session-batch-ops.js';
import type { NotebookLmStore } from './store.js';
import {
  DEFAULT_MAX_AUDIO_DURATION_SEC,
  type TranscriptTaskResult,
  type WorkspacePipelineStatus,
  type WorkspaceRowRecord,
  type WorkspaceRunRequest,
  deriveAutoDisplayId,
  isQuotaErrorMessage,
  normalizeMediaUrl,
  raceWithAbortSignal,
  sanitizeFileName,
  translateTranscriptViaGoogleCapability,
} from './types.js';

const MAX_CONCURRENT_UPLOADS_PER_NOTEBOOK = 3;
const SINGLE_UPLOAD_TIMEOUT_MS = 240_000;
const SUMMARY_REFRESH_INTERVAL_MS = 20_000;
const GOOGLE_TRANSLATE_CHUNK_CHARS = 3_800;
const GOOGLE_TRANSLATE_TIMEOUT_MS = 180_000;

type DownloadedMediaFileWithMeta = DownloadedMediaFile & {
  fileName?: string;
  videoId?: string;
  title?: string;
};

type PreparedColabWithMeta = Awaited<ReturnType<ColabController['prepareDownloadViaNode']>> & {
  videoId?: string;
  video_id?: string;
};

interface ReadyUploadItem {
  row: WorkspaceRowRecord;
  fileName: string;
  engineUsed: 'colab' | 'local' | 'youtube-direct';
  backendLabel: string;
  mimeType: string;
  sizeBytes: number;
  colabProfileId?: string;
  colabTaskId?: string;
  localDownload?: DownloadedMediaFile;
  markConsumed?: () => void;
  cleanup: () => Promise<void>;
}

interface InFlightSourceItem {
  row: WorkspaceRowRecord;
  itemLabel: string;
  fileName: string;
  sourceId: string;
  engineUsed: 'colab' | 'local' | 'youtube-direct';
  startedAtMs: number;
}

interface PendingTranslationItem {
  row: WorkspaceRowRecord;
  itemLabel: string;
  sourceId: string;
  sourceName: string;
  transcript: string;
  engineUsed: 'colab' | 'local' | 'youtube-direct';
}

interface NotebookWorkerState {
  profileId: string;
  notebookId: string;
  displayName: string;
  preferredTabId?: number;
  ops: NotebookSessionOps | null;
  sourceCount: number;
  maxSources: number;
  lastSummaryRefreshAtMs: number;
  refreshingSummary: boolean;
  uploading: number;
  transcribingMap: Map<string, InFlightSourceItem>;
  pendingTranslations: PendingTranslationItem[];
  translating: number;
  gateError: string | null;
  chatBusy: boolean;
  closed: boolean;
}

export interface ThreeStageWorkspacePipelineParams {
  host: PluginHostSdk;
  store: NotebookLmStore;
  driver: NotebookDriver;
  colab: ColabController;
  localMedia: LocalMediaEngine;
  jobId: string;
  req: WorkspaceRunRequest;
  targetRows: readonly WorkspaceRowRecord[];
  reservedProfiles: readonly string[];
  notebooksByProfile: ReadonlyMap<string, readonly string[]>;
  preferredTabByTarget: ReadonlyMap<string, number>;
  profileDisplayNames: ReadonlyMap<string, string>;
  signal: AbortSignal;
  waitIfPaused: () => Promise<void>;
  onActiveProfileChange: (profileId: string, active: boolean) => void;
  onStatusChange: (status: WorkspacePipelineStatus | null) => void;
  onProgress: (delta: {
    completed: number;
    failed: number;
    results: TranscriptTaskResult[];
  }) => void;
}

export async function runThreeStageWorkspacePipeline(
  params: ThreeStageWorkspacePipelineParams,
): Promise<{
  completedCount: number;
  failedCount: number;
  results: TranscriptTaskResult[];
  unconsumedCount: number;
}> {
  const { host, store, driver, colab, localMedia, jobId, req, signal } = params;
  const initSettings = store.getSettings();
  const enableTranslation = req.enableTranslation ?? initSettings.enableTranslation;
  const translateProvider = req.translateProvider ?? initSettings.translateProvider;
  const autoDeleteSource = req.autoDeleteSource ?? initSettings.autoDeleteSource;
  const targetLang = req.targetLang ?? initSettings.targetLang;

  const notebookStates: NotebookWorkerState[] = [];
  for (const profileId of params.reservedProfiles) {
    const nbIds = params.notebooksByProfile.get(profileId) ?? [];
    for (const notebookId of nbIds) {
      const tabId = params.preferredTabByTarget.get(`${profileId}::${notebookId}`);
      notebookStates.push({
        profileId,
        notebookId,
        displayName: params.profileDisplayNames.get(profileId) || profileId.slice(0, 6),
        preferredTabId: tabId,
        ops: null,
        sourceCount: 0,
        maxSources: initSettings.maxSourcesPerNotebook,
        lastSummaryRefreshAtMs: 0,
        refreshingSummary: false,
        uploading: 0,
        transcribingMap: new Map(),
        pendingTranslations: [],
        translating: 0,
        gateError: null,
        chatBusy: false,
        closed: false,
      });
    }
  }

  const allResults: TranscriptTaskResult[] = [];
  let completedCount = 0;
  let failedCount = 0;
  let activeDownloads = 0;
  let localActiveDownloads = 0;
  const colabActiveByProfile = new Map<string, number>();
  let backendRrCounter = 0;

  const applyAutoDisplayId = (
    row: WorkspaceRowRecord,
    meta?: { fileName?: string; videoId?: string },
  ): WorkspaceRowRecord => {
    if (row.displayId.trim()) return row;
    const derived = deriveAutoDisplayId({
      url: row.url,
      fileName: meta?.fileName,
      videoId: meta?.videoId,
    });
    if (!derived) return row;
    row.displayId = derived;
    store.updateWorkspaceRow(row.rowId, { displayId: derived });
    return row;
  };

  const needTranscribeQueue: WorkspaceRowRecord[] = [];
  const needTranslateOnlyRows: WorkspaceRowRecord[] = [];
  for (const row of params.targetRows) {
    if (row.transcript.trim()) {
      applyAutoDisplayId(row);
      if (enableTranslation && !row.translation.trim()) {
        needTranslateOnlyRows.push(row);
      } else {
        completedCount += 1;
        store.updateWorkspaceRow(row.rowId, {
          phase: 'done',
          translationPhase: row.translation.trim() ? 'done' : row.translationPhase,
          locked: true,
        });
        allResults.push({
          itemId: row.rowId,
          postUrl: row.url,
          videoUrl: row.url,
          sourceId: row.sourceId || undefined,
          notebookId: row.notebookId,
          engineUsed: row.engineUsed || 'local',
          transcript: row.transcript,
          translation: row.translation,
          status: 'completed',
          sheetSynced: false,
        });
      }
    } else {
      needTranscribeQueue.push(row);
    }
  }

  const uploadBuffer: ReadyUploadItem[] = [];
  const googleTranslateQueue: PendingTranslationItem[] = [];
  let googleTranslating = 0;
  let googleUpstreamDone = false;
  let downloadWorkersFinished = needTranscribeQueue.length === 0;
  let pipelineDrainDone = false;
  let waitingForQuota = false;
  let backpressureReason = '';
  const waiters = new Set<() => void>();

  if (enableTranslation && translateProvider === 'google' && needTranslateOnlyRows.length > 0) {
    for (const row of needTranslateOnlyRows.splice(0, needTranslateOnlyRows.length)) {
      googleTranslateQueue.push({
        row,
        itemLabel: row.displayId || row.rowId,
        sourceId: row.sourceId,
        sourceName: row.displayId || row.rowId,
        transcript: row.transcript,
        engineUsed: row.engineUsed || 'local',
      });
    }
  }

  const wakeAllWaiters = (): void => {
    const list = [...waiters];
    waiters.clear();
    for (const wake of list) wake();
  };

  const waitForSignalOrChange = async (timeoutMs = 1500): Promise<void> => {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  };

  const recordOutcome = (res: TranscriptTaskResult): void => {
    allResults.push(res);
    if (res.status === 'completed') completedCount += 1;
    else failedCount += 1;
    params.onProgress({
      completed: res.status === 'completed' ? 1 : 0,
      failed: res.status === 'failed' ? 1 : 0,
      results: [res],
    });
  };

  const markRowCompleted = (opts: {
    row: WorkspaceRowRecord;
    sourceId?: string;
    notebookId: string;
    engineUsed: 'colab' | 'local' | 'youtube-direct';
    transcript: string;
    translation: string;
    updateTranslation?: boolean;
  }): void => {
    if (opts.updateTranslation) {
      store.updateWorkspaceRow(opts.row.rowId, {
        translation: opts.translation,
        translationPhase: 'done',
        error: '',
        locked: true,
      });
    }
    recordOutcome({
      itemId: opts.row.rowId,
      postUrl: opts.row.url,
      videoUrl: opts.row.url,
      sourceId: opts.sourceId || undefined,
      notebookId: opts.notebookId,
      engineUsed: opts.engineUsed,
      transcript: opts.transcript,
      translation: opts.translation,
      status: 'completed',
      sheetSynced: false,
    });
  };

  const markRowFailed = (
    row: WorkspaceRowRecord,
    msg: string,
    extra?: Partial<Omit<WorkspaceRowRecord, 'rowId'>>,
  ): void => {
    const itemLabel = row.displayId || row.rowId;
    const hasTranscript = Boolean((extra?.transcript ?? row.transcript).trim());
    store.updateWorkspaceRow(row.rowId, {
      ...extra,
      phase: hasTranscript ? 'done' : 'failed',
      translationPhase: row.translation.trim()
        ? 'done'
        : enableTranslation
          ? 'failed'
          : row.translationPhase,
      error: msg,
      locked: Boolean(row.displayId.trim()),
    });
    store.appendLog(jobId, 'error', `[${itemLabel}] 失败: ${msg}`);
    recordOutcome({
      itemId: row.rowId,
      postUrl: row.url,
      videoUrl: row.url,
      sourceId: extra?.sourceId ?? (row.sourceId || undefined),
      notebookId: extra?.notebookId ?? row.notebookId,
      engineUsed: extra?.engineUsed || row.engineUsed || 'local',
      transcript: extra?.transcript ?? row.transcript,
      translation: row.translation,
      status: 'failed',
      error: msg,
      sheetSynced: false,
    });
  };

  const buildStatus = (): WorkspacePipelineStatus =>
    buildWorkspacePipelineStatus({
      active: !signal.aborted,
      totalRows: params.targetRows.length,
      downloading: activeDownloads,
      downloadedBuffer: uploadBuffer.length,
      completedRows: completedCount,
      failedRows: failedCount,
      waitingForQuota,
      backpressureReason,
      googleTranslating,
      googleTranslateQueueLen: googleTranslateQueue.length,
      notebookStates: notebookStates.map((nb) => ({
        notebookId: nb.notebookId,
        profileId: nb.profileId,
        displayName: nb.displayName,
        sourceCount: nb.sourceCount,
        maxSources: nb.maxSources,
        uploading: nb.uploading,
        transcribingMapSize: nb.transcribingMap.size,
        pendingTranslationsLen: nb.pendingTranslations.length,
        translating: nb.translating,
      })),
    });

  const emitStatus = (): void => {
    params.onStatusChange(buildStatus());
    host.events.emit('notebooklm-transcriber-updated');
  };

  const fixedColabs =
    req.enabledColabProfileIds && req.enabledColabProfileIds.length > 0
      ? req.enabledColabProfileIds.map((s) => s.trim()).filter(Boolean)
      : initSettings.enabledColabProfileIds;
  const requestedColabs = fixedColabs.length > 0 ? fixedColabs : colab.getReadyProfileIds();

  const healthyColabIds: string[] = [];
  if (needTranscribeQueue.length > 0 && initSettings.downloadEngine !== 'local') {
    for (const pid of requestedColabs) {
      const check = await colab.ensureHealthyForDispatch(pid);
      if (check.healthy) {
        healthyColabIds.push(pid);
      } else {
        store.appendLog(
          jobId,
          'warn',
          `Colab 节点 ${pid} 健康检查未通过，已跳过: ${check.error || '未就绪'}`,
        );
      }
    }
  }

  const allowLocalPreflight =
    req.enableLocalYtDlp !== undefined ? req.enableLocalYtDlp : initSettings.enableLocalYtDlp;
  const toolchain = localMedia.inspectToolchain();

  const buildDownloadCandidates = (mediaUrl: string) => {
    const liveSettings = store.getSettings();
    const allowLocal =
      req.enableLocalYtDlp !== undefined
        ? req.enableLocalYtDlp
        : liveSettings.downloadEngine !== 'colab' && liveSettings.enableLocalYtDlp;
    const picked = resolveDynamicDownloadCandidates({
      mediaUrl,
      downloadEngine: liveSettings.downloadEngine,
      fixedColabs,
      colab,
      colabActiveByProfile,
      allowLocal,
      localActiveDownloads,
      ytDlpAvailable: toolchain.ytDlpAvailable,
      rrCounter: backendRrCounter,
    });
    backendRrCounter = picked.nextRrCounter;
    return picked.slots;
  };

  if (needTranscribeQueue.length > 0) {
    const anyUsable =
      healthyColabIds.length > 0 ||
      (allowLocalPreflight &&
        (toolchain.ytDlpAvailable ||
          needTranscribeQueue.every((r) => {
            const u = normalizeMediaUrl(r.url).toLowerCase();
            return u.includes('drive.google.com') || u.includes('docs.google.com');
          })));
    if (!anyUsable) {
      const errMsg =
        'NO_DOWNLOAD_BACKEND: 没有可用的媒体下载后端，请先启动至少一个 Colab 节点或启用本地 yt-dlp';
      for (const row of needTranscribeQueue.splice(0, needTranscribeQueue.length)) {
        markRowFailed(row, errMsg);
      }
      downloadWorkersFinished = true;
    }
  }

  const maxBufferCapacity = Math.max(
    6,
    notebookStates.length * 3,
    (healthyColabIds.length * COLAB_DOWNLOAD_CONCURRENCY_PER_NODE +
      (allowLocalPreflight ? initSettings.maxLocalConcurrentDownloads : 0)) *
      2,
  );

  const openLiveNotebooks = (): NotebookWorkerState[] =>
    notebookStates.filter((nb) => !nb.closed && !nb.gateError && nb.ops !== null);

  const hasAvailableNotebookCapacity = (): boolean =>
    openLiveNotebooks().some((nb) => nb.sourceCount < nb.maxSources);

  const anyFreeableWorkInFlight = (): boolean =>
    autoDeleteSource &&
    openLiveNotebooks().some(
      (nb) =>
        nb.uploading > 0 ||
        nb.transcribingMap.size > 0 ||
        nb.pendingTranslations.length > 0 ||
        nb.translating > 0,
    );

  const refreshBackpressureState = (): void => {
    const live = openLiveNotebooks();
    if (live.length === 0) {
      waitingForQuota = false;
      backpressureReason = '';
      return;
    }
    const allFull = live.every((nb) => nb.sourceCount >= nb.maxSources);
    const hasPendingWork =
      needTranscribeQueue.length > 0 || uploadBuffer.length > 0 || activeDownloads > 0;
    if (allFull && hasPendingWork && anyFreeableWorkInFlight()) {
      waitingForQuota = true;
      backpressureReason = '所有已选笔记本均已达上限，暂停下载/上传并等待翻译完成后释放来源空间';
    } else {
      waitingForQuota = false;
      backpressureReason = '';
    }
  };

  const cleanupAllBufferedDownloads = async (): Promise<void> => {
    while (uploadBuffer.length > 0) {
      const item = uploadBuffer.shift();
      if (item) {
        await item.cleanup().catch(() => {});
      }
    }
  };

  const pickBestNotebookForUpload = (): NotebookWorkerState | null => {
    const eligible = openLiveNotebooks().filter(
      (nb) => nb.sourceCount < nb.maxSources && nb.uploading < MAX_CONCURRENT_UPLOADS_PER_NOTEBOOK,
    );
    if (eligible.length === 0) return null;
    const scoreOf = (n: NotebookWorkerState): number =>
      n.uploading * 2 +
      n.transcribingMap.size +
      n.pendingTranslations.length * 0.5 +
      n.sourceCount * 0.1;
    eligible.sort((a, b) => scoreOf(a) - scoreOf(b));
    return eligible[0] ?? null;
  };

  const deleteSourceAndFreeSlot = async (
    nb: NotebookWorkerState,
    sourceId: string,
    itemLabel: string,
  ): Promise<void> => {
    if (!autoDeleteSource || !sourceId || !nb.ops || signal.aborted) return;
    try {
      await nb.ops.deleteSource(sourceId);
      nb.sourceCount = Math.max(0, nb.sourceCount - 1);
      refreshBackpressureState();
      wakeAllWaiters();
      emitStatus();
    } catch (delErr) {
      store.appendLog(
        jobId,
        'warn',
        `[${itemLabel}] 自动移除来源失败: ${delErr instanceof Error ? delErr.message : String(delErr)}`,
      );
    }
  };

  const canFlushNotebookBatch = (nb: NotebookWorkerState, batchSize: number): boolean => {
    if (nb.sourceCount >= nb.maxSources || nb.pendingTranslations.length >= batchSize) return true;
    return (
      downloadWorkersFinished &&
      uploadBuffer.length === 0 &&
      activeDownloads === 0 &&
      needTranscribeQueue.length === 0 &&
      needTranslateOnlyRows.length === 0 &&
      nb.uploading === 0 &&
      nb.transcribingMap.size === 0
    );
  };

  const flushTranslationsForNotebook = async (nb: NotebookWorkerState): Promise<void> => {
    if (
      nb.chatBusy ||
      nb.closed ||
      nb.gateError ||
      !nb.ops ||
      nb.pendingTranslations.length === 0
    ) {
      return;
    }
    const batchSize = req.translationBatchSize ?? store.getSettings().translationBatchSize;
    if (!canFlushNotebookBatch(nb, batchSize)) return;

    nb.chatBusy = true;
    try {
      while (!signal.aborted && !nb.closed && !nb.gateError && nb.pendingTranslations.length > 0) {
        if (!canFlushNotebookBatch(nb, batchSize)) break;
        await params.waitIfPaused();
        if (signal.aborted) break;

        const batch = nb.pendingTranslations.splice(0, Math.max(1, batchSize));
        nb.translating += batch.length;
        emitStatus();

        try {
          for (const ent of batch) {
            store.updateWorkspaceRow(ent.row.rowId, { translationPhase: 'working' });
          }
          const latestSettings = store.getSettings();
          const batchRes = await nb.ops.translateBatch({
            items: batch.map((g) => ({
              rowId: g.row.rowId,
              sourceId: g.sourceId,
              sourceName: g.sourceName,
              transcriptText: g.transcript,
            })),
            targetLang,
            customPrompt: latestSettings.customPrompt,
          });

          for (const g of batch) {
            const tr = batchRes.translations.get(g.row.rowId);
            if (tr) {
              await deleteSourceAndFreeSlot(nb, g.sourceId, g.itemLabel);
              markRowCompleted({
                row: g.row,
                sourceId: g.sourceId,
                notebookId: nb.notebookId,
                engineUsed: g.engineUsed,
                transcript: g.transcript,
                translation: tr,
                updateTranslation: true,
              });
            } else {
              const trErr =
                batchRes.errors.get(g.row.rowId) ??
                'NOTEBOOK_TRANSLATE_MISSING: NotebookLM 对话翻译未返回有效结果';
              // Delete source if notebook is full and autoDeleteSource is on so it doesn't jam remaining capacity
              if (autoDeleteSource && nb.sourceCount >= nb.maxSources && g.sourceId) {
                await deleteSourceAndFreeSlot(nb, g.sourceId, g.itemLabel);
              }
              markRowFailed(g.row, trErr, {
                transcript: g.transcript,
                sourceId: g.sourceId,
                notebookId: nb.notebookId,
                engineUsed: g.engineUsed,
              });
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isGateErrorMessage(msg)) {
            nb.gateError = msg;
            for (const g of batch) {
              if (g.row.transcript.trim()) {
                needTranslateOnlyRows.push(g.row);
              } else {
                needTranscribeQueue.unshift(g.row);
                store.updateWorkspaceRow(g.row.rowId, {
                  phase: 'done',
                  transcript: g.transcript,
                  translationPhase: 'pending',
                  error: '',
                  locked: false,
                });
              }
            }
            for (const rem of nb.pendingTranslations.splice(0, nb.pendingTranslations.length)) {
              needTranslateOnlyRows.push(rem.row);
            }
            store.appendLog(
              jobId,
              'error',
              `笔记本 ${nb.notebookId.slice(0, 8)} 触发门禁 (${msg})，已重分流待翻译条目`,
            );
            wakeAllWaiters();
            break;
          }
          for (const g of batch) {
            if (autoDeleteSource && nb.sourceCount >= nb.maxSources && g.sourceId) {
              await deleteSourceAndFreeSlot(nb, g.sourceId, g.itemLabel);
            }
            markRowFailed(g.row, msg, {
              transcript: g.transcript,
              sourceId: g.sourceId,
              notebookId: nb.notebookId,
              engineUsed: g.engineUsed,
            });
          }
        } finally {
          nb.translating = Math.max(0, nb.translating - batch.length);
          refreshBackpressureState();
          wakeAllWaiters();
          emitStatus();
        }
      }
    } finally {
      nb.chatBusy = false;
      wakeAllWaiters();
    }
  };

  const readyGoogleProfiles =
    enableTranslation && translateProvider === 'google'
      ? ((await host.services?.getReadyProfileIds('google-translate').catch(() => [])) ?? [])
      : [];

  const runGoogleTranslateWorker = async (workerIndex: number): Promise<void> => {
    while (!signal.aborted) {
      await params.waitIfPaused();
      if (signal.aborted) break;

      const item = googleTranslateQueue.shift();
      if (!item) {
        if (googleUpstreamDone) break;
        await waitForSignalOrChange(400);
        continue;
      }

      googleTranslating += 1;
      store.updateWorkspaceRow(item.row.rowId, { translationPhase: 'working' });
      emitStatus();

      const itemCtrl = new AbortController();
      const timeoutTimer = setTimeout(() => {
        itemCtrl.abort(new Error('GOOGLE_TRANSLATE_TIMEOUT: Google 翻译单条超时'));
      }, GOOGLE_TRANSLATE_TIMEOUT_MS);
      const itemSignal = AbortSignal.any([signal, itemCtrl.signal]);

      try {
        const assignedProfileId =
          readyGoogleProfiles.length > 0
            ? readyGoogleProfiles[workerIndex % readyGoogleProfiles.length]
            : undefined;
        const translatedText = await translateTranscriptViaGoogleCapability({
          invokeCapability: (capId, input, sig) => host.capabilities.invoke(capId, input, sig),
          transcript: item.transcript,
          targetLang,
          ...(assignedProfileId ? { profileId: assignedProfileId } : {}),
          signal: itemSignal,
          maxChunkChars: GOOGLE_TRANSLATE_CHUNK_CHARS,
        });

        markRowCompleted({
          row: item.row,
          sourceId: item.sourceId,
          notebookId: item.row.notebookId,
          engineUsed: item.engineUsed,
          transcript: item.transcript,
          translation: translatedText,
          updateTranslation: true,
        });
      } catch (trErr) {
        if (!signal.aborted) {
          const msg = trErr instanceof Error ? trErr.message : String(trErr);
          markRowFailed(item.row, msg, {
            transcript: item.transcript,
            sourceId: item.sourceId,
            notebookId: item.row.notebookId,
            engineUsed: item.engineUsed,
          });
        }
      } finally {
        clearTimeout(timeoutTimer);
        googleTranslating = Math.max(0, googleTranslating - 1);
        wakeAllWaiters();
        emitStatus();
      }
    }
  };

  const startNotebookWorker = async (nb: NotebookWorkerState): Promise<void> => {
    try {
      await runWithNotebookSession(
        driver,
        {
          profileId: nb.profileId,
          notebookId: nb.notebookId,
          preferredTabId: nb.preferredTabId,
          signal,
          purpose: `notebooklm:ws-pool-${nb.notebookId}`,
        },
        async (ops) => {
          nb.ops = ops;
          const summary = await ops.getSourceSummary().catch(() => null);
          if (summary) {
            nb.sourceCount = summary.totalSources;
            nb.lastSummaryRefreshAtMs = Date.now();
          }
          emitStatus();
          wakeAllWaiters();

          let lastPollAtMs = 0;
          let consecutivePollFailures = 0;
          const activeUploadTasks = new Set<Promise<void>>();

          const runSingleUpload = async (item: ReadyUploadItem): Promise<void> => {
            const itemLabel = item.row.displayId || item.row.rowId;
            const itemCtrl = new AbortController();
            const uploadTimer = setTimeout(() => {
              itemCtrl.abort(
                new Error(
                  `UPLOAD_TIMEOUT: [${itemLabel}] 单条媒体上传超过 ${Math.round(SINGLE_UPLOAD_TIMEOUT_MS / 1000)}s`,
                ),
              );
            }, SINGLE_UPLOAD_TIMEOUT_MS);
            const itemSignal = AbortSignal.any([signal, itemCtrl.signal]);

            let uploadSession: NotebookUploadSession | null = null;
            let uploadCommitted = false;
            try {
              store.updateWorkspaceRow(item.row.rowId, {
                profileId: nb.profileId,
                notebookId: nb.notebookId,
                phase: 'working',
                error: '',
                locked: true,
              });

              uploadSession = await raceWithAbortSignal(
                ops.prepareUploadSession({
                  fileName: item.fileName,
                  fileSizeBytes: item.sizeBytes,
                  mimeType: item.mimeType,
                }),
                itemSignal,
                'UPLOAD_TIMEOUT: 初始化上传会话超时',
              );

              if (item.colabTaskId && item.colabProfileId) {
                item.markConsumed?.();
                await raceWithAbortSignal(
                  colab.uploadPreparedViaNode(item.colabProfileId, {
                    taskId: item.colabTaskId,
                    uploadUrl: uploadSession.uploadUrl,
                  }),
                  itemSignal,
                  'UPLOAD_TIMEOUT: Colab 上传超时',
                );
              } else if (item.localDownload) {
                await localMedia.uploadTempFileToNotebook({
                  filePath: item.localDownload.filePath,
                  mimeType: item.mimeType,
                  uploadUrl: uploadSession.uploadUrl,
                  signal: itemSignal,
                });
              } else {
                throw new Error('PIPELINE_ITEM_MISSING_PAYLOAD: 无可用本地或远程已下载文件');
              }
              uploadCommitted = true;
              await item.cleanup().catch(() => {});

              store.updateWorkspaceRow(item.row.rowId, {
                sourceId: uploadSession.sourceId,
                engineUsed: item.engineUsed,
                profileId: nb.profileId,
                notebookId: nb.notebookId,
              });
              store.appendLog(
                jobId,
                'info',
                `[${itemLabel}] ${item.backendLabel} 上传至笔记本 ${nb.notebookId.slice(0, 8)} (${Math.round(item.sizeBytes / 1024)} KB) -> ${uploadSession.sourceId}`,
              );
              nb.transcribingMap.set(uploadSession.sourceId, {
                row: item.row,
                itemLabel,
                fileName: item.fileName,
                sourceId: uploadSession.sourceId,
                engineUsed: item.engineUsed,
                startedAtMs: Date.now(),
              });
            } catch (upErr) {
              const msg = upErr instanceof Error ? upErr.message : String(upErr);
              if (uploadSession?.sourceId) {
                await ops.deleteSource(uploadSession.sourceId).catch(() => {});
              }
              if (isGateErrorMessage(msg)) {
                nb.gateError = msg;
                nb.sourceCount = Math.max(0, nb.sourceCount - 1);
                if (!uploadCommitted) {
                  uploadBuffer.unshift(item);
                } else {
                  needTranscribeQueue.unshift(item.row);
                }
                store.appendLog(
                  jobId,
                  'error',
                  `笔记本 ${nb.notebookId.slice(0, 8)} 触发门禁 (${msg})，已返还队列`,
                );
                return;
              }
              if (isQuotaErrorMessage(msg)) {
                nb.sourceCount = nb.maxSources;
                if (!uploadCommitted) {
                  uploadBuffer.unshift(item);
                  store.appendLog(
                    jobId,
                    'warn',
                    `笔记本 ${nb.notebookId.slice(0, 8)} 已满 (${msg})，自动分流[${itemLabel}]至其他可用笔记本`,
                  );
                  return;
                }
              } else {
                nb.sourceCount = Math.max(0, nb.sourceCount - 1);
              }
              if (!uploadCommitted) {
                await item.cleanup().catch(() => {});
              }
              if (!signal.aborted) {
                markRowFailed(item.row, msg, {
                  notebookId: nb.notebookId,
                  profileId: nb.profileId,
                  engineUsed: item.engineUsed,
                });
              }
            } finally {
              clearTimeout(uploadTimer);
              nb.uploading = Math.max(0, nb.uploading - 1);
              refreshBackpressureState();
              wakeAllWaiters();
              emitStatus();
            }
          };

          try {
            while (!signal.aborted && !nb.closed && !nb.gateError) {
              await params.waitIfPaused();
              if (signal.aborted) break;

              // Route any already-transcribed items in NotebookLM chat mode
              if (
                enableTranslation &&
                translateProvider === 'notebooklm' &&
                needTranslateOnlyRows.length > 0
              ) {
                const liveNotebookIds = new Set(openLiveNotebooks().map((o) => o.notebookId));
                const preferredIdx = needTranslateOnlyRows.findIndex(
                  (r) =>
                    !r.notebookId ||
                    r.notebookId === nb.notebookId ||
                    !liveNotebookIds.has(r.notebookId),
                );
                if (preferredIdx >= 0) {
                  const picked = needTranslateOnlyRows.splice(preferredIdx, 1)[0];
                  if (picked) {
                    nb.pendingTranslations.push({
                      row: picked,
                      itemLabel: picked.displayId || picked.rowId,
                      sourceId: picked.sourceId,
                      sourceName: picked.displayId || picked.rowId,
                      transcript: picked.transcript,
                      engineUsed: picked.engineUsed || 'local',
                    });
                  }
                }
              }

              // Pipeline concurrent uploads up to per-notebook concurrency and capacity
              while (
                uploadBuffer.length > 0 &&
                nb.uploading < MAX_CONCURRENT_UPLOADS_PER_NOTEBOOK &&
                nb.sourceCount < nb.maxSources &&
                pickBestNotebookForUpload() === nb &&
                !signal.aborted &&
                !nb.gateError
              ) {
                const item = uploadBuffer.shift();
                if (!item) break;
                nb.sourceCount += 1;
                nb.uploading += 1;
                emitStatus();
                const uploadPromise = runSingleUpload(item).finally(() => {
                  activeUploadTasks.delete(uploadPromise);
                });
                activeUploadTasks.add(uploadPromise);
                if (uploadBuffer.length > 0) {
                  wakeAllWaiters();
                }
              }

              // Periodic summary sync only when near capacity and idle
              const liveSettingsForCap = store.getSettings();
              if (
                nb.uploading === 0 &&
                nb.transcribingMap.size === 0 &&
                !nb.refreshingSummary &&
                nb.sourceCount >= Math.max(0, liveSettingsForCap.maxSourcesPerNotebook - 1) &&
                Date.now() - nb.lastSummaryRefreshAtMs >= SUMMARY_REFRESH_INTERVAL_MS
              ) {
                nb.refreshingSummary = true;
                try {
                  const refreshed = await ops.getSourceSummary().catch(() => null);
                  if (refreshed) {
                    nb.sourceCount = refreshed.totalSources;
                    nb.lastSummaryRefreshAtMs = Date.now();
                    refreshBackpressureState();
                  }
                } finally {
                  nb.refreshingSummary = false;
                }
              }

              // Batch poll all in-flight sources in this notebook
              if (nb.transcribingMap.size > 0 && Date.now() - lastPollAtMs >= 1600) {
                lastPollAtMs = Date.now();
                try {
                  const liveSettings = store.getSettings();
                  const polled = await ops.pollSources();
                  consecutivePollFailures = 0;
                  const polledMap = new Map(polled.map((s) => [s.sourceId, s]));
                  const knownActive = Math.max(
                    polled.length,
                    nb.transcribingMap.size + nb.pendingTranslations.length,
                  );
                  nb.sourceCount =
                    nb.uploading > 0 ? Math.max(nb.sourceCount, knownActive) : knownActive;
                  nb.lastSummaryRefreshAtMs = Date.now();

                  const failInFlightSource = async (
                    sid: string,
                    inFlight: InFlightSourceItem,
                    errMsg: string,
                  ): Promise<void> => {
                    nb.transcribingMap.delete(sid);
                    await deleteSourceAndFreeSlot(nb, sid, inFlight.itemLabel);
                    markRowFailed(inFlight.row, errMsg, {
                      sourceId: sid,
                      notebookId: nb.notebookId,
                      profileId: nb.profileId,
                      engineUsed: inFlight.engineUsed,
                    });
                  };

                  for (const [sid, inFlight] of [...nb.transcribingMap.entries()]) {
                    const state = polledMap.get(sid);
                    if (state?.failed) {
                      await failInFlightSource(
                        sid,
                        inFlight,
                        'NOTEBOOK_SOURCE_FAILED: NotebookLM 媒体解析或转录失败',
                      );
                      continue;
                    }
                    if (state?.ready) {
                      try {
                        const transcript = await ops.getTranscript(sid);
                        nb.transcribingMap.delete(sid);
                        store.updateWorkspaceRow(inFlight.row.rowId, {
                          transcript,
                          phase: 'done',
                          error: '',
                        });
                        if (!enableTranslation) {
                          await deleteSourceAndFreeSlot(nb, sid, inFlight.itemLabel);
                          markRowCompleted({
                            row: inFlight.row,
                            sourceId: sid,
                            notebookId: nb.notebookId,
                            engineUsed: inFlight.engineUsed,
                            transcript,
                            translation: '',
                          });
                        } else if (translateProvider === 'google') {
                          await deleteSourceAndFreeSlot(nb, sid, inFlight.itemLabel);
                          googleTranslateQueue.push({
                            row: {
                              ...inFlight.row,
                              transcript,
                              phase: 'done',
                              notebookId: nb.notebookId,
                              profileId: nb.profileId,
                              engineUsed: inFlight.engineUsed,
                              sourceId: sid,
                            },
                            itemLabel: inFlight.itemLabel,
                            sourceId: sid,
                            sourceName: inFlight.fileName,
                            transcript,
                            engineUsed: inFlight.engineUsed,
                          });
                        } else {
                          nb.pendingTranslations.push({
                            row: { ...inFlight.row, transcript, phase: 'done' },
                            itemLabel: inFlight.itemLabel,
                            sourceId: sid,
                            sourceName: inFlight.fileName,
                            transcript,
                            engineUsed: inFlight.engineUsed,
                          });
                        }
                        emitStatus();
                        wakeAllWaiters();
                      } catch (txErr) {
                        const txMsg = txErr instanceof Error ? txErr.message : String(txErr);
                        if (isGateErrorMessage(txMsg)) {
                          throw txErr;
                        }
                        await failInFlightSource(sid, inFlight, txMsg);
                      }
                      continue;
                    }

                    if (Date.now() - inFlight.startedAtMs > liveSettings.sourcePollTimeoutMs) {
                      await failInFlightSource(
                        sid,
                        inFlight,
                        `TRANSCRIBE_TIMEOUT: 超过 ${Math.round(liveSettings.sourcePollTimeoutMs / 1000)}s 未完成音频转录`,
                      );
                    }
                  }
                } catch (pollErr) {
                  const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
                  if (isGateErrorMessage(msg)) {
                    nb.gateError = msg;
                    for (const [sid, inFlight] of nb.transcribingMap.entries()) {
                      needTranscribeQueue.unshift(inFlight.row);
                      store.updateWorkspaceRow(inFlight.row.rowId, {
                        phase: 'pending',
                        sourceId: sid,
                        error: '',
                        locked: false,
                      });
                    }
                    nb.transcribingMap.clear();
                    wakeAllWaiters();
                    break;
                  }
                  consecutivePollFailures += 1;
                  store.appendLog(
                    jobId,
                    'warn',
                    `笔记本 ${nb.notebookId.slice(0, 8)} 轮询状态失败 (${consecutivePollFailures}/5): ${msg}`,
                  );
                  if (consecutivePollFailures >= 5) {
                    for (const [sid, inFlight] of nb.transcribingMap.entries()) {
                      markRowFailed(inFlight.row, `NOTEBOOK_POLL_ERROR: ${msg}`, {
                        sourceId: sid,
                        notebookId: nb.notebookId,
                        profileId: nb.profileId,
                        engineUsed: inFlight.engineUsed,
                      });
                    }
                    nb.transcribingMap.clear();
                    wakeAllWaiters();
                  }
                }
              }

              if (
                enableTranslation &&
                translateProvider === 'notebooklm' &&
                nb.pendingTranslations.length > 0 &&
                !nb.chatBusy
              ) {
                void flushTranslationsForNotebook(nb);
              }

              if (pipelineDrainDone && activeUploadTasks.size === 0) {
                break;
              }

              await waitForSignalOrChange(600);
            }
          } finally {
            if (activeUploadTasks.size > 0) {
              await Promise.allSettled([...activeUploadTasks]);
            }
          }
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!nb.gateError) {
        nb.gateError = msg;
        store.appendLog(
          jobId,
          'error',
          `笔记本会话异常结束 (${nb.notebookId.slice(0, 8)}): ${msg}`,
        );
      }
      for (const inFlight of nb.transcribingMap.values()) {
        needTranscribeQueue.unshift(inFlight.row);
      }
      nb.transcribingMap.clear();
      for (const rem of nb.pendingTranslations.splice(0, nb.pendingTranslations.length)) {
        needTranslateOnlyRows.push(rem.row);
      }
    } finally {
      nb.closed = true;
      nb.ops = null;
      refreshBackpressureState();
      wakeAllWaiters();
      emitStatus();
    }
  };

  const needNotebookSessions =
    needTranscribeQueue.length > 0 ||
    (enableTranslation && translateProvider === 'notebooklm' && needTranslateOnlyRows.length > 0);

  // Start profile soldiers (each holding 1 browser carrier permit for its notebook sessions)
  const profileSoldiersPromise = needNotebookSessions
    ? Promise.allSettled(
        params.reservedProfiles.map((profileId) =>
          host.workboard.runSoldier(profileId, async (soldierCtx) => {
            params.onActiveProfileChange(profileId, true);
            let releasePermit: (() => void) | null = null;
            const soldierSignal = AbortSignal.any([soldierCtx.signal, signal]);
            try {
              releasePermit = await host.workboard.acquireCarrierSlotAndLaunch({
                carrierId: profileId,
                signal: soldierSignal,
                allowAutoLaunch: false,
                launchTimeoutMs: 25_000,
              });
              if (soldierSignal.aborted) return;
              const profileNotebooks = notebookStates.filter((n) => n.profileId === profileId);
              await Promise.allSettled(profileNotebooks.map((nb) => startNotebookWorker(nb)));
            } finally {
              params.onActiveProfileChange(profileId, false);
              releasePermit?.();
            }
          }),
        ),
      )
    : Promise.resolve([]);

  const googleWorkerCount =
    enableTranslation && translateProvider === 'google'
      ? Math.max(
          2,
          Math.min(4, readyGoogleProfiles.length > 0 ? readyGoogleProfiles.length * 2 : 2),
        )
      : 0;
  const googleTranslateWorkersPromise =
    googleWorkerCount > 0
      ? Promise.allSettled(
          Array.from({ length: googleWorkerCount }, (_, idx) => runGoogleTranslateWorker(idx)),
        )
      : Promise.resolve([]);

  // Stage 1: Full-speed continuous download workers with bounded buffer & quota backpressure
  const runDownloadWorker = async (): Promise<void> => {
    while (!signal.aborted) {
      await params.waitIfPaused();
      if (signal.aborted) break;

      const liveCount = openLiveNotebooks().length;
      if (notebookStates.every((n) => n.closed)) {
        break;
      }

      if (liveCount > 0 && !hasAvailableNotebookCapacity()) {
        if (anyFreeableWorkInFlight()) {
          refreshBackpressureState();
          emitStatus();
          await waitForSignalOrChange(600);
          continue;
        }
        // Deadlock prevention: all open notebooks are full and nothing can free capacity
        break;
      }

      if (uploadBuffer.length >= maxBufferCapacity) {
        await waitForSignalOrChange(400);
        continue;
      }

      const row = needTranscribeQueue.shift();
      if (!row) break;

      const liveSettings = store.getSettings();
      const ext = liveSettings.transcodeMode === 'audio-only' ? '.mp3' : '.mp4';
      const itemLabel = row.displayId || row.rowId;
      const candidates = buildDownloadCandidates(row.url);

      if (candidates.length === 0) {
        markRowFailed(
          row,
          'NO_DOWNLOAD_BACKEND: 没有可用的媒体下载后端，请启动 Colab 或启用本地 yt-dlp',
        );
        continue;
      }

      activeDownloads += 1;
      store.updateWorkspaceRow(row.rowId, { phase: 'working', error: '', locked: true });
      emitStatus();

      let downloaded: ReadyUploadItem | null = null;
      let lastErr: unknown;
      try {
        for (let i = 0; i < candidates.length; i += 1) {
          const slot = candidates[i];
          if (!slot || signal.aborted) break;
          try {
            if (slot.kind === 'colab' && slot.profileId) {
              const pid = slot.profileId;
              colabActiveByProfile.set(pid, (colabActiveByProfile.get(pid) ?? 0) + 1);
              try {
                const prep = (await colab.prepareDownloadViaNode(pid, {
                  mediaUrl: row.url,
                  transcodeMode: liveSettings.transcodeMode,
                  maxDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
                })) as PreparedColabWithMeta;
                applyAutoDisplayId(row, {
                  fileName: prep.fileName,
                  videoId: prep.videoId ?? prep.video_id,
                });
                const fileName = sanitizeFileName(
                  `${row.displayId || row.rowId}_${row.rowId.slice(-6)}`,
                  ext,
                );
                let colabConsumed = false;
                downloaded = {
                  row,
                  fileName,
                  engineUsed: 'colab',
                  backendLabel: `Colab(${pid})`,
                  mimeType: prep.mimeType,
                  sizeBytes: prep.size,
                  colabProfileId: pid,
                  colabTaskId: prep.taskId,
                  markConsumed: () => {
                    colabConsumed = true;
                  },
                  cleanup: async () => {
                    if (colabConsumed) return;
                    colabConsumed = true;
                    await colab.discardPreparedViaNode(pid, prep.taskId).catch(() => {});
                  },
                };
                break;
              } finally {
                colabActiveByProfile.set(
                  pid,
                  Math.max(0, (colabActiveByProfile.get(pid) ?? 1) - 1),
                );
              }
            } else {
              localActiveDownloads += 1;
              try {
                const localRes = (await localMedia.downloadMediaToTemp({
                  mediaUrl: row.url,
                  transcodeMode: liveSettings.transcodeMode,
                  maxDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
                  signal,
                })) as DownloadedMediaFileWithMeta;
                applyAutoDisplayId(row, {
                  fileName: localRes.fileName || localRes.filePath,
                  videoId: localRes.videoId,
                });
                const fileName = sanitizeFileName(
                  `${row.displayId || row.rowId}_${row.rowId.slice(-6)}`,
                  ext,
                );
                downloaded = {
                  row,
                  fileName,
                  engineUsed: 'local',
                  backendLabel: '本地 yt-dlp',
                  mimeType: localRes.mimeType,
                  sizeBytes: localRes.fileSizeBytes,
                  localDownload: localRes,
                  cleanup: async () => {
                    localRes.cleanup();
                  },
                };
                break;
              } finally {
                localActiveDownloads = Math.max(0, localActiveDownloads - 1);
              }
            }
          } catch (err) {
            lastErr = err;
            if (signal.aborted) break;
            const nextSlot = candidates[i + 1];
            if (nextSlot) {
              const nextLabel =
                nextSlot.kind === 'colab' ? `Colab(${nextSlot.profileId})` : '本地 yt-dlp';
              store.appendLog(
                jobId,
                'warn',
                `[${itemLabel}] 下载失败 (${err instanceof Error ? err.message : String(err)})，自动切换至 ${nextLabel}`,
              );
            }
          }
        }
      } finally {
        activeDownloads = Math.max(0, activeDownloads - 1);
      }

      if (downloaded) {
        uploadBuffer.push(downloaded);
        refreshBackpressureState();
        wakeAllWaiters();
        emitStatus();
      } else if (!signal.aborted) {
        markRowFailed(
          row,
          lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'DOWNLOAD_FAILED'),
        );
      }
      await delayAbortable(10, signal);
    }
  };

  const downloadWorkerCount = Math.max(
    1,
    Math.min(
      needTranscribeQueue.length,
      healthyColabIds.length * COLAB_DOWNLOAD_CONCURRENCY_PER_NODE +
        (allowLocalPreflight ? initSettings.maxLocalConcurrentDownloads : 0),
    ),
  );

  const hasActiveNotebookWork = (live: readonly NotebookWorkerState[]): boolean =>
    live.some(
      (n) =>
        n.uploading > 0 ||
        n.transcribingMap.size > 0 ||
        n.pendingTranslations.length > 0 ||
        n.translating > 0 ||
        n.chatBusy,
    );

  const unlockAbortedRow = (row: WorkspaceRowRecord): void => {
    store.updateWorkspaceRow(row.rowId, {
      phase: row.transcript.trim() ? 'done' : 'pending',
      translationPhase: row.translation.trim() ? 'done' : 'pending',
      locked: false,
    });
  };

  try {
    if (needTranscribeQueue.length > 0) {
      const initialDownloaders = Array.from({ length: downloadWorkerCount }, () =>
        runDownloadWorker(),
      );
      const dynamicJoiner =
        fixedColabs.length === 0 && initSettings.downloadEngine !== 'local'
          ? runDynamicColabWorkerJoiner({
              host,
              signal,
              initialColabIds: healthyColabIds,
              hasRemainingWork: () => needTranscribeQueue.length > 0 && !signal.aborted,
              slotsPerCarrier: COLAB_DOWNLOAD_CONCURRENCY_PER_NODE,
              runDownloadWorker,
            })
          : Promise.resolve();
      await Promise.allSettled([...initialDownloaders, dynamicJoiner]);
    }
    downloadWorkersFinished = true;
    wakeAllWaiters();

    // Monitor until all uploadBuffer, notebook work & Google Translate work conclude
    while (!signal.aborted) {
      const live = openLiveNotebooks();
      const allNotebooksClosed = notebookStates.every((n) => n.closed);
      const googleWorkRemains = googleTranslateQueue.length > 0 || googleTranslating > 0;
      if (needNotebookSessions && allNotebooksClosed) {
        if (!googleWorkRemains) break;
        googleUpstreamDone = true;
        wakeAllWaiters();
        await waitForSignalOrChange(400);
        continue;
      }

      if (
        live.length > 0 &&
        (uploadBuffer.length > 0 || needTranscribeQueue.length > 0) &&
        !hasAvailableNotebookCapacity() &&
        !anyFreeableWorkInFlight()
      ) {
        const fullMsg = 'NOTEBOOK_QUOTA_FULL: 所有已选笔记本均已满且无法自动释放空间';
        while (uploadBuffer.length > 0) {
          const leftover = uploadBuffer.shift();
          if (leftover) {
            await leftover.cleanup().catch(() => {});
            markRowFailed(leftover.row, fullMsg);
          }
        }
        for (const rem of needTranscribeQueue.splice(0, needTranscribeQueue.length)) {
          markRowFailed(rem, fullMsg);
        }
        if (!hasActiveNotebookWork(live) && !googleWorkRemains) {
          break;
        }
      }

      const notebookWorkRemains =
        uploadBuffer.length > 0 ||
        needTranscribeQueue.length > 0 ||
        (translateProvider === 'notebooklm' && needTranslateOnlyRows.length > 0) ||
        hasActiveNotebookWork(live);
      if (!notebookWorkRemains && !googleWorkRemains) break;
      await waitForSignalOrChange(500);
    }

    pipelineDrainDone = true;
    wakeAllWaiters();
    await profileSoldiersPromise;
    googleUpstreamDone = true;
    wakeAllWaiters();
    await googleTranslateWorkersPromise;
  } finally {
    const bufferedLeftovers = uploadBuffer.splice(0, uploadBuffer.length);
    for (const item of bufferedLeftovers) {
      await item.cleanup().catch(() => {});
      if (signal.aborted) {
        unlockAbortedRow(item.row);
      } else {
        markRowFailed(item.row, '所有选中笔记本会话已关闭，上传未能完成');
      }
    }
    await cleanupAllBufferedDownloads();
    waitingForQuota = false;
    backpressureReason = '';
    params.onStatusChange(null);
  }

  const unconsumed = [...needTranscribeQueue, ...needTranslateOnlyRows];
  if (signal.aborted) {
    for (const row of unconsumed) unlockAbortedRow(row);
  } else {
    for (const row of unconsumed) {
      markRowFailed(row, '所有选中笔记本均受限或已满，未能完成处理');
    }
  }

  return {
    completedCount,
    failedCount,
    results: allResults,
    unconsumedCount: signal.aborted ? unconsumed.length : 0,
  };
}
