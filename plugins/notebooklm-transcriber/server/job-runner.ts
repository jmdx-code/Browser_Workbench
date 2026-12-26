import { randomUUID } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { type ColabController, isFbRateLimitError } from './colab-controller.js';
import {
  buildDirectStreamTaskItems,
  runDynamicNotebookCarrierPool,
  sanitizeDirectMediaHintUrl,
} from './direct-stream-helpers.js';
import type { LocalMediaEngine } from './local-media-engine.js';
import type { NotebookDriver, NotebookUploadSession } from './notebook-driver.js';
import {
  type NotebookSessionOps,
  createStandaloneNotebookOps,
  delayAbortable,
  isGateErrorMessage,
  runTaskBatchWithOps,
  runWithNotebookSession,
} from './session-batch-ops.js';
import { loadTasksFromGoogleSheet, registerWorkspaceRowsToSheet } from './sheets-sink.js';
import type { NotebookLmStore } from './store.js';
import {
  type DownloadEngineMode,
  type NotebookLmJobRecord,
  type StartTranscribeJobInput,
  type TranscriptTaskItemInput,
  type TranscriptTaskResult,
  type WorkspacePipelineStatus,
  type WorkspaceRowRecord,
  type WorkspaceRunRequest,
  isAudioTooLongErrorMessage,
  isNotebookLmUrl,
  normalizeMediaUrl,
  normalizeNotebookIds,
  parseNotebookId,
} from './types.js';
import { runThreeStageWorkspacePipeline } from './workspace-pipeline.js';

interface ActiveJobRuntime {
  jobId: string;
  controller: AbortController;
  activeProfiles: Set<string>;
  paused: boolean;
  pauseWaiters: Array<() => void>;
}

type BackendSlotCandidate =
  { kind: 'colab'; profileId: string; load: number } | { kind: 'local'; load: number };

const GENERIC_UPLOAD_BASENAME_RE = /^media(?:\.[a-z0-9]+)?$/i;

export function resolveUploadFileName(preparedName: string, requestedName: string): string {
  const prep = preparedName.trim();
  const req = requestedName.trim();
  if (!prep) return req;
  if (GENERIC_UPLOAD_BASENAME_RE.test(prep) && req) {
    const extMatch = /(\.[a-z0-9]{1,8})$/i.exec(prep);
    const reqExtMatch = /(\.[a-z0-9]{1,8})$/i.exec(req);
    if (extMatch?.[1]) {
      const reqExt = reqExtMatch?.[1];
      const base = reqExt ? req.slice(0, -reqExt.length) : req;
      return `${base || 'post'}${extMatch[1]}`;
    }
    return req;
  }
  return prep;
}

interface DirectStreamPublishedItem {
  readonly seq: number;
  readonly itemIndex: number;
  readonly result: TranscriptTaskResult;
}

interface DirectStreamState {
  readonly items: DirectStreamPublishedItem[];
  done: boolean;
  error?: string;
  updatedAtMs: number;
}

export class NotebookLmJobRunner {
  private readonly activeJobs = new Map<string, ActiveJobRuntime>();
  private readonly directAbortControllers = new Set<AbortController>();
  private readonly reservationCounts = new Map<string, number>();
  private readonly directStreams = new Map<string, DirectStreamState>();
  private workspaceRuntime: ActiveJobRuntime | null = null;
  private workspacePipelineStatus: WorkspacePipelineStatus | null = null;
  private localActiveDownloads = 0;
  private backendRrCounter = 0;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: NotebookLmStore,
    private readonly driver: NotebookDriver,
    private readonly colab: ColabController,
    private readonly localMedia: LocalMediaEngine,
  ) {}

  hasActiveExecution(): boolean {
    return (
      this.activeJobs.size > 0 ||
      this.directAbortControllers.size > 0 ||
      this.workspaceRuntime !== null
    );
  }

  isProfileRunning(profileId: string): boolean {
    if (this.workspaceRuntime?.activeProfiles.has(profileId)) {
      return true;
    }
    for (const active of this.activeJobs.values()) {
      if (active.activeProfiles.has(profileId)) {
        return true;
      }
    }
    return false;
  }

  getWorkspaceRunState(): {
    active: boolean;
    paused: boolean;
    jobId: string | null;
    pipeline: WorkspacePipelineStatus | null;
  } {
    if (!this.workspaceRuntime) {
      return { active: false, paused: false, jobId: null, pipeline: null };
    }
    return {
      active: true,
      paused: this.workspaceRuntime.paused,
      jobId: this.workspaceRuntime.jobId,
      pipeline: this.workspacePipelineStatus,
    };
  }

  pauseWorkspaceRun(): {
    active: boolean;
    paused: boolean;
    jobId: string | null;
    pipeline: WorkspacePipelineStatus | null;
  } {
    const rt = this.workspaceRuntime;
    if (!rt) {
      return { active: false, paused: false, jobId: null, pipeline: null };
    }
    rt.paused = true;
    this.store.updateJob(rt.jobId, { status: 'paused' });
    this.store.appendLog(rt.jobId, 'info', '工作台任务已暂停（当前处理中的条完成后挂起）');
    this.host.events.emit('notebooklm-transcriber-updated');
    return this.getWorkspaceRunState();
  }

  resumeWorkspaceRun(): {
    active: boolean;
    paused: boolean;
    jobId: string | null;
    pipeline: WorkspacePipelineStatus | null;
  } {
    const rt = this.workspaceRuntime;
    if (!rt) {
      return { active: false, paused: false, jobId: null, pipeline: null };
    }
    rt.paused = false;
    const waiters = rt.pauseWaiters.splice(0, rt.pauseWaiters.length);
    for (const wake of waiters) {
      wake();
    }
    this.store.updateJob(rt.jobId, { status: 'running' });
    this.store.appendLog(rt.jobId, 'info', '工作台任务已恢复执行');
    this.host.events.emit('notebooklm-transcriber-updated');
    return this.getWorkspaceRunState();
  }

  async stopWorkspaceRun(reason = '工作台任务已停止'): Promise<void> {
    const rt = this.workspaceRuntime;
    if (!rt) {
      return;
    }
    rt.paused = false;
    const waiters = rt.pauseWaiters.splice(0, rt.pauseWaiters.length);
    for (const wake of waiters) {
      wake();
    }
    rt.controller.abort(reason);
    this.store.updateJob(rt.jobId, {
      status: 'stopped',
      error: reason,
      finishedAt: new Date().toISOString(),
    });
    this.store.appendLog(rt.jobId, 'warn', reason);
    this.host.events.emit('notebooklm-transcriber-updated');
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    const targetSet = new Set(profileIds);
    if (this.workspaceRuntime) {
      for (const pid of this.workspaceRuntime.activeProfiles) {
        if (targetSet.has(pid)) {
          await this.stopWorkspaceRun('相关浏览器配置被停止');
          break;
        }
      }
    }
    for (const active of this.activeJobs.values()) {
      for (const pid of active.activeProfiles) {
        if (targetSet.has(pid)) {
          await this.stopJob(active.jobId, '相关浏览器配置被停止');
          break;
        }
      }
    }
  }

  async stopAll(reason = '插件卸载停止所有转录任务'): Promise<void> {
    await this.stopWorkspaceRun(reason);
    const ids = [...this.activeJobs.keys()];
    for (const id of ids) {
      await this.stopJob(id, reason);
    }
    for (const ctrl of this.directAbortControllers) {
      ctrl.abort(reason);
    }
  }

  pauseJob(jobId: string): NotebookLmJobRecord | null {
    const active = this.activeJobs.get(jobId);
    if (active) {
      active.paused = true;
    }
    const existing = this.store.getJob(jobId);
    if (!existing) {
      return null;
    }
    if (existing.status === 'running' || existing.status === 'queued') {
      this.store.updateJob(jobId, { status: 'paused' });
      this.store.appendLog(jobId, 'info', '任务已暂停（将在当前媒体阶段结束后挂起）');
      this.host.events.emit('notebooklm-transcriber-updated');
    }
    return this.store.getJob(jobId);
  }

  resumeJob(jobId: string): NotebookLmJobRecord | null {
    const active = this.activeJobs.get(jobId);
    if (active) {
      active.paused = false;
      const waiters = active.pauseWaiters.splice(0, active.pauseWaiters.length);
      for (const wake of waiters) {
        wake();
      }
      this.store.updateJob(jobId, { status: 'running' });
      this.store.appendLog(jobId, 'info', '任务已恢复执行');
      this.host.events.emit('notebooklm-transcriber-updated');
    }
    return this.store.getJob(jobId);
  }

  async stopJob(jobId: string, reason = '任务已手动终止'): Promise<NotebookLmJobRecord | null> {
    const active = this.activeJobs.get(jobId);
    if (active) {
      active.paused = false;
      const waiters = active.pauseWaiters.splice(0, active.pauseWaiters.length);
      for (const wake of waiters) {
        wake();
      }
      active.controller.abort(reason);
      this.activeJobs.delete(jobId);
    }
    const existing = this.store.getJob(jobId);
    if (!existing) {
      return null;
    }
    this.store.updateJob(jobId, {
      status: 'stopped',
      error: reason,
      finishedAt: new Date().toISOString(),
    });
    this.store.appendLog(jobId, 'warn', reason);
    this.host.events.emit('notebooklm-transcriber-updated');
    return this.store.getJob(jobId);
  }

  private async waitIfPaused(runtime: ActiveJobRuntime): Promise<void> {
    while (runtime.paused && !runtime.controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        runtime.pauseWaiters.push(resolve);
      });
    }
  }

  private async acquireProfileReservations(profileIds: readonly string[]): Promise<string[]> {
    const res = await this.host.workboard.tryReserve(profileIds);
    for (const pid of res.reservedIds) {
      this.reservationCounts.set(pid, (this.reservationCounts.get(pid) ?? 0) + 1);
    }
    return res.reservedIds;
  }

  private releaseProfileReservations(profileIds: readonly string[]): void {
    const toRelease: string[] = [];
    for (const pid of profileIds) {
      const next = (this.reservationCounts.get(pid) ?? 1) - 1;
      if (next <= 0) {
        this.reservationCounts.delete(pid);
        toRelease.push(pid);
      } else {
        this.reservationCounts.set(pid, next);
      }
    }
    if (toRelease.length > 0) {
      this.host.workboard.releaseReservation(toRelease);
    }
  }

  private async resolveCandidateProfiles(requested?: readonly string[]): Promise<string[]> {
    const profiles = await this.host.profiles.list();
    const capable = profiles.filter((p) => p.supportsTabWorkers || p.supportsAgentBrowser);
    if (requested && requested.length > 0) {
      const validIds = new Set(capable.map((p) => p.id));
      const filtered = requested.filter((id) => validIds.has(id));
      return this.host.workboard.sortTargetsOnlineFirst(filtered);
    }
    const readyOnline = capable.filter((p) => p.readyForTasks);
    if (readyOnline.length > 0) {
      return this.host.workboard.sortTargetsOnlineFirst(readyOnline.map((p) => p.id));
    }
    const online = capable.filter((p) => p.online);
    return this.host.workboard.sortTargetsOnlineFirst(online.map((p) => p.id));
  }

  async createAndStartJob(input: StartTranscribeJobInput): Promise<NotebookLmJobRecord> {
    const settings = this.store.getSettings();
    const notebookIds = normalizeNotebookIds(
      input.notebookUrls && input.notebookUrls.length > 0
        ? input.notebookUrls
        : settings.notebookUrls,
    );
    if (notebookIds.length === 0) {
      throw new Error('NO_NOTEBOOK_CONFIGURED: 请至少填写一个有效的 NotebookLM 笔记本链接或 ID');
    }

    let items: TranscriptTaskItemInput[] = [...input.items];
    if (input.loadFromSheet) {
      const loaded = await loadTasksFromGoogleSheet(this.host, settings);
      items = [...loaded.items, ...items];
    }
    if (items.length === 0) {
      throw new Error('NO_TRANSCRIBE_TASKS: 没有可执行的视频/贴文链接任务');
    }

    const jobId = `nlm_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const nowIso = new Date().toISOString();
    const downloadEngine = input.downloadEngine ?? settings.downloadEngine;
    const transcodeMode = input.transcodeMode ?? settings.transcodeMode;
    const enableTranslation = input.enableTranslation ?? settings.enableTranslation;
    const targetLang = input.targetLang ?? settings.targetLang;

    const job: NotebookLmJobRecord = {
      id: jobId,
      title: input.title?.trim() || `NotebookLM 转录 (${items.length} 条)`,
      status: 'queued',
      downloadEngine,
      transcodeMode,
      enableTranslation,
      targetLang,
      totalItems: items.length,
      completedItems: 0,
      failedItems: 0,
      writeToSheet: input.writeToSheet,
      createdAt: nowIso,
      updatedAt: nowIso,
      results: [],
    };
    this.store.insertJob(job);
    this.store.appendLog(
      jobId,
      'info',
      `任务已创建：共 ${items.length} 条，笔记本池 ${notebookIds.length} 个，引擎=${downloadEngine}`,
    );
    this.host.events.emit('notebooklm-transcriber-updated');

    void this.executeJob(jobId, input, items, notebookIds).catch((err) => {
      this.host.log('ERROR', 'NOTEBOOKLM_JOB_UNHANDLED', {
        reason: err instanceof Error ? err.message : String(err),
        data: { jobId },
      });
    });

    return job;
  }

  private pickBackendCandidates(opts: {
    downloadEngine: DownloadEngineMode;
    mediaUrl: string;
    enabledColabProfileIds?: readonly string[];
    enableLocalYtDlp?: boolean;
  }): BackendSlotCandidate[] {
    const explicitBackendPool =
      opts.enabledColabProfileIds !== undefined || opts.enableLocalYtDlp !== undefined;
    const colabPoolIds =
      opts.enabledColabProfileIds && opts.enabledColabProfileIds.length > 0
        ? [...new Set(opts.enabledColabProfileIds.map((s) => s.trim()).filter(Boolean))]
        : opts.downloadEngine === 'local'
          ? []
          : this.colab.getReadyProfileIds();

    const slots: BackendSlotCandidate[] = [];
    for (const pid of colabPoolIds) {
      const node = this.colab.getNode(pid);
      if (node && node.status === 'ready' && Boolean(node.bridgeUrl)) {
        const cooldownPenalty = (this.colab.getNodeCooldownRemainingMs?.(pid) ?? 0) > 0 ? 1000 : 0;
        slots.push({
          kind: 'colab',
          profileId: pid,
          load: (node.activeUploads ?? 0) + cooldownPenalty,
        });
      }
    }

    const allowLocal = explicitBackendPool
      ? opts.enableLocalYtDlp !== false
      : opts.downloadEngine !== 'colab';
    if (allowLocal) {
      const lowerUrl = normalizeMediaUrl(opts.mediaUrl).toLowerCase();
      const isDrive = lowerUrl.includes('drive.google.com') || lowerUrl.includes('docs.google.com');
      const toolchain = this.localMedia.inspectToolchain();
      if (isDrive || toolchain.ytDlpAvailable) {
        slots.push({
          kind: 'local',
          load: this.localActiveDownloads,
        });
      }
    }

    if (slots.length <= 1) {
      return slots;
    }
    slots.sort((a, b) => a.load - b.load);
    const minLoad = slots[0]?.load ?? 0;
    const minGroupSize = slots.filter((s) => s.load === minLoad).length;
    if (minGroupSize > 1) {
      const pickOffset = this.backendRrCounter % minGroupSize;
      this.backendRrCounter += 1;
      if (pickOffset > 0) {
        const picked = slots.splice(pickOffset, 1);
        slots.unshift(...picked);
      }
    }
    return slots;
  }

  private async uploadMediaWithPool(params: {
    itemLabel: string;
    profileId: string;
    notebookId: string;
    fileName: string;
    mediaUrl: string;
    mediaHintUrl?: string;
    downloadEngine: DownloadEngineMode;
    transcodeMode: 'audio-only' | 'compact-480p';
    enabledColabProfileIds?: readonly string[];
    enableLocalYtDlp?: boolean;
    maxAudioDurationSec?: number;
    maxAudioBytes?: number;
    sessionOps?: NotebookSessionOps;
    signal: AbortSignal;
    onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }): Promise<{ sourceId: string; engineUsed: 'colab' | 'local'; backendLabel: string }> {
    const ops =
      params.sessionOps ??
      createStandaloneNotebookOps(this.driver, params.profileId, params.notebookId, params.signal);
    const candidates = this.pickBackendCandidates({
      downloadEngine: params.downloadEngine,
      mediaUrl: params.mediaUrl,
      enabledColabProfileIds: params.enabledColabProfileIds,
      enableLocalYtDlp: params.enableLocalYtDlp,
    });
    if (candidates.length === 0) {
      throw new Error(
        'NO_DOWNLOAD_BACKEND: 没有可用的媒体下载后端，请启动至少一个 Colab 后端或勾选本地 yt-dlp',
      );
    }

    let lastError: unknown;
    const maxAttempts = Math.min(candidates.length, 3);
    let rateLimitRetried = false;
    for (let i = 0; i < maxAttempts; i += 1) {
      const slot = candidates[i];
      if (!slot) continue;
      params.signal.throwIfAborted();
      try {
        if (slot.kind === 'colab') {
          const sanitizedHint = sanitizeDirectMediaHintUrl(params.mediaHintUrl);
          const prepared = await this.colab.prepareDownloadViaNode(slot.profileId, {
            mediaUrl: params.mediaUrl,
            ...(sanitizedHint ? { mediaHintUrl: sanitizedHint } : {}),
            transcodeMode: params.transcodeMode,
            signal: params.signal,
            ...(params.maxAudioDurationSec ? { maxDurationSec: params.maxAudioDurationSec } : {}),
            ...(params.maxAudioBytes ? { maxBytes: params.maxAudioBytes } : {}),
          });
          let uploadSession: NotebookUploadSession | null = null;
          try {
            uploadSession = await ops.prepareUploadSession({
              fileName: resolveUploadFileName(prepared.fileName, params.fileName),
              fileSizeBytes: prepared.size,
              mimeType: prepared.mimeType,
            });
          } catch (prepErr) {
            await this.colab
              .discardPreparedViaNode(slot.profileId, prepared.taskId)
              .catch(() => {});
            throw prepErr;
          }

          try {
            await this.colab.uploadPreparedViaNode(slot.profileId, {
              taskId: prepared.taskId,
              uploadUrl: uploadSession.uploadUrl,
            });
          } catch (uploadErr) {
            await ops.deleteSource(uploadSession.sourceId).catch(() => {});
            throw uploadErr;
          }

          const label = `Colab(${slot.profileId})`;
          params.onLog?.(
            'info',
            `[${params.itemLabel}] ${label} 2阶段远程上传完成 (${Math.round(prepared.size / 1024)} KB) -> sourceId=${uploadSession.sourceId}`,
          );
          return {
            sourceId: uploadSession.sourceId,
            engineUsed: 'colab',
            backendLabel: label,
          };
        }

        this.localActiveDownloads += 1;
        try {
          const downloaded = await this.localMedia.downloadMediaToTemp({
            mediaUrl: params.mediaUrl,
            transcodeMode: params.transcodeMode,
            signal: params.signal,
            ...(params.maxAudioDurationSec ? { maxDurationSec: params.maxAudioDurationSec } : {}),
            ...(params.maxAudioBytes ? { maxBytes: params.maxAudioBytes } : {}),
          });
          try {
            const uploadSession = await ops.prepareUploadSession({
              fileName: params.fileName,
              fileSizeBytes: downloaded.fileSizeBytes,
              mimeType: downloaded.mimeType,
            });
            await this.localMedia.uploadTempFileToNotebook({
              filePath: downloaded.filePath,
              mimeType: downloaded.mimeType,
              uploadUrl: uploadSession.uploadUrl,
              signal: params.signal,
            });
            params.onLog?.(
              'info',
              `[${params.itemLabel}] 本地引擎下载并上传完成 (${Math.round(downloaded.fileSizeBytes / 1024)} KB) -> sourceId=${uploadSession.sourceId}`,
            );
            return {
              sourceId: uploadSession.sourceId,
              engineUsed: 'local',
              backendLabel: '本地 yt-dlp',
            };
          } finally {
            downloaded.cleanup();
          }
        } finally {
          this.localActiveDownloads = Math.max(0, this.localActiveDownloads - 1);
        }
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (params.signal.aborted || isGateErrorMessage(msg) || isAudioTooLongErrorMessage(msg)) {
          throw err;
        }
        if (slot.kind === 'colab' && isFbRateLimitError(msg)) {
          if (rateLimitRetried) {
            throw err;
          }
          rateLimitRetried = true;
          const nextSlot = candidates[i + 1];
          if (nextSlot && i + 1 < maxAttempts) {
            const nextLabel =
              nextSlot.kind === 'colab' ? `Colab(${nextSlot.profileId})` : '本地 yt-dlp';
            params.onLog?.(
              'warn',
              `[${params.itemLabel}] FB 下载受限，Colab(${slot.profileId}) 已冷却 20 秒且并发减半，切换至 ${nextLabel} 重试 1 次`,
            );
            continue;
          }
          params.onLog?.(
            'warn',
            `[${params.itemLabel}] FB 下载受限，Colab(${slot.profileId}) 冷却 20 秒并并发减半后原地重试 1 次`,
          );
          i -= 1;
          continue;
        }
        const nextSlot = candidates[i + 1];
        if (nextSlot && i + 1 < maxAttempts) {
          const nextLabel =
            nextSlot.kind === 'colab' ? `Colab(${nextSlot.profileId})` : '本地 yt-dlp';
          params.onLog?.(
            'warn',
            `[${params.itemLabel}] 下载后端失败 (${msg})，自动切换至 ${nextLabel}`,
          );
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async executeJob(
    jobId: string,
    input: StartTranscribeJobInput,
    items: readonly TranscriptTaskItemInput[],
    notebookIds: readonly string[],
  ): Promise<void> {
    const jobCtrl = new AbortController();
    const onHostAbort = (): void => jobCtrl.abort('PLUGIN_DEACTIVATED');
    if (this.host.signal.aborted) {
      jobCtrl.abort('PLUGIN_DEACTIVATED');
    }
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    const runtime: ActiveJobRuntime = {
      jobId,
      controller: jobCtrl,
      activeProfiles: new Set(),
      paused: false,
      pauseWaiters: [],
    };
    this.activeJobs.set(jobId, runtime);

    let reservedProfiles: string[] = [];
    try {
      const settings = this.store.getSettings();
      const requestedProfiles =
        input.profileIds && input.profileIds.length > 0 ? input.profileIds : settings.profileIds;
      const candidates = await this.resolveCandidateProfiles(requestedProfiles);
      if (candidates.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          error: '未找到在线且空闲的 Chrome 配置文件，无法连接 NotebookLM',
          finishedAt: new Date().toISOString(),
        });
        this.store.appendLog(jobId, 'error', '无在线 Chrome 配置文件');
        this.host.events.emit('notebooklm-transcriber-updated');
        return;
      }

      reservedProfiles = await this.acquireProfileReservations(candidates);
      if (reservedProfiles.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          error: '所选 Chrome 配置文件均被占用，请稍后重试',
          finishedAt: new Date().toISOString(),
        });
        this.host.events.emit('notebooklm-transcriber-updated');
        return;
      }

      this.store.updateJob(jobId, { status: 'running' });
      this.host.events.emit('notebooklm-transcriber-updated');

      const pool = this.host.workboard.createPool([...items]);
      const results: TranscriptTaskResult[] = [];
      let completedCount = 0;
      let failedCount = 0;
      let workerIndexCounter = 0;

      const workerCount = Math.max(
        1,
        Math.min(
          reservedProfiles.length,
          this.host.workboard.getBrowserConcurrency(),
          items.length,
        ),
      );
      const dynamicWorkers = reservedProfiles.slice(0, workerCount);
      await runDynamicNotebookCarrierPool({
        host: this.host,
        signal: runtime.controller.signal,
        hasRemainingWork: () => pool.remaining() > 0 && !runtime.controller.signal.aborted,
        getMaxConcurrency: () =>
          Math.max(1, Math.min(this.host.workboard.getBrowserConcurrency(), items.length)),
        initialProfileIds: dynamicWorkers,
        ...(requestedProfiles.length > 0 ? { fixedProfileIds: dynamicWorkers } : {}),
        runWorker: async (profileId) => {
          await this.host.workboard.runSoldier(profileId, async (soldierCtx) => {
            const myIndex = workerIndexCounter++;
            const assignedNotebookId =
              notebookIds[myIndex % notebookIds.length] ?? notebookIds[0] ?? '';
            if (!assignedNotebookId || pool.remaining() === 0) {
              return;
            }
            runtime.activeProfiles.add(profileId);
            let releasePermit: (() => void) | null = null;
            const workerSignal = AbortSignal.any([soldierCtx.signal, runtime.controller.signal]);

            try {
              releasePermit = await this.host.workboard.acquireCarrierSlotAndLaunch({
                carrierId: profileId,
                signal: workerSignal,
                allowAutoLaunch: false,
                launchTimeoutMs: 25_000,
              });
              if (pool.remaining() === 0 || workerSignal.aborted) {
                return;
              }

              await runWithNotebookSession(
                this.driver,
                {
                  profileId,
                  notebookId: assignedNotebookId,
                  signal: workerSignal,
                  purpose: `notebooklm:job-${jobId}-${assignedNotebookId}`,
                },
                async (sessionOps) => {
                  while (!workerSignal.aborted) {
                    await this.waitIfPaused(runtime);
                    if (workerSignal.aborted) {
                      break;
                    }
                    const liveSettings = this.store.getSettings();
                    const enableTranslation =
                      input.enableTranslation ?? liveSettings.enableTranslation;
                    const batchLimit = enableTranslation ? liveSettings.translationBatchSize : 1;
                    const fairLimit = Math.max(
                      1,
                      Math.min(batchLimit, Math.ceil(Math.max(1, pool.remaining()) / workerCount)),
                    );
                    const claimed: TranscriptTaskItemInput[] = [];
                    for (let i = 0; i < fairLimit; i += 1) {
                      const next = pool.claimNext();
                      if (!next) break;
                      claimed.push(next);
                    }
                    if (claimed.length === 0) {
                      break;
                    }

                    const batchOut = await runTaskBatchWithOps({
                      host: this.host,
                      store: this.store,
                      driver: this.driver,
                      uploadMedia: (u) => this.uploadMediaWithPool(u),
                      profileId,
                      sessionNotebookId: assignedNotebookId,
                      sessionOps,
                      items: claimed,
                      downloadEngine: input.downloadEngine ?? liveSettings.downloadEngine,
                      transcodeMode: input.transcodeMode ?? liveSettings.transcodeMode,
                      enableTranslation,
                      targetLang: input.targetLang ?? liveSettings.targetLang,
                      autoDeleteSource: input.autoDeleteSource ?? liveSettings.autoDeleteSource,
                      sourcePollTimeoutMs: liveSettings.sourcePollTimeoutMs,
                      maxSourcesPerNotebook: liveSettings.maxSourcesPerNotebook,
                      ...(input.maxAudioDurationSec
                        ? { maxAudioDurationSec: input.maxAudioDurationSec }
                        : {}),
                      ...(input.maxAudioBytes ? { maxAudioBytes: input.maxAudioBytes } : {}),
                      customPrompt: liveSettings.customPrompt,
                      writeToSheet: input.writeToSheet,
                      signal: workerSignal,
                      waitIfPaused: () => this.waitIfPaused(runtime),
                      onLog: (lvl, msg) => {
                        this.store.appendLog(jobId, lvl, msg);
                        this.host.events.emit('notebooklm-transcriber-updated');
                      },
                    });

                    for (const res of batchOut.results) {
                      results.push(res);
                      if (res.status === 'completed') {
                        completedCount += 1;
                      } else {
                        failedCount += 1;
                      }
                    }
                    for (const back of batchOut.unfinishedItems) {
                      pool.requeue(back);
                    }

                    this.store.updateJob(jobId, {
                      completedItems: completedCount,
                      failedItems: failedCount,
                      results: [...results],
                    });
                    this.host.events.emit('notebooklm-transcriber-updated');

                    if (batchOut.gateError) {
                      this.store.appendLog(
                        jobId,
                        'error',
                        `浏览器 ${profileId.slice(0, 6)} 触发门禁 (${batchOut.gateError})，已将未完成任务退回工作池`,
                      );
                      break;
                    }

                    const cooldownMs = Math.max(0, liveSettings.batchCooldownSeconds * 1000);
                    if (pool.remaining() > 0 && cooldownMs > 0) {
                      await delayAbortable(cooldownMs, workerSignal);
                    }
                  }
                },
              );
            } finally {
              runtime.activeProfiles.delete(profileId);
              releasePermit?.();
            }
          });
        },
      });

      if (runtime.controller.signal.aborted) {
        return;
      }

      const unconsumed = pool.remaining();
      const finalStatus: NotebookLmJobRecord['status'] =
        unconsumed > 0 || (completedCount === 0 && failedCount > 0) ? 'failed' : 'completed';
      this.store.updateJob(jobId, {
        status: finalStatus,
        completedItems: completedCount,
        failedItems: failedCount,
        results,
        error: unconsumed > 0 ? `仍有 ${unconsumed} 条因账号门禁未完成` : null,
        finishedAt: new Date().toISOString(),
      });
      this.store.appendLog(
        jobId,
        finalStatus === 'completed' ? 'info' : 'warn',
        `任务结束：成功 ${completedCount}，失败 ${failedCount}，剩余 ${unconsumed}`,
      );
      this.host.events.emit('notebooklm-transcriber-updated');
    } finally {
      this.host.signal.removeEventListener('abort', onHostAbort);
      if (reservedProfiles.length > 0) {
        this.releaseProfileReservations(reservedProfiles);
      }
      this.activeJobs.delete(jobId);
    }
  }

  private async discoverFallbackNotebookTarget(
    preferredProfileId?: string,
  ): Promise<{ profileId: string; notebookId: string; tabId: number } | null> {
    if (!this.host.browser?.listTabs) {
      return null;
    }
    const profiles = await this.host.profiles.list().catch(() => []);
    const orderedIds = this.host.workboard.sortTargetsOnlineFirst(
      profiles
        .filter((p) => (p.supportsTabWorkers || p.supportsAgentBrowser) && p.online)
        .map((p) => p.id),
    );
    const scanOrder =
      preferredProfileId && orderedIds.includes(preferredProfileId)
        ? [preferredProfileId, ...orderedIds.filter((id) => id !== preferredProfileId)]
        : orderedIds;

    for (const pid of scanOrder) {
      const tabs = await this.host.browser.listTabs(pid).catch(() => []);
      for (const tab of tabs) {
        if (!isNotebookLmUrl(tab.url)) continue;
        const nbId = parseNotebookId(tab.url);
        if (nbId) {
          return { profileId: pid, notebookId: nbId, tabId: tab.tabId };
        }
      }
    }
    return null;
  }

  private async ensureGoogleTranslateReady(preferredProfileIds: readonly string[]): Promise<void> {
    if (typeof this.host.capabilities?.list === 'function') {
      const caps = this.host.capabilities.list();
      if (
        Array.isArray(caps) &&
        caps.length > 0 &&
        !caps.some((c) => c.id === 'chrome-ocr-translate:translate-text')
      ) {
        throw new Error(
          'GOOGLE_TRANSLATE_CAPABILITY_MISSING: 未加载「Chrome OCR & 翻译」插件，无法使用 Google 翻译模式',
        );
      }
    }
    const services = this.host.services;
    if (!services) return;

    const readyIds = await services.getReadyProfileIds('google-translate').catch(() => []);
    if (readyIds.length > 0) return;

    const profiles = await this.host.profiles.list({ onlineOnly: true }).catch(() => []);
    const onlineIds = profiles
      .filter((p) => p.online && (p.supportsTabWorkers || p.supportsAgentBrowser))
      .map((p) => p.id);
    const orderedCandidates = [
      ...preferredProfileIds.filter((id) => onlineIds.includes(id)),
      ...onlineIds.filter((id) => !preferredProfileIds.includes(id)),
    ];
    if (orderedCandidates.length === 0 || typeof services.toggle !== 'function') {
      return;
    }

    let lastError = '';
    for (const pid of orderedCandidates) {
      try {
        const entry = await services.toggle({
          profileId: pid,
          serviceId: 'google-translate',
          enabled: true,
        });
        if (entry.status === 'ready') {
          return;
        }
        lastError = entry.message || entry.errorCode || entry.status;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (lastError) {
      throw new Error(
        `GOOGLE_TRANSLATE_NOT_READY: Google 翻译服务未就绪（${lastError}），请先在载体矩阵中检查后重试`,
      );
    }
  }

  async startWorkspaceRun(
    req: WorkspaceRunRequest,
  ): Promise<{ started: boolean; jobId: string; totalRows: number }> {
    if (this.workspaceRuntime) {
      if (this.workspaceRuntime.paused) {
        this.resumeWorkspaceRun();
        return {
          started: true,
          jobId: this.workspaceRuntime.jobId,
          totalRows: 0,
        };
      }
      throw new Error('WORKSPACE_RUN_ACTIVE: 当前已有正在运行的转录工作台任务');
    }

    const settings = this.store.getSettings();
    const enableTranslation = req.enableTranslation ?? settings.enableTranslation;
    const translateProvider = req.translateProvider ?? settings.translateProvider;
    const allRows = this.store.listWorkspaceRows();
    const rowIdSet = req.rowIds && req.rowIds.length > 0 ? new Set(req.rowIds) : null;
    const targetRows = allRows.filter((row) => {
      if (!row.url.trim()) return false;
      if (rowIdSet) {
        return rowIdSet.has(row.rowId);
      }
      if (row.phase === 'pending' || row.phase === 'failed') return true;
      if (enableTranslation && row.phase === 'done' && !row.translation.trim()) return true;
      return false;
    });

    if (targetRows.length === 0) {
      throw new Error('NO_PENDING_ROWS: 表格中没有待转录或待翻译的视频行');
    }

    const notebooksByProfile = new Map<string, string[]>();
    const preferredTabByTarget = new Map<string, number>();
    for (const target of req.notebookTargets) {
      const pid = target.profileId.trim();
      const nbId = parseNotebookId(target.notebookId) ?? target.notebookId.trim();
      if (!pid || !nbId) continue;
      const list = notebooksByProfile.get(pid) ?? [];
      if (!list.includes(nbId)) {
        list.push(nbId);
      }
      notebooksByProfile.set(pid, list);
      if (target.tabId !== undefined) {
        preferredTabByTarget.set(`${pid}::${nbId}`, target.tabId);
      }
    }

    const candidateProfiles = await this.resolveCandidateProfiles([...notebooksByProfile.keys()]);
    if (candidateProfiles.length === 0) {
      throw new Error('NO_ONLINE_PROFILE: 所选 NotebookLM 笔记本所在浏览器当前未在线');
    }

    if (enableTranslation && translateProvider === 'google') {
      await this.ensureGoogleTranslateReady(candidateProfiles);
    }

    const reservedIds = await this.acquireProfileReservations(candidateProfiles);
    if (reservedIds.length === 0) {
      throw new Error('PROFILE_BUSY: 所选 Chrome 浏览器正在执行其他任务，请稍后重试');
    }

    const jobId = `nlm_ws_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const nowIso = new Date().toISOString();
    const ctrl = new AbortController();
    const runtime: ActiveJobRuntime = {
      jobId,
      controller: ctrl,
      activeProfiles: new Set(),
      paused: false,
      pauseWaiters: [],
    };
    this.workspaceRuntime = runtime;

    this.store.insertJob({
      id: jobId,
      title: `工作台转录 (${targetRows.length} 条)`,
      status: 'running',
      downloadEngine: settings.downloadEngine,
      transcodeMode: settings.transcodeMode,
      enableTranslation,
      targetLang: req.targetLang ?? settings.targetLang,
      totalItems: targetRows.length,
      completedItems: 0,
      failedItems: 0,
      writeToSheet: Boolean(req.autoRegisterSheet),
      createdAt: nowIso,
      updatedAt: nowIso,
      results: [],
    });

    this.store.upsertWorkspaceRows(
      targetRows.map((row) => ({
        rowId: row.rowId,
        locked: true,
        error: '',
        phase: row.transcript.trim() ? 'done' : 'pending',
        translationPhase: enableTranslation
          ? row.translation.trim()
            ? 'done'
            : 'pending'
          : row.translationPhase,
      })),
    );
    this.store.appendLog(
      jobId,
      'info',
      `开始工作台转录：${targetRows.length} 条任务，${reservedIds.length} 个浏览器节点并发处理，翻译=${enableTranslation ? (translateProvider === 'google' ? 'Google翻译' : 'NotebookLM') : '关闭'}`,
    );
    this.host.events.emit('notebooklm-transcriber-updated');

    void this.executeWorkspaceRun(
      runtime,
      req,
      targetRows,
      reservedIds,
      notebooksByProfile,
      preferredTabByTarget,
    ).catch((err) => {
      this.host.log('ERROR', 'NOTEBOOKLM_WORKSPACE_RUN_UNHANDLED', {
        reason: err instanceof Error ? err.message : String(err),
        data: { jobId },
      });
    });

    return {
      started: true,
      jobId,
      totalRows: targetRows.length,
    };
  }

  private async executeWorkspaceRun(
    runtime: ActiveJobRuntime,
    req: WorkspaceRunRequest,
    targetRows: readonly WorkspaceRowRecord[],
    reservedProfiles: readonly string[],
    notebooksByProfile: ReadonlyMap<string, readonly string[]>,
    preferredTabByTarget: ReadonlyMap<string, number> = new Map(),
  ): Promise<void> {
    const onHostAbort = (): void => runtime.controller.abort('PLUGIN_DEACTIVATED');
    if (this.host.signal.aborted) {
      runtime.controller.abort('PLUGIN_DEACTIVATED');
    }
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    const jobId = runtime.jobId;
    try {
      const profiles = await this.host.profiles.list().catch(() => []);
      const profileDisplayNames = new Map(profiles.map((p) => [p.id, p.displayName || p.id]));
      const results: TranscriptTaskResult[] = [];
      let completedCount = 0;
      let failedCount = 0;

      const pipelineOut = await runThreeStageWorkspacePipeline({
        host: this.host,
        store: this.store,
        driver: this.driver,
        colab: this.colab,
        localMedia: this.localMedia,
        jobId,
        req,
        targetRows,
        reservedProfiles,
        notebooksByProfile,
        preferredTabByTarget,
        profileDisplayNames,
        signal: runtime.controller.signal,
        waitIfPaused: () => this.waitIfPaused(runtime),
        onActiveProfileChange: (pid, active) => {
          if (active) runtime.activeProfiles.add(pid);
          else runtime.activeProfiles.delete(pid);
        },
        onStatusChange: (status) => {
          this.workspacePipelineStatus = status;
        },
        onProgress: (delta) => {
          completedCount += delta.completed;
          failedCount += delta.failed;
          results.push(...delta.results);
          this.store.updateJob(jobId, {
            completedItems: completedCount,
            failedItems: failedCount,
            results: [...results],
          });
          this.host.events.emit('notebooklm-transcriber-updated');
        },
      });

      completedCount = pipelineOut.completedCount;
      failedCount = pipelineOut.failedCount;

      if (runtime.controller.signal.aborted) {
        return;
      }

      const databaseUrl = (req.databaseUrl ?? this.store.getSettings().sheetUrl).trim();
      if ((req.autoRegisterSheet ?? this.store.getSettings().autoRegisterSheet) && databaseUrl) {
        try {
          const reg = await registerWorkspaceRowsToSheet({
            host: this.host,
            databaseUrl,
            settings: this.store.getSettings(),
            rows: this.store.listWorkspaceRows(),
            overrides: {
              sheetTab: req.sheetTab,
              idHeader: req.idHeader,
              lookupHeader: req.lookupHeader,
              transcriptHeader: req.transcriptHeader,
              translationHeader: req.translationHeader,
            },
          });
          const keyEntries = Object.entries(reg.registeredKeysByRowId);
          if (keyEntries.length > 0) {
            this.store.upsertWorkspaceRows(
              keyEntries.map(([rId, regKey]) => ({ rowId: rId, registeredKey: regKey })),
            );
          }
          this.store.appendLog(
            jobId,
            'info',
            `已自动登记表格「${reg.sheetTitle}」：更新 ${reg.updatedCount} 条，追加 ${reg.appendedCount} 条`,
          );
        } catch (regErr) {
          this.store.appendLog(
            jobId,
            'warn',
            `自动登记表格失败: ${regErr instanceof Error ? regErr.message : String(regErr)}`,
          );
        }
      }

      const unconsumed = pipelineOut.unconsumedCount;
      const finalStatus: NotebookLmJobRecord['status'] =
        unconsumed > 0 || (completedCount === 0 && failedCount > 0) ? 'failed' : 'completed';
      this.store.updateJob(jobId, {
        status: finalStatus,
        completedItems: completedCount,
        failedItems: failedCount,
        results: pipelineOut.results,
        error: unconsumed > 0 ? `仍有 ${unconsumed} 条因账号门禁未完成` : null,
        finishedAt: new Date().toISOString(),
      });
      this.store.appendLog(
        jobId,
        finalStatus === 'completed' ? 'info' : 'warn',
        `工作台转录结束：成功 ${completedCount}，失败 ${failedCount}，剩余 ${unconsumed}`,
      );
      this.host.events.emit('notebooklm-transcriber-updated');
    } finally {
      this.workspacePipelineStatus = null;
      this.host.signal.removeEventListener('abort', onHostAbort);
      if (reservedProfiles.length > 0) {
        this.releaseProfileReservations([...reservedProfiles]);
      }
      if (this.workspaceRuntime?.jobId === jobId) {
        this.workspaceRuntime = null;
      }
      this.host.events.emit('notebooklm-transcriber-updated');
    }
  }

  pollDirectStream(
    streamBatchId: string,
    afterSeq = 0,
  ): {
    readonly ok: true;
    readonly found: boolean;
    readonly items: readonly DirectStreamPublishedItem[];
    readonly nextSeq: number;
    readonly done: boolean;
    readonly error?: string;
  } {
    const stream = this.directStreams.get(streamBatchId);
    if (!stream) {
      return {
        ok: true,
        found: false,
        items: [],
        nextSeq: afterSeq,
        done: true,
      };
    }
    const delta = stream.items.filter((item) => item.seq > afterSeq);
    const last = stream.items[stream.items.length - 1];
    const nextSeq = last ? last.seq : afterSeq;
    return {
      ok: true,
      found: true,
      items: delta,
      nextSeq,
      done: stream.done,
      ...(stream.error ? { error: stream.error } : {}),
    };
  }

  private pruneExpiredDirectStreams(): void {
    const now = Date.now();
    for (const [id, entry] of this.directStreams.entries()) {
      if (entry.done && now - entry.updatedAtMs > 30 * 60_000) {
        this.directStreams.delete(id);
      }
    }
    while (this.directStreams.size > 64) {
      const oldestKey = this.directStreams.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.directStreams.get(oldestKey);
      if (!oldest?.done) break;
      this.directStreams.delete(oldestKey);
    }
  }

  async runDirectTranscribeBatch(params: {
    items: ReadonlyArray<{
      postUrl: string;
      mediaUrl?: string | null;
      mediaHintUrl?: string | null;
      videoTitle?: string;
      authorName?: string;
    }>;
    profileId?: string;
    notebookUrl?: string;
    downloadEngine?: DownloadEngineMode;
    enableTranslation?: boolean;
    targetLang?: string;
    autoDeleteSource?: boolean;
    maxAudioDurationSec?: number;
    maxAudioBytes?: number;
    streamBatchId?: string;
    signal?: AbortSignal;
  }): Promise<TranscriptTaskResult[]> {
    const settings = this.store.getSettings();
    if (params.items.length === 0) {
      throw new Error('DIRECT_MEDIA_URL_EMPTY: 缺少可转录的视频或贴文链接');
    }

    const streamBatchId = params.streamBatchId?.trim() || undefined;
    let streamState: DirectStreamState | null = null;
    if (streamBatchId) {
      this.pruneExpiredDirectStreams();
      streamState = { items: [], done: false, updatedAtMs: Date.now() };
      this.directStreams.set(streamBatchId, streamState);
    }

    const ctrl = new AbortController();
    this.directAbortControllers.add(ctrl);
    const onCallerAbort = (): void => ctrl.abort(params.signal?.reason ?? 'DIRECT_ABORTED');
    if (params.signal?.aborted || this.host.signal.aborted) {
      ctrl.abort(params.signal?.reason ?? 'DIRECT_ABORTED');
    } else {
      params.signal?.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timeoutMs = Math.min(900_000, Math.max(300_000, params.items.length * 180_000));
    const timeout = setTimeout(() => ctrl.abort('DIRECT_TRANSCRIBE_TIMEOUT'), timeoutMs);
    let reservedIds: string[] = [];

    try {
      if (ctrl.signal.aborted) {
        throw new Error('DIRECT_ABORTED: 转录请求已取消');
      }
      const notebookPool = params.notebookUrl
        ? normalizeNotebookIds([params.notebookUrl])
        : normalizeNotebookIds(settings.notebookUrls);
      let notebookId = notebookPool[0];
      let profileId = '';
      let preferredTabId: number | undefined;
      if (!notebookId) {
        const discovered = await this.discoverFallbackNotebookTarget(params.profileId);
        if (discovered) {
          notebookId = discovered.notebookId;
          profileId = discovered.profileId;
          preferredTabId = discovered.tabId;
        }
      }
      if (!notebookId) {
        throw new Error(
          'NO_NOTEBOOK_CONFIGURED: 请先在 Chrome 中打开一个 NotebookLM 笔记本标签页或在设置中配置笔记本链接',
        );
      }
      if (!profileId) {
        const candidates = await this.resolveCandidateProfiles(
          params.profileId ? [params.profileId] : settings.profileIds,
        );
        profileId = candidates[0] ?? '';
      }
      if (!profileId) {
        throw new Error(
          'NO_ONLINE_PROFILE: 未找到在线且空闲的 Chrome 配置文件用于执行 NotebookLM 转录',
        );
      }
      if (ctrl.signal.aborted) {
        throw new Error('DIRECT_ABORTED: 转录请求已取消');
      }
      reservedIds = await this.acquireProfileReservations([profileId]);
      const nonCdpSupported = Boolean(this.host.workers?.isSupported(profileId));
      if (reservedIds.length === 0 && !nonCdpSupported) {
        throw new Error('PROFILE_BUSY: 所选浏览器配置文件正在执行其他任务');
      }
      const taskItems = buildDirectStreamTaskItems(params.items, notebookId);

      const enableTranslation = params.enableTranslation ?? settings.enableTranslation;
      const chunkSize = enableTranslation
        ? streamState
          ? 1
          : settings.translationBatchSize
        : taskItems.length;
      const maxConcurrency = !enableTranslation && taskItems.length > 1 ? 4 : 1;
      const allResults: TranscriptTaskResult[] = [];
      const streamedIndices = new Set<number>();
      const pushStreamItem = (resItem: TranscriptTaskResult, itemIndex: number): void => {
        if (!streamState || !streamBatchId || streamedIndices.has(itemIndex)) return;
        streamedIndices.add(itemIndex);
        const seq = streamState.items.length + 1;
        streamState.items.push({ seq, itemIndex, result: resItem });
        streamState.updatedAtMs = Date.now();
        this.host.events.emit('notebooklm-transcriber:direct-item');
      };

      await runWithNotebookSession(
        this.driver,
        {
          profileId,
          notebookId,
          preferredTabId,
          signal: ctrl.signal,
          purpose: `notebooklm:direct-${taskItems.length}`,
        },
        async (sessionOps) => {
          for (let offset = 0; offset < taskItems.length; offset += chunkSize) {
            if (ctrl.signal.aborted) break;
            const chunk = taskItems.slice(offset, offset + chunkSize);
            const batchOut = await runTaskBatchWithOps({
              host: this.host,
              store: this.store,
              driver: this.driver,
              uploadMedia: (u) => this.uploadMediaWithPool(u),
              profileId,
              sessionNotebookId: notebookId,
              sessionOps,
              items: chunk,
              downloadEngine: params.downloadEngine ?? settings.downloadEngine,
              transcodeMode: settings.transcodeMode,
              enableTranslation,
              targetLang: params.targetLang ?? settings.targetLang,
              autoDeleteSource: params.autoDeleteSource ?? settings.autoDeleteSource,
              sourcePollTimeoutMs: settings.sourcePollTimeoutMs,
              maxSourcesPerNotebook: settings.maxSourcesPerNotebook,
              maxConcurrency,
              ...(params.downloadEngine === 'colab' ? { enableLocalYtDlp: false } : {}),
              ...(params.maxAudioDurationSec
                ? { maxAudioDurationSec: params.maxAudioDurationSec }
                : {}),
              ...(params.maxAudioBytes ? { maxAudioBytes: params.maxAudioBytes } : {}),
              customPrompt: settings.customPrompt,
              writeToSheet: false,
              signal: ctrl.signal,
              ...(streamState && streamBatchId
                ? {
                    onItemResult: (r: TranscriptTaskResult, i: number) =>
                      pushStreamItem(r, offset + i),
                  }
                : {}),
            });
            allResults.push(...batchOut.results);
            batchOut.results.forEach((resItem, rIdx) => pushStreamItem(resItem, offset + rIdx));
            if (batchOut.gateError) throw new Error(batchOut.gateError);
          }
        },
      );

      return allResults;
    } catch (err) {
      if (streamState) {
        streamState.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      if (streamState) {
        streamState.done = true;
        streamState.updatedAtMs = Date.now();
        if (streamBatchId) {
          this.host.events.emit('notebooklm-transcriber:direct-item');
        }
      }
      params.signal?.removeEventListener('abort', onCallerAbort);
      clearTimeout(timeout);
      this.directAbortControllers.delete(ctrl);
      if (reservedIds.length > 0) {
        this.releaseProfileReservations(reservedIds);
      }
    }
  }

  async runDirectTranscribe(params: {
    postUrl?: string;
    mediaUrl?: string | null;
    mediaHintUrl?: string | null;
    videoTitle?: string;
    authorName?: string;
    profileId?: string;
    notebookUrl?: string;
    downloadEngine?: DownloadEngineMode;
    enableTranslation?: boolean;
    targetLang?: string;
    autoDeleteSource?: boolean;
    maxAudioDurationSec?: number;
    maxAudioBytes?: number;
    streamBatchId?: string;
    signal?: AbortSignal;
  }): Promise<TranscriptTaskResult> {
    const targetMedia = ((params.mediaUrl ?? '') || params.postUrl || '').trim();
    if (!targetMedia) {
      throw new Error('DIRECT_MEDIA_URL_EMPTY: 缺少可转录的视频或贴文链接');
    }
    const results = await this.runDirectTranscribeBatch({
      items: [
        {
          postUrl: params.postUrl || targetMedia,
          mediaUrl: targetMedia,
          ...(params.mediaHintUrl !== undefined ? { mediaHintUrl: params.mediaHintUrl } : {}),
          videoTitle: params.videoTitle,
          authorName: params.authorName,
        },
      ],
      profileId: params.profileId,
      notebookUrl: params.notebookUrl,
      downloadEngine: params.downloadEngine,
      enableTranslation: params.enableTranslation,
      targetLang: params.targetLang,
      autoDeleteSource: params.autoDeleteSource,
      ...(params.maxAudioDurationSec ? { maxAudioDurationSec: params.maxAudioDurationSec } : {}),
      ...(params.maxAudioBytes ? { maxAudioBytes: params.maxAudioBytes } : {}),
      ...(params.streamBatchId ? { streamBatchId: params.streamBatchId } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const first = results[0];
    if (!first) {
      throw new Error('DIRECT_TRANSCRIBE_FAILED: 未返回转录结果');
    }
    if (first.status === 'failed') {
      throw new Error(first.error || 'DIRECT_TRANSCRIBE_FAILED: 转录失败');
    }
    return first;
  }
}
