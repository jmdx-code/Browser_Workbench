import { randomUUID } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import {
  executeProtectedCellWriteBatch,
  PluginSheetsQuotaGate,
  type ProtectedWriteIntentItem,
} from '../../_shared/sheet-protected-write.js';
import { buildClassifierPlan, type ClassifierPlanOutput } from './preflight.js';
import type { FrameClassifierStore } from './store.js';
import type {
  ClassifyRunSnapshot,
  FrameClassifierConfig,
  PlannedClassifyRow,
  StudioModelOption,
} from './types.js';
import {
  buildBatchVisionClassificationPrompt,
  buildVisionClassificationPrompt,
  isAllowedFreeVisionModel,
  parseBatchVisionClassificationResponse,
  parseVisionClassificationResponse,
  type BatchVisionPromptItem,
} from './vision-prompt.js';
import { downloadImageAsBase64, type DownloadedImage } from './visual-source.js';

interface VisionPromptCapResult {
  readonly ok: boolean;
  readonly text: string;
  readonly error: string;
  readonly modelId?: string;
  readonly attachedImageCount?: number;
}

const isFatalAiError = (msg: string): boolean =>
  /LOGIN_REQUIRED|VERIFICATION_REQUIRED|QUOTA_EXCEEDED|RESOURCE_EXHAUSTED|RESOURCE HAS BEEN EXHAUSTED|RATE.?LIMIT|TOO MANY REQUESTS|DAILY LIMIT|REACHED YOUR .* LIMIT|429|MODEL_NOT_ALLOWED|COOLDOWN_ACTIVE|配额|额度已用尽/i.test(
    msg,
  );

const delayAbortable = async (ms: number, signal: AbortSignal): Promise<void> => {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

export class FrameClassifierRunner {
  private readonly quota = new PluginSheetsQuotaGate();
  private activeCtrl: AbortController | null = null;
  private activeProfiles = new Set<string>();
  private paused = false;
  private userStopped = false;
  private pauseWaiters: Array<() => void> = [];
  private currentSnap: ClassifyRunSnapshot;
  private runPromise: Promise<void> | null = null;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: FrameClassifierStore,
    private readonly imageDownloader: (
      url: string,
      signal: AbortSignal,
    ) => Promise<DownloadedImage> = downloadImageAsBase64,
  ) {
    this.currentSnap = this.store.getCurrentRun();
  }

  getSnapshot(): ClassifyRunSnapshot {
    return {
      ...this.currentSnap,
      exceptions: this.store.listExceptions(200),
    };
  }

  hasActiveExecution(): boolean {
    return this.activeCtrl !== null;
  }

  isProfileRunning(profileId: string): boolean {
    return this.activeProfiles.has(profileId);
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    if (profileIds.some((id) => this.activeProfiles.has(id))) {
      await this.stop('相关浏览器已停止，画面分类任务已中止');
    }
  }

  async dispose(): Promise<void> {
    await this.stop('插件已停用');
    if (this.runPromise) await this.runPromise.catch(() => {});
  }

  private emitState(patch: Partial<ClassifyRunSnapshot>): void {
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

  async listAvailableModels(): Promise<StudioModelOption[]> {
    try {
      const res = (await this.host.capabilities.invoke(
        'ai-studio-workbench:list-models',
        {},
        this.host.signal,
      )) as { models?: StudioModelOption[] };
      if (Array.isArray(res?.models)) {
        return res.models.filter((m) => isAllowedFreeVisionModel(m));
      }
    } catch {
      // Fallback defaults when AI Studio plugin has not cached models yet
    }
    return [
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
      { id: 'gemini-helium', label: 'Gemini Helium', paid: false },
      { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', paid: false },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', paid: false },
    ];
  }

  pause(): ClassifyRunSnapshot {
    if (this.activeCtrl && this.currentSnap.status === 'running') {
      this.paused = true;
      this.emitState({
        status: 'paused',
        waitingReason: '用户已暂停，等待当前行分类完成后挂起',
      });
    }
    return this.getSnapshot();
  }

  async resume(): Promise<ClassifyRunSnapshot> {
    if (this.activeCtrl) {
      this.paused = false;
      for (const w of this.pauseWaiters.splice(0, this.pauseWaiters.length)) w();
      this.emitState({ status: 'running', waitingReason: '' });
      return this.getSnapshot();
    }
    return this.start(false);
  }

  async stop(reason = '用户已停止画面分类任务'): Promise<ClassifyRunSnapshot> {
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

  async start(onlyFailedRows: boolean): Promise<ClassifyRunSnapshot> {
    if (this.activeCtrl) {
      throw Error('TASK_ALREADY_RUNNING: 当前已有画面分类任务正在运行');
    }
    const cfg = this.store.getConfig();
    const failedRowSet = onlyFailedRows
      ? new Set(
          this.store
            .listExceptions(500)
            .filter((e) => e.stage !== '画面预检')
            .map((e) => e.rowNumber),
        )
      : null;

    if (onlyFailedRows && (!failedRowSet || failedRowSet.size === 0)) {
      throw Error('NO_FAILED_ROWS: 当前没有可重试的异常行');
    }

    const models = await this.listAvailableModels();
    const plan = await buildClassifierPlan(this.host, cfg, this.store, models);
    if (!plan.report.ok || !plan.sheet || !plan.catalog) {
      throw Error(plan.report.errors.join('；') || '预检未通过，请先修正配置');
    }

    const readyProfiles =
      (await this.host.services?.getReadyProfileIds('ai-studio').catch(() => [] as string[])) ?? [];
    if (readyProfiles.length === 0) {
      throw Error(
        'AI_STUDIO_NOT_READY: 没有已勾选并就绪的 AI Studio 浏览器载体，请先在上方勾选并等待就绪',
      );
    }

    const targetRows = failedRowSet
      ? plan.planned.filter((r) => failedRowSet.has(r.rowNumber))
      : plan.planned;

    const now = Date.now();
    if (!onlyFailedRows) {
      this.store.clearExceptions();
      // Surface missing-frame videos explicitly as expandable hints without modifying sheet cells!
      for (const s of plan.skipped) {
        if (s.reasonCode === 'MISSING_FRAME_VIDEO') {
          this.store.upsertException({
            rowNumber: s.rowNumber,
            postId: s.postId,
            stage: '画面预检',
            reason: s.reason,
            updatedAtMs: now,
          });
        }
      }
    }

    const runId = `afc_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
    this.emitState({
      status: 'running',
      runId,
      sheetTitle: plan.sheet.sheetTitle,
      timeZone: plan.sheet.timeZone,
      targetColumnLetter: plan.sheet.targetColumnLetter,
      catalogSheetTitle: plan.catalog.sheetTitle,
      catalogRange: plan.catalog.range,
      catalogCount: plan.catalog.categories.length,
      modelId: cfg.studioModelId,
      totalMatched: targetRows.length,
      completedCount: 0,
      skippedCount: onlyFailedRows ? 0 : plan.report.skippedCount,
      failedCount: 0,
      currentRow: targetRows[0]?.rowNumber ?? 0,
      currentStage: targetRows.length > 0 ? '锁定分类目录并准备队列' : '完成',
      waitingReason: '',
      summary:
        targetRows.length > 0
          ? `已锁定 ${plan.catalog.categories.length} 项分类目录，命中 ${targetRows.length} 行，开始看图分类...`
          : '没有需要分类的新行',
      lastError: null,
      startedAtMs: now,
      finishedAtMs: null,
      metrics: {
        aiCalls: 0,
        imageDownloads: 0,
        videoDownloads: 0,
        gyazoUploads: 0,
        sheetsReads: 2,
        sheetsWrites: 0,
      },
    });

    if (targetRows.length === 0) {
      this.emitState({
        status: 'completed',
        currentStage: '已完成',
        summary: `无待分类行（跳过 ${plan.report.skippedCount} 行）`,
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
        this.activeProfiles.clear();
        if (this.activeCtrl === ctrl) this.activeCtrl = null;
        this.runPromise = null;
      });
    this.runPromise = p;
    return this.getSnapshot();
  }

  private async executeLoop(
    initialCfg: FrameClassifierConfig,
    plan: ClassifierPlanOutput,
    rows: readonly PlannedClassifyRow[],
    readyProfiles: readonly string[],
    ctrl: AbortController,
  ): Promise<void> {
    const sheet = plan.sheet;
    const lockedCatalog = plan.catalog?.categories ?? [];
    const lockedCatalogItems = plan.catalog?.items ?? [];
    const lockedGlobalRuleText = plan.catalog?.globalRuleText ?? '';
    if (!sheet || lockedCatalog.length === 0) return;

    const pool = this.host.workboard.createPool(rows, (r) => `${r.rowNumber}:${r.postId}`);
    let completedCount = 0;
    const skippedCount = this.currentSnap.skippedCount;
    let failedCount = 0;
    const metrics = { ...this.currentSnap.metrics };

    const pendingWrites: Array<{ row: PlannedClassifyRow; intent: ProtectedWriteIntentItem }> = [];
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
          currentStage: `回填并核对分类结果 (${batch.length} 行)`,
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
            sheet.resultTargetColIndex,
            okItem.value,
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

    const enqueueWriteIntent = (
      item: PlannedClassifyRow,
      acceptedCategory: string,
      liveCfg: FrameClassifierConfig,
    ): void => {
      const prevMachine = this.store.getMachineReceiptValue(
        sheet.spreadsheetId,
        sheet.sheetId,
        item.postId,
        sheet.resultTargetColIndex,
      );
      const allowedMachineValues = [
        ...(prevMachine ? [prevMachine] : []),
        ...(liveCfg.allowOverwriteExternalCatalogValues ? lockedCatalog : []),
      ];
      pendingWrites.push({
        row: item,
        intent: {
          rowNumber: item.rowNumber,
          postId: item.postId,
          targetColIndex: sheet.resultTargetColIndex,
          value: acceptedCategory,
          baselineTargetFormatted: item.baselineTargetFormatted,
          baselineTargetFormula: item.baselineTargetFormula,
          sourceBaselines: [
            {
              colIndex: sheet.framesColIndex,
              formatted: item.baselineFramesFormatted,
            },
            {
              colIndex: sheet.thumbnailColIndex,
              formatted: item.baselineThumbFormatted,
              formula: item.baselineThumbFormula,
            },
          ],
          allowOverwriteExisting: !liveCfg.skipExisting,
          ...(allowedMachineValues.length > 0 ? { allowedMachineValues } : {}),
        },
      });
    };

    const downloadImagesForItem = async (
      item: PlannedClassifyRow,
      includeSecondary: boolean,
      stampLabel?: string,
    ): Promise<
      | {
          readonly ok: true;
          readonly images: Array<{
            base64: string;
            mimeType: string;
            fileName: string;
            stampLabel?: string;
          }>;
        }
      | { readonly ok: false; readonly reason: string }
    > => {
      const images: Array<{
        base64: string;
        mimeType: string;
        fileName: string;
        stampLabel?: string;
      }> = [];
      try {
        const primary = await this.imageDownloader(item.primaryImageUrl, ctrl.signal);
        metrics.imageDownloads += 1;
        images.push({
          base64: primary.base64,
          mimeType: primary.mimeType,
          fileName:
            item.visualKind === 'image_only'
              ? `row_${item.rowNumber}_image.${primary.ext}`
              : `row_${item.rowNumber}_frames.${primary.ext}`,
          ...(stampLabel ? { stampLabel } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          reason:
            item.visualKind === 'image_only'
              ? `缩略图无法读取（${msg}），保留空白`
              : `视频抽帧链接损坏或无法读取（${msg}），已保留空白且未改用封面`,
        };
      }

      if (includeSecondary && item.secondaryImageUrl) {
        try {
          const secondary = await this.imageDownloader(item.secondaryImageUrl, ctrl.signal);
          metrics.imageDownloads += 1;
          images.push({
            base64: secondary.base64,
            mimeType: secondary.mimeType,
            fileName: `row_${item.rowNumber}_thumb.${secondary.ext}`,
            ...(stampLabel ? { stampLabel: `${stampLabel} (缩略图)` } : {}),
          });
        } catch {
          // Secondary thumbnail is optional when video collage succeeded
        }
      }
      return { ok: true, images };
    };

    const classifySingleItemOnCarrier = async (
      profileId: string,
      item: PlannedClassifyRow,
      liveCfg: FrameClassifierConfig,
      preloadedImages?: Array<{
        base64: string;
        mimeType: string;
        fileName: string;
        stampLabel?: string;
      }>,
    ): Promise<
      | { readonly status: 'ok'; readonly category: string }
      | { readonly status: 'failed'; readonly reason: string }
      | { readonly status: 'carrier_fatal'; readonly reason: string }
    > => {
      let images = preloadedImages;
      if (!images) {
        this.emitState({
          currentRow: item.rowNumber,
          currentStage: item.visualKind === 'image_only' ? '读取图文缩略图' : '读取视频镜头拼图',
          waitingReason: '',
        });
        const dl = await downloadImagesForItem(item, true);
        if (!dl.ok) {
          failedCount += 1;
          this.store.upsertException({
            rowNumber: item.rowNumber,
            postId: item.postId,
            stage: '读取画面',
            reason: dl.reason,
            updatedAtMs: Date.now(),
          });
          this.emitState({ failedCount, metrics: { ...metrics } });
          return { status: 'failed', reason: dl.reason };
        }
        images = dl.images;
      }

      const effectiveVisualKind =
        item.visualKind === 'video_frames_with_thumb' && images.length < 2
          ? 'video_frames_only'
          : item.visualKind;
      const maxAttempts = Math.max(1, (liveCfg.maxRetries ?? 2) + 1);
      let lastFeedback = '';

      for (let attempt = 1; attempt <= maxAttempts && !ctrl.signal.aborted; attempt += 1) {
        this.emitState({
          currentRow: item.rowNumber,
          currentStage: `AI Studio 看图分类（第 ${attempt}/${maxAttempts} 次）`,
          waitingReason: '',
        });
        const prompt = buildVisionClassificationPrompt({
          visualKind: effectiveVisualKind,
          frameCols: item.frameCols,
          frameMs: item.frameMs,
          categories: lockedCatalog,
          catalogItems: lockedCatalogItems,
          globalRuleText: lockedGlobalRuleText,
          ...(lastFeedback ? { retryFeedback: lastFeedback } : {}),
        });
        try {
          metrics.aiCalls += 1;
          const res = (await this.host.capabilities.invoke(
            'ai-studio-workbench:run-vision-prompt',
            {
              prompt,
              images: images.map(({ base64, mimeType, fileName }) => ({
                base64,
                mimeType,
                fileName,
              })),
              profileId,
              modelId: liveCfg.studioModelId,
              thinkingLevel: liveCfg.thinkingLevel,
              timeoutMs: liveCfg.responseTimeoutSeconds * 1000,
            },
            ctrl.signal,
          )) as VisionPromptCapResult;

          if (!res.ok) {
            throw Error(res.error || 'AI Studio 返回失败');
          }
          if (
            typeof res.attachedImageCount === 'number' &&
            res.attachedImageCount !== images.length
          ) {
            throw Error(
              `IMAGE_ATTACH_MISMATCH: 实际附加 ${res.attachedImageCount}/${images.length} 张图片`,
            );
          }
          const parsed = parseVisionClassificationResponse(res.text, lockedCatalog);
          if (parsed.ok) {
            return { status: 'ok', category: parsed.category };
          }
          lastFeedback = parsed.reason;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastFeedback = msg;
          if (isFatalAiError(msg)) {
            return { status: 'carrier_fatal', reason: msg };
          }
        }
      }
      return {
        status: 'failed',
        reason: lastFeedback || 'AI 回复未能匹配封闭分类目录，已留空',
      };
    };

    const reportCarrierFatal = (profileId: string, reason: string): void => {
      stoppedReason = reason;
      excludedProfiles.add(profileId);
      this.host.services?.reportStatus({
        profileId,
        serviceId: 'ai-studio',
        status: 'error',
        errorCode: reason.includes('VERIFICATION_REQUIRED')
          ? 'VERIFICATION_REQUIRED'
          : reason.includes('LOGIN_REQUIRED')
            ? 'LOGIN_REQUIRED'
            : 'BUSINESS_ERROR',
        message: reason,
      });
    };

    await runDynamicCarrierPool({
      serviceId: 'ai-studio',
      host: this.host,
      hasRemainingWork: () => pool.remaining() > 0 && !fatalError,
      getMaxConcurrency: () =>
        Math.max(
          1,
          Math.min(this.host.workboard.getBrowserConcurrency(), Math.max(1, pool.remaining())),
        ),
      signal: ctrl.signal,
      initialProfileIds: readyProfiles,
      excludedProfileIds: excludedProfiles,
      isPaused: () => this.paused,
      onCarrierJoined: (pid, activeCount) => {
        if (activeCount > readyProfiles.length) {
          this.emitState({
            summary: `新 AI Studio 节点 ${pid.slice(0, 6)} 已热加入分类（当前活跃 ${activeCount} 节点）`,
          });
        }
      },
      onWorkerError: (_pid, err) => {
        if (!this.userStopped && !fatalError) {
          fatalError = err instanceof Error ? err.message : String(err);
        }
      },
      runWorker: async (profileId, workerCtx) => {
        this.activeProfiles.add(profileId);
        let didFirst = false;
        try {
          while (!ctrl.signal.aborted && workerCtx.isStillReady()) {
            await this.waitIfPaused(ctrl.signal);
            if (ctrl.signal.aborted || !workerCtx.isStillReady()) break;

            const liveCfg = this.store.getConfig();
            const targetBatchSize = Math.max(1, Math.min(12, liveCfg.aiBatchSize || 8));
            const batchFramesOnly = liveCfg.batchVideoFramesOnly !== false;
            const maxImagesPerChat = 12;

            const claimed: PlannedClassifyRow[] = [];
            let estImages = 0;
            while (claimed.length < targetBatchSize) {
              const next = pool.claimNext();
              if (!next) break;
              const needImgs =
                targetBatchSize > 1 && batchFramesOnly ? 1 : next.secondaryImageUrl ? 2 : 1;
              if (claimed.length > 0 && estImages + needImgs > maxImagesPerChat) {
                pool.requeue(next, true);
                break;
              }
              claimed.push(next);
              estImages += needImgs;
            }
            if (claimed.length === 0) break;

            if (didFirst && liveCfg.delaySeconds > 0) {
              await delayAbortable(liveCfg.delaySeconds * 1000, ctrl.signal);
              if (ctrl.signal.aborted || !workerCtx.isStillReady()) {
                for (let i = claimed.length - 1; i >= 0; i -= 1) {
                  const rowToRequeue = claimed[i];
                  if (rowToRequeue) pool.requeue(rowToRequeue, true);
                }
                break;
              }
            }
            didFirst = true;

            // Single-row mode (backward-compatible exact path)
            if (claimed.length === 1) {
              const item = claimed[0];
              if (!item) continue;
              const singleRes = await classifySingleItemOnCarrier(profileId, item, liveCfg);
              if (singleRes.status === 'carrier_fatal') {
                pool.requeue(item, true);
                reportCarrierFatal(profileId, singleRes.reason);
                break;
              }
              if (singleRes.status === 'failed') {
                if (
                  !ctrl.signal.aborted &&
                  !this.store
                    .listExceptions(500)
                    .some((e) => e.rowNumber === item.rowNumber && e.stage === '读取画面')
                ) {
                  failedCount += 1;
                  this.store.upsertException({
                    rowNumber: item.rowNumber,
                    postId: item.postId,
                    stage: '目录校验',
                    reason: singleRes.reason,
                    updatedAtMs: Date.now(),
                  });
                  this.emitState({ failedCount, metrics: { ...metrics } });
                }
                continue;
              }
              enqueueWriteIntent(item, singleRes.category, liveCfg);
              this.emitState({
                currentRow: item.rowNumber,
                currentStage: `已分类待写回（队列 ${pendingWrites.length} 条）`,
                metrics: { ...metrics },
              });
              await flushWrites(false);
              continue;
            }

            // Multi-post batch mode (up to 12 posts in ONE AI Studio chat, stamped ITEM #1..#N)
            const firstRow = claimed[0]?.rowNumber ?? 0;
            const lastRow = claimed[claimed.length - 1]?.rowNumber ?? firstRow;
            this.emitState({
              currentRow: firstRow,
              currentStage: `批量下载画面（第 ${firstRow}-${lastRow} 行，共 ${claimed.length} 条）`,
              waitingReason: '',
            });

            const readyEntries: Array<{
              index: number;
              row: PlannedClassifyRow;
              images: Array<{
                base64: string;
                mimeType: string;
                fileName: string;
                stampLabel?: string;
              }>;
            }> = [];

            let nextItemIndex = 1;
            for (const row of claimed) {
              if (ctrl.signal.aborted) break;
              const idx = nextItemIndex;
              const kindTag = row.visualKind === 'image_only' ? 'IMAGE' : 'VIDEO';
              const dl = await downloadImagesForItem(
                row,
                !batchFramesOnly,
                `ITEM #${idx} (${kindTag})`,
              );
              if (!dl.ok) {
                failedCount += 1;
                this.store.upsertException({
                  rowNumber: row.rowNumber,
                  postId: row.postId,
                  stage: '读取画面',
                  reason: dl.reason,
                  updatedAtMs: Date.now(),
                });
                this.emitState({ failedCount, metrics: { ...metrics } });
                continue;
              }
              readyEntries.push({ index: idx, row, images: dl.images });
              nextItemIndex += 1;
            }

            if (ctrl.signal.aborted) {
              for (let i = readyEntries.length - 1; i >= 0; i -= 1) {
                const ent = readyEntries[i];
                if (ent) pool.requeue(ent.row, true);
              }
              break;
            }
            if (readyEntries.length === 0) continue;

            // If after download filtering only 1 entry remains, classify as single
            if (readyEntries.length === 1) {
              const only = readyEntries[0];
              if (!only) continue;
              const singleRes = await classifySingleItemOnCarrier(
                profileId,
                only.row,
                liveCfg,
                only.images,
              );
              if (singleRes.status === 'carrier_fatal') {
                pool.requeue(only.row, true);
                reportCarrierFatal(profileId, singleRes.reason);
                break;
              }
              if (singleRes.status === 'failed') {
                failedCount += 1;
                this.store.upsertException({
                  rowNumber: only.row.rowNumber,
                  postId: only.row.postId,
                  stage: '目录校验',
                  reason: singleRes.reason,
                  updatedAtMs: Date.now(),
                });
                this.emitState({ failedCount, metrics: { ...metrics } });
                continue;
              }
              enqueueWriteIntent(only.row, singleRes.category, liveCfg);
              await flushWrites(true);
              continue;
            }

            const batchImages = readyEntries.flatMap((e) => e.images);
            const promptItems: BatchVisionPromptItem[] = readyEntries.map((e) => ({
              index: e.index,
              visualKind:
                e.row.visualKind === 'video_frames_with_thumb' && e.images.length < 2
                  ? 'video_frames_only'
                  : e.row.visualKind,
              imageCount: e.images.length,
            }));
            const expectedIndices = readyEntries.map((e) => e.index);

            this.emitState({
              currentRow: firstRow,
              currentStage: `AI Studio 批量看图分类（${readyEntries.length} 条 / ${batchImages.length} 图）`,
              waitingReason: '',
            });

            const acceptedByIndex = new Map<number, string>();
            let batchFatal = '';
            let batchLastErr = '';

            try {
              metrics.aiCalls += 1;
              const prompt = buildBatchVisionClassificationPrompt({
                items: promptItems,
                categories: lockedCatalog,
                catalogItems: lockedCatalogItems,
                globalRuleText: lockedGlobalRuleText,
              });
              const res = (await this.host.capabilities.invoke(
                'ai-studio-workbench:run-vision-prompt',
                {
                  prompt,
                  images: batchImages,
                  profileId,
                  modelId: liveCfg.studioModelId,
                  thinkingLevel: liveCfg.thinkingLevel,
                  timeoutMs: Math.max(liveCfg.responseTimeoutSeconds * 1000, 150_000),
                },
                ctrl.signal,
              )) as VisionPromptCapResult;

              if (!res.ok) {
                throw Error(res.error || 'AI Studio 批量分类返回失败');
              }
              if (
                typeof res.attachedImageCount === 'number' &&
                res.attachedImageCount !== batchImages.length
              ) {
                throw Error(
                  `IMAGE_ATTACH_MISMATCH: 实际附加 ${res.attachedImageCount}/${batchImages.length} 张图片`,
                );
              }
              const parsed = parseBatchVisionClassificationResponse(
                res.text,
                expectedIndices,
                lockedCatalog,
              );
              for (const [idx, cat] of parsed.accepted.entries()) {
                acceptedByIndex.set(idx, cat);
              }
              if (parsed.invalidDetails.length > 0) {
                batchLastErr = parsed.invalidDetails.slice(0, 3).join('；');
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              batchLastErr = msg;
              if (isFatalAiError(msg)) {
                batchFatal = msg;
              }
            }

            if (batchFatal) {
              for (let i = readyEntries.length - 1; i >= 0; i -= 1) {
                const ent = readyEntries[i];
                if (ent) pool.requeue(ent.row, true);
              }
              reportCarrierFatal(profileId, batchFatal);
              break;
            }

            // Commit every valid item from the batch immediately
            const missingEntries: typeof readyEntries = [];
            for (const ent of readyEntries) {
              const cat = acceptedByIndex.get(ent.index);
              if (cat) {
                enqueueWriteIntent(ent.row, cat, liveCfg);
              } else {
                missingEntries.push(ent);
              }
            }
            if (pendingWrites.length > 0) {
              await flushWrites(true);
            }

            // Auto-split fallback: retry ONLY missing/invalid entries individually!
            let carrierDiedOnFallback = false;
            for (let mIdx = 0; mIdx < missingEntries.length; mIdx += 1) {
              const ent = missingEntries[mIdx];
              if (!ent) continue;
              if (ctrl.signal.aborted || !workerCtx.isStillReady()) {
                for (let j = missingEntries.length - 1; j >= mIdx; j -= 1) {
                  const rem = missingEntries[j];
                  if (rem) pool.requeue(rem.row, true);
                }
                break;
              }
              const singleRes = await classifySingleItemOnCarrier(
                profileId,
                ent.row,
                liveCfg,
                ent.images,
              );
              if (singleRes.status === 'carrier_fatal') {
                for (let j = missingEntries.length - 1; j >= mIdx; j -= 1) {
                  const rem = missingEntries[j];
                  if (rem) pool.requeue(rem.row, true);
                }
                reportCarrierFatal(profileId, singleRes.reason);
                carrierDiedOnFallback = true;
                break;
              }
              if (singleRes.status === 'ok') {
                enqueueWriteIntent(ent.row, singleRes.category, liveCfg);
                await flushWrites(true);
              } else if (!ctrl.signal.aborted) {
                failedCount += 1;
                this.store.upsertException({
                  rowNumber: ent.row.rowNumber,
                  postId: ent.row.postId,
                  stage: '目录校验',
                  reason: singleRes.reason || batchLastErr || 'AI 回复未能匹配封闭分类目录，已留空',
                  updatedAtMs: Date.now(),
                });
                this.emitState({ failedCount, metrics: { ...metrics } });
              }
            }
            if (carrierDiedOnFallback) break;
          }
        } finally {
          this.activeProfiles.delete(profileId);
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
        ? `分类完成：写入核对 ${completedCount}，跳过 ${skippedCount}，失败 ${failedCount}`
        : `AI Studio 节点中断：完成 ${completedCount}，待处理 ${remaining}，失败 ${failedCount}（${stoppedReason}）`;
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
}
