import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import {
  createBufferedCellWriter,
  readSheetHeaders,
  readSparseColumns,
  resolveSheetTabMeta,
  type SpreadsheetMetaLike,
} from '../../_shared/sheets-kit.js';
import {
  buildClassificationPrompt,
  buildOrganizerBatchPrompt,
  cleanCell,
  isFatalStudioError,
  loadCategoryData,
  parseClassificationResponsePartial,
  parseOrganizerBatchJson,
  resolveOrganizerColumns,
  rowHasOrganizerInput,
  rowHasOrganizerOutput,
  rowToOrganizerInput,
  type ClassificationResult,
  type ModelRowResult,
} from './prompt-engine.js';
import type { AiStudioStore } from './store.js';
import type { StudioPromptExecutionResult } from './studio-driver.js';
import {
  columnNameToZeroIndex,
  zeroIndexToColumnName,
  type ClassificationExample,
  type ClassificationItem,
  type ClassifierJobRequest,
  type OrganizerJobRequest,
  type PromptRow,
  type StudioJobRowRecord,
  type StudioJobStatus,
  type ThinkingLevel,
} from './types.js';

export type StudioPromptExecutor = (input: {
  readonly prompt: string;
  readonly modelId: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}) => Promise<StudioPromptExecutionResult>;

export interface ActiveJobRuntime {
  readonly jobId: string;
  readonly controller: AbortController;
  readonly activeProfiles: Set<string>;
  paused: boolean;
  pauseWaiters: Array<() => void>;
}

export interface StudioExecutorContext {
  readonly host: PluginHostSdk;
  readonly store: AiStudioStore;
  waitIfPaused(runtime: ActiveJobRuntime): Promise<void>;
  runProfileWorker(
    profileId: string,
    runtime: ActiveJobRuntime,
    work: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
  withProfileExecutor<T>(
    profileId: string,
    purpose: string,
    signal: AbortSignal,
    work: (executePrompt: StudioPromptExecutor) => Promise<T>,
  ): Promise<T>;
}

export function claimDynamicBatch<T>(
  pool: { claimNext(): T | undefined; requeue(item: T, front?: boolean): void },
  maxCount: number,
  maxChars: number,
  measureChars: (item: T) => number,
): T[] {
  const safeCount = Math.max(1, maxCount);
  const safeChars = Math.max(1, maxChars);
  const batch: T[] = [];
  let charSum = 0;
  while (batch.length < safeCount) {
    const next = pool.claimNext();
    if (next === undefined) break;
    const itemChars = measureChars(next);
    if (batch.length > 0 && charSum + itemChars > safeChars) {
      pool.requeue(next, true);
      break;
    }
    batch.push(next);
    charSum += itemChars;
  }
  return batch;
}

function requeueItemsFront<T>(
  pool: { requeue(item: T, front?: boolean): void },
  items: readonly T[],
): void {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined) pool.requeue(item, true);
  }
}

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

function mapFatalStatus(msg: string): StudioJobStatus {
  if (msg.startsWith('VERIFICATION_REQUIRED:')) return 'verification_required';
  if (msg.startsWith('LOGIN_REQUIRED:')) return 'login_required';
  return 'quota_exceeded';
}

export async function executeOrganizeJobFlow(
  ctx: StudioExecutorContext,
  jobId: string,
  cfg: OrganizerJobRequest,
  usableProfiles: readonly string[],
  runtime: ActiveJobRuntime,
): Promise<void> {
  const sheet = await resolveSheetTabMeta({
    host: ctx.host,
    spreadsheetUrlOrId: cfg.spreadsheetUrl,
    priority: 'gid-first',
  });
  const headers = await readSheetHeaders(ctx.host, sheet.spreadsheetId, sheet.sheetTitle);
  const cols = resolveOrganizerColumns(headers);
  const organizerColIndices = [
    cols.postInfo,
    cols.postInfoZh,
    cols.ocr,
    cols.ocrZh,
    cols.audio,
    cols.audioZh,
    cols.postType,
    cols.content,
    cols.contentZh,
  ];
  const sparse = await readSparseColumns({
    host: ctx.host,
    spreadsheetId: sheet.spreadsheetId,
    sheetTitle: sheet.sheetTitle,
    columns: organizerColIndices,
    startRow: cfg.startRow,
    ...(cfg.endRow > 0 ? { endRow: cfg.endRow } : {}),
    maxSheetRowCount: sheet.rowCount,
    maxSheetColumnCount: sheet.columnCount,
  });
  const finalRow =
    cfg.endRow > 0
      ? Math.min(cfg.endRow, Math.max(sparse.lastRow, cfg.startRow - 1))
      : sparse.lastRow;
  const totalRows = Math.max(0, finalRow - cfg.startRow + 1);

  const pendingRows: PromptRow[] = [];
  let skipped = 0;
  for (let r = cfg.startRow; r <= finalRow; r += 1) {
    const row: string[] = [];
    for (const c of organizerColIndices) {
      row[c] = sparse.getFormatted(r, c);
    }
    const input = rowToOrganizerInput(row, cols);
    if ((cfg.skipDoneRows && rowHasOrganizerOutput(row, cols)) || !rowHasOrganizerInput(input)) {
      skipped += 1;
      continue;
    }
    pendingRows.push({ rowNumber: r, input });
  }

  ctx.store.updateJob(jobId, {
    sheetTitle: sheet.sheetTitle,
    totalRows,
    skippedRows: skipped,
    message: `已打开整理表「${sheet.sheetTitle}」，待整理 ${pendingRows.length} 行（跳过 ${skipped} 行）`,
  });
  ctx.host.events.emit('ai-studio-updated');

  if (pendingRows.length === 0) {
    ctx.store.updateJob(jobId, {
      status: 'completed',
      message: `整理完成：待处理 0 行，跳过 ${skipped} 行`,
      finishedAtMs: Date.now(),
    });
    ctx.host.events.emit('ai-studio-updated');
    return;
  }

  const pool = ctx.host.workboard.createPool(pendingRows, (r) => String(r.rowNumber));

  let processed = 0;
  let failed = 0;
  let fatalReason: string | null = null;
  let fatalStatus: StudioJobStatus | null = null;

  const writer = createBufferedCellWriter({
    host: ctx.host,
    spreadsheetId: sheet.spreadsheetId,
    sheetTitle: sheet.sheetTitle,
    defaultMinCells: Math.max(1, cfg.batchWriteSize) * 2,
  });

  const excludedProfiles = new Set<string>();
  const pinnedProfiles = cfg.profileIds && cfg.profileIds.length > 0 ? usableProfiles : undefined;

  await runDynamicCarrierPool({
    serviceId: 'ai-studio',
    host: ctx.host,
    hasRemainingWork: () => pool.remaining() > 0,
    getMaxConcurrency: () =>
      Math.max(
        1,
        Math.min(ctx.host.workboard.getBrowserConcurrency(), Math.max(1, pool.remaining())),
      ),
    signal: runtime.controller.signal,
    initialProfileIds: usableProfiles,
    excludedProfileIds: excludedProfiles,
    ...(pinnedProfiles ? { fixedProfileIds: pinnedProfiles } : {}),
    isPaused: () => runtime.paused,
    onCarrierJoined: (pid, activeCount) => {
      if (activeCount > usableProfiles.length) {
        ctx.store.appendLog(
          jobId,
          'INFO',
          `新 AI Studio 节点 ${pid.slice(0, 6)} 已热加入整理任务（当前活跃 ${activeCount}）`,
        );
        ctx.host.events.emit('ai-studio-updated');
      }
    },
    runWorker: async (profileId, workerCtx) => {
      await ctx.runProfileWorker(profileId, runtime, async (workerSignal) => {
        await ctx.withProfileExecutor(
          profileId,
          `ai-studio-workbench:${jobId}`,
          workerSignal,
          async (executePrompt) => {
            let hasStartedBatch = false;
            while (!workerSignal.aborted && workerCtx.isStillReady()) {
              await ctx.waitIfPaused(runtime);
              if (workerSignal.aborted || !workerCtx.isStillReady()) break;
              const liveSettings = ctx.store.getSettings();
              const batch = claimDynamicBatch(
                pool,
                cfg.aiBatchSize,
                cfg.maxBatchCharacters,
                (r) => JSON.stringify(r.input).length,
              );
              if (batch.length === 0) break;

              const modelId = cfg.studioModelId ?? liveSettings.studioModelId;
              const thinkingLevel = cfg.thinkingLevel ?? liveSettings.thinkingLevel;
              const delayMs = Math.max(0, (cfg.delaySeconds ?? liveSettings.delaySeconds) * 1000);
              const maxRetries = liveSettings.maxRetries;
              const timeoutMs = liveSettings.responseTimeoutSeconds * 1000;

              const remaining = new Map(batch.map((r) => [r.rowNumber, r]));
              const completedMap = new Map<number, ModelRowResult>();
              let profileCircuitBroken = false;

              for (let attempt = 1; attempt <= maxRetries && remaining.size > 0; attempt++) {
                await ctx.waitIfPaused(runtime);
                if (workerSignal.aborted) break;
                if (attempt === 1 && hasStartedBatch && delayMs > 0) {
                  await delayAbortable(delayMs, workerSignal);
                }
                hasStartedBatch = true;
                const requestRows = [...remaining.values()];
                const rowNums = requestRows.map((r) => r.rowNumber);
                ctx.store.updateJob(jobId, {
                  currentRow: rowNums[0] ?? 0,
                  message: `浏览器 ${profileId.slice(0, 6)} 整理第 ${rowNums.join('、')} 行（尝试 ${attempt}/${maxRetries}）`,
                });
                ctx.host.events.emit('ai-studio-updated');

                try {
                  const prompt = buildOrganizerBatchPrompt(requestRows);
                  const res = await executePrompt({
                    prompt,
                    modelId,
                    thinkingLevel,
                    timeoutMs,
                    signal: workerSignal,
                  });
                  if (!res.ok) throw Error(res.error || 'AI Studio 返回失败');
                  const parsed = parseOrganizerBatchJson(res.text, rowNums);
                  for (const item of parsed.results) {
                    completedMap.set(item.rowNumber, item);
                    remaining.delete(item.rowNumber);
                  }
                  if (parsed.missingRows.length > 0) {
                    ctx.store.appendLog(
                      jobId,
                      'WARN',
                      `模型漏回第 ${parsed.missingRows.join('、')} 行，准备重试剩余行`,
                    );
                  }
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (isFatalStudioError(msg)) {
                    profileCircuitBroken = true;
                    fatalReason = msg;
                    fatalStatus = mapFatalStatus(msg);
                    ctx.store.appendLog(
                      jobId,
                      'ERROR',
                      `配置文件 ${profileId.slice(0, 6)} 触发熔断 (${msg})，未完成批次已放回工作池`,
                    );
                    break;
                  }
                  if (attempt < maxRetries) await delayAbortable(2_000 * attempt, workerSignal);
                }
              }

              if (workerSignal.aborted) {
                const leftRows = [...remaining.values()];
                if (leftRows.length > 0) requeueItemsFront(pool, leftRows);
                break;
              }
              if (profileCircuitBroken) {
                const leftRows = [...remaining.values()];
                if (leftRows.length > 0) requeueItemsFront(pool, leftRows);
              }

              const now = Date.now();
              const batchByRow = new Map(batch.map((r) => [r.rowNumber, r]));
              const rowRecords: StudioJobRowRecord[] = [];
              for (const item of completedMap.values()) {
                writer.enqueue([
                  { rowNumber: item.rowNumber, colIndex: cols.content, value: item.my },
                  { rowNumber: item.rowNumber, colIndex: cols.contentZh, value: item.zh },
                ]);
                processed += 1;
                const src = batchByRow.get(item.rowNumber)?.input;
                rowRecords.push({
                  jobId,
                  rowNumber: item.rowNumber,
                  kind: 'organize',
                  status: 'done',
                  inputPreview: src?.audio || src?.ocr || src?.postInfo || '',
                  outputPrimary: item.my,
                  outputSecondary: item.zh,
                  errorMessage: '',
                  updatedAtMs: now,
                });
              }
              if (!profileCircuitBroken && remaining.size > 0) {
                failed += remaining.size;
                ctx.store.appendLog(
                  jobId,
                  'ERROR',
                  `第 ${[...remaining.keys()].join('、')} 行失败（${maxRetries} 次后未写入表格）`,
                );
                for (const rem of remaining.values()) {
                  rowRecords.push({
                    jobId,
                    rowNumber: rem.rowNumber,
                    kind: 'organize',
                    status: 'failed',
                    inputPreview: rem.input.audio || rem.input.ocr || rem.input.postInfo || '',
                    outputPrimary: '',
                    outputSecondary: '',
                    errorMessage: `重试 ${maxRetries} 次后仍未返回有效结果`,
                    updatedAtMs: now,
                  });
                }
              }
              ctx.store.upsertJobRows(rowRecords);
              await writer.flush(false, Math.max(1, cfg.batchWriteSize) * 2);
              ctx.store.updateJob(jobId, { processedRows: processed, failedRows: failed });
              ctx.host.events.emit('ai-studio-updated');
              if (profileCircuitBroken) {
                excludedProfiles.add(profileId);
                break;
              }
            }
          },
        );
      });
    },
  });

  if (!runtime.controller.signal.aborted) await writer.flush(true);
  const finalJob = ctx.store.getJob(jobId);
  if (finalJob?.status === 'stopped' || runtime.controller.signal.aborted) return;

  const unconsumed = pool.remaining();
  const finalStatus: StudioJobStatus = unconsumed > 0 && fatalStatus ? fatalStatus : 'completed';
  const finalMsg =
    finalStatus === 'completed'
      ? `整理完成：成功 ${processed}，跳过 ${skipped}，失败 ${failed}`
      : `因账号限流/门禁中断：已完成 ${processed}，未完成 ${unconsumed} 行（${fatalReason ?? finalStatus}）`;
  ctx.store.updateJob(jobId, {
    status: finalStatus,
    processedRows: processed,
    skippedRows: skipped,
    failedRows: failed,
    lastError: finalStatus === 'completed' ? null : fatalReason,
    message: finalMsg,
    finishedAtMs: Date.now(),
  });
  ctx.store.appendLog(jobId, finalStatus === 'completed' ? 'INFO' : 'WARN', finalMsg);
  ctx.host.events.emit('ai-studio-updated');
}

export async function executeClassifyJobFlow(
  ctx: StudioExecutorContext,
  jobId: string,
  cfg: ClassifierJobRequest,
  usableProfiles: readonly string[],
  runtime: ActiveJobRuntime,
): Promise<void> {
  const categorySpreadsheetId = ctx.host.googleSheets.parseSpreadsheetId(
    cfg.categorySpreadsheetUrl,
  );
  const contentSpreadsheetId = ctx.host.googleSheets.parseSpreadsheetId(cfg.contentSpreadsheetUrl);
  const sharedMeta: SpreadsheetMetaLike | undefined =
    categorySpreadsheetId === contentSpreadsheetId
      ? await ctx.host.googleSheets.getSpreadsheetMeta(categorySpreadsheetId)
      : undefined;

  const categorySheet = await resolveSheetTabMeta({
    host: ctx.host,
    spreadsheetUrlOrId: cfg.categorySpreadsheetUrl,
    priority: 'gid-first',
    ...(sharedMeta ? { cachedMeta: sharedMeta } : {}),
  });
  const catSparse = await readSparseColumns({
    host: ctx.host,
    spreadsheetId: categorySheet.spreadsheetId,
    sheetTitle: categorySheet.sheetTitle,
    columns: [0, 1, 2],
    startRow: 2,
    maxSheetRowCount: categorySheet.rowCount,
    maxSheetColumnCount: categorySheet.columnCount,
  });
  const categoryRows: string[][] = [['A', 'B', 'C']];
  for (let r = 2; r <= catSparse.lastRow; r += 1) {
    categoryRows.push([
      catSparse.getFormatted(r, 0),
      catSparse.getFormatted(r, 1),
      catSparse.getFormatted(r, 2),
    ]);
  }
  const { categories, examples } = loadCategoryData(categoryRows);

  const contentSheet = await resolveSheetTabMeta({
    host: ctx.host,
    spreadsheetUrlOrId: cfg.contentSpreadsheetUrl,
    priority: 'gid-first',
    ...(sharedMeta ? { cachedMeta: sharedMeta } : {}),
  });

  const sourceIdx = columnNameToZeroIndex(cfg.sourceColumn);
  const targetIdx = columnNameToZeroIndex(cfg.targetColumn);
  const contentSparse = await readSparseColumns({
    host: ctx.host,
    spreadsheetId: contentSheet.spreadsheetId,
    sheetTitle: contentSheet.sheetTitle,
    columns: [sourceIdx, targetIdx],
    startRow: cfg.startRow,
    ...(cfg.endRow > 0 ? { endRow: cfg.endRow } : {}),
    maxSheetRowCount: contentSheet.rowCount,
    maxSheetColumnCount: contentSheet.columnCount,
  });
  const finalRow =
    cfg.endRow > 0
      ? Math.min(cfg.endRow, Math.max(contentSparse.lastRow, cfg.startRow - 1))
      : contentSparse.lastRow;
  const totalRows = Math.max(0, finalRow - cfg.startRow + 1);

  const pendingItems: ClassificationItem[] = [];
  let skipped = 0;
  for (let r = cfg.startRow; r <= finalRow; r += 1) {
    const text = cleanCell(contentSparse.getFormatted(r, sourceIdx));
    const existing = cleanCell(contentSparse.getFormatted(r, targetIdx));
    if (text && !existing) pendingItems.push({ row: r, text });
    else skipped += 1;
  }

  ctx.store.updateJob(jobId, {
    sheetTitle: contentSheet.sheetTitle,
    totalRows,
    skippedRows: skipped,
    message: `已加载 ${categories.length} 个分类 / ${examples.length} 条示例；待分类 ${pendingItems.length} 行（${zeroIndexToColumnName(sourceIdx)} -> ${zeroIndexToColumnName(targetIdx)}）`,
  });
  ctx.host.events.emit('ai-studio-updated');

  if (pendingItems.length === 0) {
    ctx.store.updateJob(jobId, {
      status: 'completed',
      message: `没有需要分类的行；跳过 ${skipped} 行`,
      finishedAtMs: Date.now(),
    });
    ctx.host.events.emit('ai-studio-updated');
    return;
  }

  const pool = ctx.host.workboard.createPool(pendingItems, (it) => String(it.row));

  let processed = 0;
  let failed = 0;
  let fatalReason: string | null = null;
  let fatalStatus: StudioJobStatus | null = null;

  const classifyWriter = createBufferedCellWriter({
    host: ctx.host,
    spreadsheetId: contentSheet.spreadsheetId,
    sheetTitle: contentSheet.sheetTitle,
    defaultMinCells: Math.max(1, cfg.batchWriteSize),
  });

  const excludedClassifyProfiles = new Set<string>();
  const pinnedClassifyProfiles =
    cfg.profileIds && cfg.profileIds.length > 0 ? usableProfiles : undefined;

  const runClassifyBatch = async (
    executePrompt: StudioPromptExecutor,
    items: readonly ClassificationItem[],
    cats: readonly string[],
    exs: readonly ClassificationExample[],
    modelId: string,
    thinkingLevel: ThinkingLevel,
    maxRetries: number,
    timeoutMs: number,
    workerSignal: AbortSignal,
  ): Promise<{
    completed: ClassificationResult[];
    remaining: ClassificationItem[];
    fatalError: string | null;
  }> => {
    const remainingMap = new Map(items.map((it) => [it.row, it]));
    const completedMap = new Map<number, ClassificationResult>();
    let lastError = '';

    for (let attempt = 1; attempt <= maxRetries && remainingMap.size > 0; attempt++) {
      await ctx.waitIfPaused(runtime);
      if (workerSignal.aborted) break;
      const reqItems = [...remainingMap.values()];
      const reqRows = reqItems.map((it) => it.row);
      const reminder =
        attempt > 1
          ? `\n\n上一次回复未通过校验：${lastError}。请只处理本次仍待重试的行，category 必须从分类目录中逐字复制。`
          : '';
      try {
        const prompt = buildClassificationPrompt(reqItems, cats, exs) + reminder;
        const res = await executePrompt({
          prompt,
          modelId,
          thinkingLevel,
          timeoutMs,
          signal: workerSignal,
        });
        if (!res.ok) throw Error(res.error || 'AI Studio 返回失败');
        const parsed = parseClassificationResponsePartial(res.text, reqRows, cats);
        for (const r of parsed.results) {
          completedMap.set(r.rowNumber, r);
          remainingMap.delete(r.rowNumber);
        }
        if (parsed.errors.length > 0) lastError = parsed.errors[0] ?? '分类未通过目录校验';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isFatalStudioError(msg)) {
          return {
            completed: [...completedMap.values()],
            remaining: [...remainingMap.values()],
            fatalError: msg,
          };
        }
        lastError = msg;
      }
      if (attempt < maxRetries && remainingMap.size > 0) {
        await delayAbortable(2_000 * attempt, workerSignal);
      }
    }
    return {
      completed: [...completedMap.values()],
      remaining: [...remainingMap.values()],
      fatalError: null,
    };
  };

  await runDynamicCarrierPool({
    serviceId: 'ai-studio',
    host: ctx.host,
    hasRemainingWork: () => pool.remaining() > 0,
    getMaxConcurrency: () =>
      Math.max(
        1,
        Math.min(ctx.host.workboard.getBrowserConcurrency(), Math.max(1, pool.remaining())),
      ),
    signal: runtime.controller.signal,
    initialProfileIds: usableProfiles,
    excludedProfileIds: excludedClassifyProfiles,
    ...(pinnedClassifyProfiles ? { fixedProfileIds: pinnedClassifyProfiles } : {}),
    isPaused: () => runtime.paused,
    onCarrierJoined: (pid, activeCount) => {
      if (activeCount > usableProfiles.length) {
        ctx.store.appendLog(
          jobId,
          'INFO',
          `新 AI Studio 节点 ${pid.slice(0, 6)} 已热加入分类任务（当前活跃 ${activeCount}）`,
        );
        ctx.host.events.emit('ai-studio-updated');
      }
    },
    runWorker: async (profileId, workerCtx) => {
      await ctx.runProfileWorker(profileId, runtime, async (workerSignal) => {
        await ctx.withProfileExecutor(
          profileId,
          `ai-studio-workbench:${jobId}`,
          workerSignal,
          async (executePrompt) => {
            let hasStartedBatch = false;
            while (!workerSignal.aborted && workerCtx.isStillReady()) {
              await ctx.waitIfPaused(runtime);
              if (workerSignal.aborted || !workerCtx.isStillReady()) break;
              const liveSettings = ctx.store.getSettings();
              const batch = claimDynamicBatch(
                pool,
                cfg.aiBatchSize,
                cfg.maxBatchCharacters,
                (it) => it.text.length,
              );
              if (batch.length === 0) break;

              const modelId = cfg.studioModelId ?? liveSettings.studioModelId;
              const thinkingLevel = cfg.thinkingLevel ?? liveSettings.thinkingLevel;
              const delayMs = Math.max(0, (cfg.delaySeconds ?? liveSettings.delaySeconds) * 1000);
              const maxRetries = liveSettings.maxRetries;
              const timeoutMs = liveSettings.responseTimeoutSeconds * 1000;

              if (hasStartedBatch && delayMs > 0) await delayAbortable(delayMs, workerSignal);
              hasStartedBatch = true;
              if (workerSignal.aborted) {
                requeueItemsFront(pool, batch);
                break;
              }

              ctx.store.updateJob(jobId, {
                currentRow: batch[0]?.row ?? 0,
                message: `浏览器 ${profileId.slice(0, 6)} 分类第 ${batch[0]?.row ?? 0}~${batch[batch.length - 1]?.row ?? 0} 行`,
              });
              ctx.host.events.emit('ai-studio-updated');

              const batchRes = await runClassifyBatch(
                executePrompt,
                batch,
                categories,
                examples,
                modelId,
                thinkingLevel,
                maxRetries,
                timeoutMs,
                workerSignal,
              );

              let profileCircuitBroken = batchRes.fatalError !== null;
              const allCompleted = [...batchRes.completed];
              const failedOrRequeue = [...batchRes.remaining];

              if (!profileCircuitBroken && failedOrRequeue.length > 0 && batch.length > 1) {
                const stillRemaining: ClassificationItem[] = [];
                for (const singleItem of failedOrRequeue) {
                  if (workerSignal.aborted || profileCircuitBroken) {
                    stillRemaining.push(singleItem);
                    continue;
                  }
                  const singleRes = await runClassifyBatch(
                    executePrompt,
                    [singleItem],
                    categories,
                    examples,
                    modelId,
                    thinkingLevel,
                    maxRetries,
                    timeoutMs,
                    workerSignal,
                  );
                  allCompleted.push(...singleRes.completed);
                  if (singleRes.fatalError) {
                    profileCircuitBroken = true;
                    fatalReason = singleRes.fatalError;
                    stillRemaining.push(...singleRes.remaining);
                  } else if (singleRes.remaining.length > 0) {
                    stillRemaining.push(...singleRes.remaining);
                  }
                }
                failedOrRequeue.splice(0, failedOrRequeue.length, ...stillRemaining);
              } else if (batchRes.fatalError) {
                fatalReason = batchRes.fatalError;
              }

              if (workerSignal.aborted) {
                if (failedOrRequeue.length > 0) requeueItemsFront(pool, failedOrRequeue);
                break;
              }

              const now = Date.now();
              const batchByRow = new Map(batch.map((it) => [it.row, it.text]));
              const rowRecords: StudioJobRowRecord[] = [];
              if (profileCircuitBroken && fatalReason) {
                fatalStatus = mapFatalStatus(fatalReason);
                if (failedOrRequeue.length > 0) requeueItemsFront(pool, failedOrRequeue);
                ctx.store.appendLog(
                  jobId,
                  'ERROR',
                  `配置文件 ${profileId.slice(0, 6)} 触发熔断 (${fatalReason})`,
                );
              } else if (failedOrRequeue.length > 0) {
                failed += failedOrRequeue.length;
                ctx.store.appendLog(
                  jobId,
                  'ERROR',
                  `第 ${failedOrRequeue.map((i) => i.row).join('、')} 行分类失败（未写入 ${cfg.targetColumn} 列）`,
                );
                for (const item of failedOrRequeue) {
                  rowRecords.push({
                    jobId,
                    rowNumber: item.row,
                    kind: 'classify',
                    status: 'failed',
                    inputPreview: item.text,
                    outputPrimary: '',
                    outputSecondary: '',
                    errorMessage: `分类未通过校验（未写入 ${cfg.targetColumn} 列）`,
                    updatedAtMs: now,
                  });
                }
              }

              for (const hit of allCompleted) {
                classifyWriter.enqueue([
                  {
                    rowNumber: hit.rowNumber,
                    colIndex: targetIdx,
                    value: hit.category,
                  },
                ]);
                processed += 1;
                rowRecords.push({
                  jobId,
                  rowNumber: hit.rowNumber,
                  kind: 'classify',
                  status: 'done',
                  inputPreview: batchByRow.get(hit.rowNumber) ?? '',
                  outputPrimary: hit.category,
                  outputSecondary: '',
                  errorMessage: '',
                  updatedAtMs: now,
                });
              }
              ctx.store.upsertJobRows(rowRecords);
              await classifyWriter.flush(false, cfg.batchWriteSize);
              ctx.store.updateJob(jobId, { processedRows: processed, failedRows: failed });
              ctx.host.events.emit('ai-studio-updated');
              if (profileCircuitBroken) {
                excludedClassifyProfiles.add(profileId);
                break;
              }
            }
          },
        );
      });
    },
  });

  if (!runtime.controller.signal.aborted) await classifyWriter.flush(true);
  const finalJob = ctx.store.getJob(jobId);
  if (finalJob?.status === 'stopped' || runtime.controller.signal.aborted) return;

  const unconsumed = pool.remaining();
  const finalStatus: StudioJobStatus = unconsumed > 0 && fatalStatus ? fatalStatus : 'completed';
  const finalMsg =
    finalStatus === 'completed'
      ? `分类完成：成功 ${processed}，跳过 ${skipped}，失败 ${failed}`
      : `因账号限流/门禁中断：已完成 ${processed}，未完成 ${unconsumed} 行（${fatalReason ?? finalStatus}）`;
  ctx.store.updateJob(jobId, {
    status: finalStatus,
    processedRows: processed,
    skippedRows: skipped,
    failedRows: failed,
    lastError: finalStatus === 'completed' ? null : fatalReason,
    message: finalMsg,
    finishedAtMs: Date.now(),
  });
  ctx.store.appendLog(jobId, finalStatus === 'completed' ? 'INFO' : 'WARN', finalMsg);
  ctx.host.events.emit('ai-studio-updated');
}
