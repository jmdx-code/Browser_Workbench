import { randomUUID } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import {
  parseFrameCellPayload,
  serializeFrameCellPayload,
} from '../../_shared/sheet-batch-filter.js';
import {
  executeProtectedCellWriteBatch,
  PluginSheetsQuotaGate,
  type ProtectedWriteIntentItem,
} from '../../_shared/sheet-protected-write.js';
import { buildFramesPlan, type FramesPlanOutput } from './preflight.js';
import type { ColabFramesStore } from './store.js';
import type { ColabFramesConfig, FrameRunSnapshot, PlannedFrameRow } from './types.js';

interface ColabExtractResponse {
  readonly ok: true;
  readonly mediaKind: 'video' | 'non_video';
  readonly reason?: string;
  readonly cols?: number;
  readonly ms?: number[];
  readonly collageDataUrl?: string;
}

const isTargetVideoError = (msg: string): boolean =>
  /VIDEO_ACCESS_FAILED|VIDEO_TOO_LONG|YT_DLP_FAILED|FB_RATE_LIMITED|FFMPEG_EXTRACT_FAILED|NO_READABLE_FRAMES|DURATION_UNKNOWN|MEDIA_SIZE_INVALID|UNSUPPORTED_MEDIA_HOST|DRIVE_AUTH_OR_CONFIRM/i.test(
    msg,
  );

const isFbRateLimitError = (msg: string): boolean =>
  /FB_RATE_LIMITED|HTTP Error 429|429 Too Many Requests|too many requests|rate[- ]limit|temporarily blocked|going too fast/i.test(
    msg,
  );

const isGateOrAuthError = (msg: string): boolean =>
  !isTargetVideoError(msg) &&
  /LOGIN_REQUIRED|VERIFICATION_REQUIRED|accounts\.google\.com|captcha|checkpoint/i.test(msg);

const isColabNodeError = (msg: string): boolean =>
  /COLAB_NOT_READY|COLAB_SCRIPT_OUTDATED|TAB_CLOSED|BROWSER_OFFLINE|COLAB_NO_OUTPUT_FRAME|COLAB_KERNEL_ERROR/i.test(
    msg,
  );

async function verifyGyazoImageReadable(url: string, signal: AbortSignal): Promise<boolean> {
  if (!/^https:\/\/i\.gyazo\.com\//i.test(url)) return false;
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (head.ok) {
      const ct = (head.headers.get('content-type') ?? '').toLowerCase();
      return !ct || ct.startsWith('image/');
    }
    if (head.status === 405 || head.status === 403) {
      const get = await fetch(url, {
        method: 'GET',
        headers: { range: 'bytes=0-15' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      await get.body?.cancel().catch(() => {});
      return get.ok;
    }
    return false;
  } catch {
    return false;
  }
}

export class ColabFramesRunner {
  private readonly quota = new PluginSheetsQuotaGate();
  private activeCtrl: AbortController | null = null;
  private activeProfileSlots = new Map<string, number>();
  private paused = false;
  private userStopped = false;
  private pauseWaiters: Array<() => void> = [];
  private currentSnap: FrameRunSnapshot;
  private lastPlan: FramesPlanOutput | null = null;
  private runPromise: Promise<void> | null = null;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: ColabFramesStore,
    private readonly imageVerifier: (
      url: string,
      signal: AbortSignal,
    ) => Promise<boolean> = verifyGyazoImageReadable,
  ) {
    this.currentSnap = this.store.getCurrentRun();
  }

  getSnapshot(): FrameRunSnapshot {
    return {
      ...this.currentSnap,
      exceptions: this.store.listExceptions(200),
    };
  }

  hasActiveExecution(): boolean {
    return this.activeCtrl !== null;
  }

  isProfileRunning(profileId: string): boolean {
    return (this.activeProfileSlots.get(profileId) ?? 0) > 0;
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    if (profileIds.some((id) => (this.activeProfileSlots.get(id) ?? 0) > 0)) {
      await this.stop('相关浏览器已停止，抽帧任务已中止');
    }
  }

  async dispose(): Promise<void> {
    await this.stop('插件已停用');
    if (this.runPromise) await this.runPromise.catch(() => {});
  }

  private emitState(patch: Partial<FrameRunSnapshot>): void {
    this.currentSnap = {
      ...this.currentSnap,
      ...patch,
      updatedAtMs: Date.now(),
    };
    this.store.saveCurrentRun(this.currentSnap);
    this.host.events.emit('updated');
  }

  private async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.paused && !signal.aborted) {
      await new Promise<void>((resolve) => {
        this.pauseWaiters.push(resolve);
      });
    }
  }

  pause(): FrameRunSnapshot {
    if (this.activeCtrl && this.currentSnap.status === 'running') {
      this.paused = true;
      this.emitState({
        status: 'paused',
        waitingReason: '用户已暂停，等待当前行处理结束后挂起',
      });
    }
    return this.getSnapshot();
  }

  async resume(): Promise<FrameRunSnapshot> {
    if (this.activeCtrl) {
      this.paused = false;
      const waiters = this.pauseWaiters.splice(0, this.pauseWaiters.length);
      for (const w of waiters) w();
      this.emitState({ status: 'running', waitingReason: '' });
      return this.getSnapshot();
    }
    return this.start(false);
  }

  async stop(reason = '用户已停止抽帧任务'): Promise<FrameRunSnapshot> {
    this.paused = false;
    this.userStopped = true;
    for (const w of this.pauseWaiters.splice(0, this.pauseWaiters.length)) w();
    if (this.activeCtrl) {
      this.activeCtrl.abort(reason);
      if (this.currentSnap.status === 'running' || this.currentSnap.status === 'paused') {
        this.emitState({
          status: 'stopped',
          waitingReason: '',
          currentStage: '已停止',
          summary: reason,
          finishedAtMs: Date.now(),
        });
      }
      if (this.runPromise) {
        await Promise.race([
          this.runPromise.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 1500)),
        ]);
      }
    }
    return this.getSnapshot();
  }

  async start(onlyFailedRows: boolean): Promise<FrameRunSnapshot> {
    if (this.activeCtrl) {
      throw Error('TASK_ALREADY_RUNNING: 当前已有抽帧任务正在运行');
    }
    const cfg = this.store.getConfig();
    const failedRowSet = onlyFailedRows
      ? new Set(this.store.listExceptions(500).map((e) => e.rowNumber))
      : null;

    if (onlyFailedRows && (!failedRowSet || failedRowSet.size === 0)) {
      throw Error('NO_FAILED_ROWS: 当前没有可重试的异常行');
    }

    const plan = await buildFramesPlan(this.host, cfg, this.store);
    this.lastPlan = plan;
    if (!plan.report.ok || !plan.sheet) {
      throw Error(plan.report.errors.join('；') || '预检未通过，请先修正配置');
    }

    const readyProfiles =
      (await this.host.services?.getReadyProfileIds('colab').catch(() => [] as string[])) ?? [];
    if (readyProfiles.length === 0) {
      throw Error('COLAB_NOT_READY: 没有已勾选并就绪的 Colab 浏览器节点，请先在上方勾选并等待就绪');
    }

    const targetRows = failedRowSet
      ? plan.planned.filter((r) => failedRowSet.has(r.rowNumber))
      : plan.planned;

    const now = Date.now();
    if (!onlyFailedRows) {
      this.store.clearExceptions();
    }
    const runId = `cvf_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
    this.emitState({
      status: 'running',
      runId,
      sheetTitle: plan.sheet.sheetTitle,
      timeZone: plan.sheet.timeZone,
      targetColumnLetter: plan.sheet.targetColumnLetter,
      totalMatched: targetRows.length,
      completedCount: 0,
      skippedCount: onlyFailedRows ? 0 : plan.report.skippedCount,
      failedCount: 0,
      currentRow: targetRows[0]?.rowNumber ?? 0,
      currentStage: targetRows.length > 0 ? '准备队列' : '完成',
      waitingReason: '',
      summary:
        targetRows.length > 0
          ? `已命中 ${targetRows.length} 行，开始抽帧...`
          : '没有需要抽帧的新行',
      lastError: null,
      startedAtMs: now,
      finishedAtMs: null,
      metrics: {
        colabCalls: 0,
        gyazoUploads: 0,
        gyazoReused: 0,
        sheetsReads: 1,
        sheetsWrites: 0,
      },
    });

    if (targetRows.length === 0) {
      this.emitState({
        status: 'completed',
        currentStage: '已完成',
        summary: `无待抽帧行（跳过 ${plan.report.skippedCount} 行）`,
        finishedAtMs: Date.now(),
      });
      return this.getSnapshot();
    }

    const ctrl = new AbortController();
    this.activeCtrl = ctrl;
    this.paused = false;
    this.userStopped = false;
    const onHostAbort = () => {
      this.userStopped = true;
      ctrl.abort('PLUGIN_DEACTIVATED');
    };
    if (this.host.signal.aborted) {
      this.userStopped = true;
      ctrl.abort('PLUGIN_DEACTIVATED');
    }
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    const p = this.executeLoop(cfg, plan, targetRows, readyProfiles, ctrl)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!ctrl.signal.aborted) {
          this.emitState({
            status: 'failed',
            lastError: msg,
            currentStage: '异常终止',
            summary: msg,
            finishedAtMs: Date.now(),
          });
        }
      })
      .finally(() => {
        this.host.signal.removeEventListener('abort', onHostAbort);
        this.activeProfileSlots.clear();
        if (this.activeCtrl === ctrl) this.activeCtrl = null;
        this.runPromise = null;
      });
    this.runPromise = p;
    return this.getSnapshot();
  }

  private async executeLoop(
    initialCfg: ColabFramesConfig,
    plan: FramesPlanOutput,
    rows: readonly PlannedFrameRow[],
    readyProfiles: readonly string[],
    ctrl: AbortController,
  ): Promise<void> {
    const sheet = plan.sheet;
    if (!sheet) return;
    const pool = this.host.workboard.createPool(rows, (r) => `${r.rowNumber}:${r.postId}`);
    let completedCount = 0;
    let skippedCount = this.currentSnap.skippedCount;
    let failedCount = 0;
    const metrics = { ...this.currentSnap.metrics };

    const pendingWrites: Array<{ row: PlannedFrameRow; intent: ProtectedWriteIntentItem }> = [];
    let flushMutex = Promise.resolve();
    let fatalError = '';

    const flushWrites = async (force: boolean): Promise<void> => {
      const liveCfg = this.store.getConfig();
      const batchSize = Math.max(1, liveCfg.writeBatchSize || initialCfg.writeBatchSize);
      const task = flushMutex.then(async () => {
        if (fatalError || this.userStopped) return;
        if (!force && pendingWrites.length < batchSize) return;
        if (pendingWrites.length === 0) return;
        const batch = pendingWrites.splice(0, pendingWrites.length);
        this.emitState({
          currentRow: batch[0]?.row.rowNumber ?? 0,
          currentStage: `回填并核对表格 (${batch.length} 行)`,
          waitingReason: '',
        });
        let res: Awaited<ReturnType<typeof executeProtectedCellWriteBatch>>;
        try {
          res = await executeProtectedCellWriteBatch({
            host: this.host,
            quota: this.quota,
            expectedAccountEmail: plan.sheetsEmail,
            spreadsheetId: sheet.spreadsheetId,
            expectedSheetId: sheet.sheetId,
            expectedSheetTitle: sheet.sheetTitle,
            postIdColIndex: sheet.postIdColIndex,
            dataStartRow: liveCfg.startRow,
            items: batch.map((b) => b.intent),
            signal: ctrl.signal,
            onQuotaWait: (_waitMs, reason) => {
              this.emitState({ waitingReason: reason });
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          fatalError = msg;
          for (const b of batch) {
            failedCount += 1;
            this.store.upsertException({
              rowNumber: b.row.rowNumber,
              postId: b.row.postId,
              stage: '表格回填核对',
              reason: msg,
              updatedAtMs: Date.now(),
            });
          }
          this.emitState({
            completedCount,
            skippedCount,
            failedCount,
            waitingReason: '',
            lastError: msg,
            metrics: { ...metrics },
          });
          if (!ctrl.signal.aborted) ctrl.abort(msg);
          return;
        }
        metrics.sheetsReads += res.readbackCount;
        metrics.sheetsWrites += res.writeCount;

        const rowByNum = new Map(batch.map((b) => [b.row.rowNumber, b.row]));
        for (const okItem of res.confirmed) {
          const r = rowByNum.get(okItem.rowNumber);
          if (!r) continue;
          completedCount += 1;
          this.store.saveMachineReceipt(
            sheet.spreadsheetId,
            sheet.sheetId,
            r.postId,
            sheet.frameTargetColIndex,
            okItem.value,
          );
          this.store.deleteUploadReceipt(
            sheet.spreadsheetId,
            sheet.sheetId,
            r.postId,
            r.sourceHash,
          );
          this.store.removeException(r.rowNumber);
        }
        for (const blocked of res.blocked) {
          if (blocked.code === 'ABORTED_BEFORE_SEND') continue;
          failedCount += 1;
          this.store.upsertException({
            rowNumber: blocked.rowNumber,
            postId: blocked.postId,
            stage: '表格回填核对',
            reason: blocked.reason,
            updatedAtMs: Date.now(),
          });
        }
        this.emitState({
          completedCount,
          skippedCount,
          failedCount,
          waitingReason: '',
          metrics: { ...metrics },
        });
      });
      flushMutex = task.catch(() => {});
      await task;
    };

    let stoppedReason = '';
    const excludedProfiles = new Set<string>();

    await runDynamicCarrierPool({
      serviceId: 'colab',
      host: this.host,
      hasRemainingWork: () => pool.remaining() > 0 && !fatalError,
      getMaxConcurrency: () =>
        Math.max(
          1,
          Math.min(this.host.workboard.getBrowserConcurrency(), Math.max(1, pool.remaining())),
        ),
      getSlotsPerCarrier: () => {
        const liveCfg = this.store.getConfig();
        return Math.max(1, Math.min(2, liveCfg.slotsPerNode || initialCfg.slotsPerNode || 2));
      },
      signal: ctrl.signal,
      initialProfileIds: readyProfiles,
      excludedProfileIds: excludedProfiles,
      isPaused: () => this.paused,
      onCarrierJoined: (pid, activeCount) => {
        if (activeCount > readyProfiles.length) {
          this.emitState({
            summary: `新 Colab 节点 ${pid.slice(0, 6)} 已热加入抽帧（当前活跃 ${activeCount} 节点）`,
          });
        }
      },
      onWorkerError: (_pid, err) => {
        if (!this.userStopped && !fatalError) {
          fatalError = err instanceof Error ? err.message : String(err);
        }
      },
      runWorker: async (profileId, workerCtx) => {
        this.activeProfileSlots.set(profileId, (this.activeProfileSlots.get(profileId) ?? 0) + 1);
        try {
          while (!ctrl.signal.aborted && workerCtx.isStillReady()) {
            await this.waitIfPaused(ctrl.signal);
            if (ctrl.signal.aborted || !workerCtx.isStillReady()) break;
            const item = pool.claimNext();
            if (!item) break;

            const liveCfg = this.store.getConfig();
            const allowedMachineValues = (() => {
              const prev = this.store.getMachineReceiptValue(
                sheet.spreadsheetId,
                sheet.sheetId,
                item.postId,
                sheet.frameTargetColIndex,
              );
              const parsedExisting = parseFrameCellPayload(item.baselineTargetFormatted);
              const list: string[] = [];
              if (prev) list.push(prev);
              if (parsedExisting.ok) list.push(item.baselineTargetFormatted.trim());
              return list.length > 0 ? list : undefined;
            })();

            const buildIntent = (cellJson: string): ProtectedWriteIntentItem => ({
              rowNumber: item.rowNumber,
              postId: item.postId,
              targetColIndex: sheet.frameTargetColIndex,
              value: cellJson,
              baselineTargetFormatted: item.baselineTargetFormatted,
              baselineTargetFormula: item.baselineTargetFormula,
              sourceBaselines: [
                {
                  colIndex: sheet.videoUrlColIndex,
                  formatted: item.baselineUrlFormatted,
                  formula: item.baselineUrlFormula,
                },
              ],
              allowOverwriteExisting: !liveCfg.skipExisting,
              ...(allowedMachineValues ? { allowedMachineValues } : {}),
            });

            // 1. Check durable upload receipt BEFORE calling Colab or Gyazo!
            const cachedReceipt = this.store.getUploadReceipt(
              sheet.spreadsheetId,
              sheet.sheetId,
              item.postId,
              item.sourceHash,
            );
            if (cachedReceipt && /^https:\/\/i\.gyazo\.com\//i.test(cachedReceipt.gyazoUrl)) {
              const stillReadable = await this.imageVerifier(cachedReceipt.gyazoUrl, ctrl.signal);
              if (stillReadable) {
                metrics.gyazoReused += 1;
                const cellValue = serializeFrameCellPayload({ url: cachedReceipt.gyazoUrl });
                pendingWrites.push({ row: item, intent: buildIntent(cellValue) });
                this.emitState({
                  currentRow: item.rowNumber,
                  currentStage: '复用已有 Gyazo 回执待写回',
                  metrics: { ...metrics },
                });
                await flushWrites(false);
                continue;
              }
              this.store.deleteUploadReceipt(
                sheet.spreadsheetId,
                sheet.sheetId,
                item.postId,
                item.sourceHash,
              );
            }

            // 2. Call Colab frame extraction (strictly no Gyazo token passed to Colab!)
            const maxAttempts = Math.max(1, (liveCfg.maxRetries ?? 2) + 1);
            let rateLimitRetried = false;
            let carrierFailed = false;
            let rowSucceeded = false;
            let rowSkippedNonVideo = false;
            let lastStage = 'Colab 抽帧';
            let lastErr = '';

            for (let attempt = 1; attempt <= maxAttempts && !ctrl.signal.aborted; attempt += 1) {
              try {
                this.emitState({
                  currentRow: item.rowNumber,
                  currentStage: `Colab 下载并抽帧（第 ${attempt}/${maxAttempts} 次）`,
                  waitingReason: '',
                });
                metrics.colabCalls += 1;
                const extractRes = (await this.host.capabilities.invoke(
                  'notebooklm-transcriber:colab-extract-frames',
                  {
                    mediaUrl: item.videoUrl,
                    profileId,
                    minFrames: liveCfg.minFrames,
                    maxFrames: liveCfg.maxFrames,
                    maxDurationSec: liveCfg.maxDurationSec,
                    tileSide: liveCfg.tileSide,
                    jpegQuality: liveCfg.jpegQuality,
                  },
                  ctrl.signal,
                )) as ColabExtractResponse;
                if (ctrl.signal.aborted) break;

                if (extractRes.mediaKind === 'non_video') {
                  rowSkippedNonVideo = true;
                  skippedCount += 1;
                  this.store.saveNonVideoReceipt(
                    sheet.spreadsheetId,
                    sheet.sheetId,
                    item.postId,
                    item.sourceHash,
                    extractRes.reason ?? '非视频贴',
                  );
                  this.store.removeException(item.rowNumber);
                  break;
                }
                if (
                  !extractRes.collageDataUrl ||
                  !Array.isArray(extractRes.ms) ||
                  extractRes.ms.length === 0
                ) {
                  throw Error('COLAB_FRAME_RESULT_INVALID: Colab 未返回有效镜头拼图');
                }

                // 3. Strictly upload collage to Gyazo on Desktop Host (NEVER fallback to Drive!)
                lastStage = 'Gyazo 上传';
                this.emitState({
                  currentRow: item.rowNumber,
                  currentStage: '严格上传拼图至 Gyazo',
                });
                const uploaded = await this.host.imageHost.uploadDataUrlOrUrl({
                  source: extractRes.collageDataUrl,
                  filenameHint: `vframes_${item.postId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || item.rowNumber}_${item.rowNumber}`,
                  requiredHost: 'gyazo',
                });
                if (ctrl.signal.aborted) break;
                if (
                  !uploaded ||
                  uploaded.host !== 'gyazo' ||
                  !/^https:\/\/i\.gyazo\.com\//i.test(uploaded.remoteUrl)
                ) {
                  throw Error(
                    'GYAZO_REQUIRED_FAILED: 未能获取有效的 Gyazo 图片链接（已禁止回退其他图床）',
                  );
                }
                if (uploaded.cached) metrics.gyazoReused += 1;
                else metrics.gyazoUploads += 1;

                // 4. Verify link is actually readable before writing cell!
                const readable = await this.imageVerifier(uploaded.remoteUrl, ctrl.signal);
                if (!readable) {
                  throw Error('GYAZO_URL_UNREADABLE: Gyazo 返回链接无法正常读取图片');
                }

                const cellValue = serializeFrameCellPayload({
                  url: uploaded.remoteUrl,
                  cols: extractRes.cols ?? Math.min(3, extractRes.ms.length),
                  ms: extractRes.ms,
                });

                this.store.saveUploadReceipt({
                  spreadsheetId: sheet.spreadsheetId,
                  sheetGid: sheet.sheetId,
                  postId: item.postId,
                  sourceHash: item.sourceHash,
                  gyazoUrl: uploaded.remoteUrl,
                  cols: extractRes.cols ?? Math.min(3, extractRes.ms.length),
                  ms: extractRes.ms,
                  cellJson: cellValue,
                  createdAtMs: Date.now(),
                });

                pendingWrites.push({ row: item, intent: buildIntent(cellValue) });
                rowSucceeded = true;
                break;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                lastErr = msg;
                if (isFbRateLimitError(msg)) {
                  if (rateLimitRetried) {
                    break;
                  }
                  rateLimitRetried = true;
                  this.emitState({
                    currentRow: item.rowNumber,
                    currentStage: 'FB 下载受限，节点冷却 20 秒并并发减半后重试 1 次',
                    waitingReason: 'FB 下载限流冷却中（20s）',
                  });
                  continue;
                }
                if (isGateOrAuthError(msg) || isColabNodeError(msg)) {
                  carrierFailed = true;
                  stoppedReason = msg;
                  pool.requeue(item, true);
                  this.host.services?.reportStatus({
                    profileId,
                    serviceId: 'colab',
                    status: 'error',
                    errorCode: msg.includes('VERIFICATION_REQUIRED')
                      ? 'VERIFICATION_REQUIRED'
                      : msg.includes('LOGIN_REQUIRED')
                        ? 'LOGIN_REQUIRED'
                        : 'BUSINESS_ERROR',
                    message: msg,
                  });
                  break;
                }
              }
            }

            if (carrierFailed) {
              excludedProfiles.add(profileId);
              break;
            }
            if (!rowSucceeded && !rowSkippedNonVideo && !ctrl.signal.aborted) {
              failedCount += 1;
              // NEVER write error messages into the frame cell!
              this.store.upsertException({
                rowNumber: item.rowNumber,
                postId: item.postId,
                stage: lastStage,
                reason: lastErr || '抽帧失败',
                updatedAtMs: Date.now(),
              });
            }
            this.emitState({
              completedCount,
              skippedCount,
              failedCount,
              metrics: { ...metrics },
            });
            if (pendingWrites.length > 0) {
              await flushWrites(false);
            }
          }
        } finally {
          const nextSlots = (this.activeProfileSlots.get(profileId) ?? 1) - 1;
          if (nextSlots <= 0) {
            this.activeProfileSlots.delete(profileId);
          } else {
            this.activeProfileSlots.set(profileId, nextSlots);
          }
        }
      },
    });

    if (!ctrl.signal.aborted && !fatalError) {
      await flushWrites(true);
    }

    if (this.userStopped) return;

    if (fatalError) {
      this.emitState({
        status: 'failed',
        completedCount,
        skippedCount,
        failedCount,
        currentStage: '异常中断',
        waitingReason: '',
        summary: fatalError,
        lastError: fatalError,
        finishedAtMs: Date.now(),
        metrics: { ...metrics },
      });
      return;
    }

    if (ctrl.signal.aborted) return;

    const remaining = pool.remaining();
    const status = remaining > 0 && stoppedReason ? 'failed' : 'completed';
    const summary =
      status === 'completed'
        ? `抽帧完成：写入核对 ${completedCount}，跳过 ${skippedCount}，失败 ${failedCount}`
        : `Colab 节点异常中断：完成 ${completedCount}，待处理 ${remaining}，失败 ${failedCount}（${stoppedReason}）`;
    this.emitState({
      status,
      completedCount,
      skippedCount,
      failedCount,
      currentStage: status === 'completed' ? '已完成' : '已中断',
      waitingReason: '',
      summary,
      lastError: status === 'completed' ? null : stoppedReason,
      finishedAtMs: Date.now(),
      metrics: { ...metrics },
    });
  }

  getLastPlan(): FramesPlanOutput | null {
    return this.lastPlan;
  }
}
