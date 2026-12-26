import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import { resolveWarningsForPost, runEnrichmentPipeline } from './enrichment-pipeline.js';
import { parseSubSheetCellRef, sanitizeSheetTabTitle } from './sheet-matcher.js';
import {
  findExistingRowNumber,
  loadSubSheetExistingRowIndex,
  writePostsToSubSheetSmart,
  type SubSheetExistingIndex,
} from './sheets-sink.js';
import type { PostExporterStore } from './store.js';
import type {
  DirectoryBatchJobRequest,
  DuplicateRowPolicy,
  ExportEnrichOptions,
  ExportJobStatus,
  ExportPreset,
  PostBackfillJobRequest,
} from './types.js';

export interface DirectoryRowSpec {
  readonly itemId: string;
  readonly sheetRowNumber: number;
  readonly platform: PostPlatform;
  readonly targetUrl: string;
  readonly targetName: string;
  readonly subSheetCell: string;
  readonly rowDateFromMs: number | null;
  readonly existingPostCount: number;
}

export interface BackfillRowSpec {
  readonly itemId: string;
  readonly sheetRowNumber: number;
  readonly platform: PostPlatform;
  readonly targetUrl: string;
  readonly existingByCol: Readonly<Record<number, string>>;
}

export interface ResolvedBinding {
  readonly fieldKey: PostBackfillJobRequest['bindings'][number]['fieldKey'];
  readonly colIndex: number;
}

export interface MasterCellUpdate {
  readonly rowNumber: number;
  readonly colIndex: number;
  readonly value: string;
}

export function normalizeYmdDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

export function formatTodayYmd(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const y = String(d.getFullYear());
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}`;
}

export function parseNonNegativeInt(raw: string): number {
  const cleaned = raw.replace(/,/g, '').trim();
  const num = Number.parseInt(cleaned, 10);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export function extractRowNumberFromItemId(itemId: string): number | null {
  const m = /_row_(\d+)$/.exec(itemId.trim());
  if (!m || !m[1]) return null;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isFinite(parsed) && parsed >= 2 ? parsed : null;
}

export function formatLiveStageSummary(params: {
  readonly writtenTargets: number;
  readonly activeTargets: number;
  readonly skippedTodayTargets: number;
  readonly queuedCommits: number;
  readonly inFlightCommits: number;
  readonly activeDetail?: string | null;
  readonly unitLabel?: string;
}): string {
  const unit = params.unitLabel ?? '专页';
  const parts: string[] = [`已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`];
  if (params.activeDetail) {
    parts.push(params.activeDetail);
  } else if (params.queuedCommits > 0 || params.inFlightCommits > 0) {
    const pendingTotal = params.queuedCommits + params.inFlightCommits;
    parts.push(`后台增强/落表 ${pendingTotal} 队列中`);
  }
  if (params.skippedTodayTargets > 0) {
    parts.push(`跳过今日已导 ${params.skippedTodayTargets}`);
  }
  return parts.join(' · ');
}

export function formatCompletionBillSummary(params: {
  readonly status: ExportJobStatus;
  readonly writtenTargets: number;
  readonly activeTargets: number;
  readonly appendedPosts: number;
  readonly updatedPosts: number;
  readonly skippedPosts: number;
  readonly skippedTodayTargets: number;
  readonly skippedOtherTargets?: number;
  readonly failedTargets: number;
  readonly unitLabel?: string;
}): string {
  const unit = params.unitLabel ?? '专页';
  const prefix =
    params.status === 'completed'
      ? `已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`
      : params.status === 'stopped'
        ? `已停止 · 已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`
        : params.status === 'verification_required'
          ? `触发安全验证 · 已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`
          : params.status === 'login_required'
            ? `需要登录 · 已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`
            : `失败 · 已落表 ${params.writtenTargets}/${params.activeTargets} ${unit}`;

  const billParts: string[] = [
    `新增 ${params.appendedPosts}`,
    `刷新 ${params.updatedPosts}`,
    `跳过 ${params.skippedPosts}`,
  ];
  if (params.failedTargets > 0) {
    billParts.push(`失败 ${params.failedTargets}`);
  }
  if (params.skippedTodayTargets > 0) {
    billParts.push(`今日已导跳过 ${params.skippedTodayTargets}`);
  }
  if ((params.skippedOtherTargets ?? 0) > 0) {
    billParts.push(`未完成跳过 ${params.skippedOtherTargets}`);
  }
  return `${prefix} · ${billParts.join(' / ')}`;
}

export function formatQuickExportStageSummary(params: {
  readonly status: ExportJobStatus;
  readonly succeededTargets: number;
  readonly totalTargets: number;
  readonly extractedPosts: number;
  readonly failedTargets: number;
  readonly skippedTargets: number;
}): string {
  const statusPrefix =
    params.status === 'verification_required'
      ? '触发安全验证 · '
      : params.status === 'login_required'
        ? '需要登录 · '
        : params.status === 'stopped'
          ? '已停止 · '
          : '';
  const safeSucceeded = Math.max(0, params.succeededTargets);
  return `${statusPrefix}已采集 ${safeSucceeded}/${params.totalTargets} 目标 · 共 ${params.extractedPosts} 贴${params.failedTargets > 0 ? ` · 失败 ${params.failedTargets}` : ''}${params.skippedTargets > 0 ? ` · 跳过 ${params.skippedTargets}` : ''}`;
}

/**
 * Serializes and throttles master-sheet cell writebacks so concurrent per-page commits
 * respect Google Sheets' 60 writes/min quota without race conditions, while flushing
 * immediately when the minimum interval has elapsed.
 */
export class SerializedMasterSheetUpdater {
  private readonly pendingByCell = new Map<string, MasterCellUpdate>();
  private readonly waiters: Array<{
    readonly resolve: () => void;
    readonly reject: (err: unknown) => void;
  }> = [];
  private lastFlushAtMs = 0;
  private flushChain: Promise<void> = Promise.resolve();
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private immediateFlushRequested = false;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly spreadsheetId: string,
    private readonly sheetName: string,
    private readonly minIntervalMs: number = 1_100,
  ) {}

  enqueueAndWait(updates: readonly MasterCellUpdate[]): Promise<void> {
    if (updates.length === 0) return Promise.resolve();
    if (typeof this.host.googleSheets.batchUpdateCells !== 'function') {
      return Promise.resolve();
    }
    for (const u of updates) {
      this.pendingByCell.set(`${u.rowNumber}:${u.colIndex}`, u);
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.scheduleFlush(false);
    });
  }

  async flush(): Promise<void> {
    this.immediateFlushRequested = true;
    try {
      while (this.flushing || this.pendingByCell.size > 0 || this.scheduledTimer !== null) {
        if (this.scheduledTimer) {
          clearTimeout(this.scheduledTimer);
          this.scheduledTimer = null;
        }
        if (!this.flushing && this.pendingByCell.size > 0) {
          this.scheduleFlush(true);
        }
        await this.flushChain;
      }
    } finally {
      this.immediateFlushRequested = false;
    }
  }

  private scheduleFlush(immediate: boolean): void {
    if (this.flushing) return;
    if (this.scheduledTimer) {
      if (!immediate && !this.immediateFlushRequested) return;
      clearTimeout(this.scheduledTimer);
      this.scheduledTimer = null;
    }
    const elapsed = Date.now() - this.lastFlushAtMs;
    const waitMs =
      immediate ||
      this.immediateFlushRequested ||
      this.lastFlushAtMs === 0 ||
      this.minIntervalMs <= 0
        ? 0
        : Math.max(0, this.minIntervalMs - elapsed);

    if (waitMs <= 0) {
      this.triggerDrain();
      return;
    }
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      this.triggerDrain();
    }, waitMs);
  }

  private triggerDrain(): void {
    if (this.flushing || this.pendingByCell.size === 0) return;
    this.flushing = true;
    const batch = [...this.pendingByCell.values()];
    const batchWaiters = this.waiters.splice(0, this.waiters.length);
    this.pendingByCell.clear();

    this.flushChain = this.flushChain
      .then(async () => {
        try {
          await this.host.googleSheets.batchUpdateCells(this.spreadsheetId, this.sheetName, batch);
          this.lastFlushAtMs = Date.now();
          for (const w of batchWaiters) w.resolve();
        } catch (err) {
          this.lastFlushAtMs = Date.now();
          for (const w of batchWaiters) w.reject(err);
        } finally {
          this.flushing = false;
          if (this.pendingByCell.size > 0) {
            this.scheduleFlush(this.immediateFlushRequested);
          }
        }
      })
      .catch(() => {
        this.flushing = false;
      });
  }
}

/**
 * Bounded async commit queue with backpressure so crawler workers stream finished pages
 * straight into enrichment + Google Sheets commit while keeping memory bounded and
 * honoring graceful stop / in-flight write completion.
 */
export class BoundedAsyncCommitQueue<Task> {
  private readonly pending: Task[] = [];
  private readonly spaceWaiters: Array<() => void> = [];
  private readonly drainWaiters: Array<() => void> = [];
  private activeCount = 0;
  private closed = false;

  constructor(
    private readonly opts: {
      readonly maxPending: number;
      readonly concurrency: number;
      readonly worker: (task: Task) => Promise<void>;
      readonly onDroppedAborted?: (task: Task) => void;
    },
  ) {}

  getQueuedCount(): number {
    return this.pending.length;
  }

  getInFlightCount(): number {
    return this.activeCount;
  }

  async enqueue(task: Task, signal: AbortSignal): Promise<boolean> {
    while (this.pending.length >= this.opts.maxPending && !this.closed && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.spaceWaiters.indexOf(wake);
          if (idx >= 0) this.spaceWaiters.splice(idx, 1);
          wake();
        };
        this.spaceWaiters.push(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (this.closed || signal.aborted) {
      this.opts.onDroppedAborted?.(task);
      return false;
    }
    this.pending.push(task);
    this.pump();
    return true;
  }

  async closeAndDrain(abortPending: boolean): Promise<void> {
    this.closed = true;
    this.wakeSpaceWaiters();
    if (abortPending && this.pending.length > 0) {
      const dropped = this.pending.splice(0, this.pending.length);
      for (const task of dropped) {
        this.opts.onDroppedAborted?.(task);
      }
    }
    if (this.pending.length === 0 && this.activeCount === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
      this.pump();
    });
  }

  private wakeSpaceWaiters(): void {
    while (this.spaceWaiters.length > 0) {
      const wake = this.spaceWaiters.shift();
      wake?.();
    }
  }

  private checkDrained(): void {
    if (this.closed && this.pending.length === 0 && this.activeCount === 0) {
      while (this.drainWaiters.length > 0) {
        const resolve = this.drainWaiters.shift();
        resolve?.();
      }
    }
  }

  private pump(): void {
    while (this.activeCount < this.opts.concurrency && this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next) break;
      this.wakeSpaceWaiters();
      this.activeCount += 1;
      void this.opts
        .worker(next)
        .catch(() => {
          // Worker handles its own error reporting
        })
        .finally(() => {
          this.activeCount -= 1;
          this.pump();
          this.checkDrained();
        });
    }
    this.checkDrained();
  }
}

export interface DirectoryTargetCommitResult {
  readonly status: 'committed' | 'aborted' | 'skipped_no_subsheet' | 'failed';
  readonly enrichedCount: number;
  readonly appendedCount: number;
  readonly updatedCount: number;
  readonly skippedDuplicateCount: number;
  readonly warningCount: number;
  readonly errorMessage: string | null;
}

export async function commitDirectoryTarget(params: {
  readonly host: PluginHostSdk;
  readonly store: PostExporterStore;
  readonly jobId: string;
  readonly req: DirectoryBatchJobRequest;
  readonly spec: DirectoryRowSpec;
  readonly posts: readonly UnifiedPostRecord[];
  readonly effectivePreset: ExportPreset;
  readonly effectiveEnrich: ExportEnrichOptions;
  readonly needsEnrichment: boolean;
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly archiveSpreadsheetId: string;
  readonly templateSpreadsheetId: string | null;
  readonly targetFolderId: string | null;
  readonly subColIdx: number;
  readonly lastDateColIdx: number;
  readonly countColIdx: number;
  readonly todayYmd: string;
  readonly masterUpdater: SerializedMasterSheetUpdater;
  readonly resolveEnrichProfiles: () => Promise<{
    readonly enrichProfileId?: string;
    readonly ocrProfileId?: string;
    readonly audioProfileId?: string;
  }>;
  readonly signal: AbortSignal;
  readonly onStageDetail?: (detail: string) => void;
}): Promise<DirectoryTargetCommitResult> {
  const {
    host,
    store,
    jobId,
    req,
    spec,
    posts,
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
    signal,
    onStageDetail,
  } = params;

  if (signal.aborted) {
    return {
      status: 'aborted',
      enrichedCount: 0,
      appendedCount: 0,
      updatedCount: 0,
      skippedDuplicateCount: 0,
      warningCount: 0,
      errorMessage: null,
    };
  }

  if (!spec.subSheetCell.trim() && !req.autoCreateSubSheet) {
    return {
      status: 'skipped_no_subsheet',
      enrichedCount: 0,
      appendedCount: 0,
      updatedCount: 0,
      skippedDuplicateCount: 0,
      warningCount: 1,
      errorMessage: null,
    };
  }

  let warningCount = 0;
  let enrichedCount = 0;
  let preloadedIndex: SubSheetExistingIndex | null | undefined;

  // 1. Preload existing sub-sheet index so duplicate rows skip expensive enrichment unless overwrite_all
  if (spec.subSheetCell.trim()) {
    try {
      const ref = parseSubSheetCellRef({
        cellValue: spec.subSheetCell,
        defaultSpreadsheetId: archiveSpreadsheetId,
        fallbackTabName: spec.targetName,
        extractSpreadsheetId: (raw) => host.googleSheets.parseSpreadsheetId(raw),
      });
      preloadedIndex = await loadSubSheetExistingRowIndex({
        host,
        spreadsheetId: ref.spreadsheetId,
        gid: ref.gid,
        sheetNameHint: ref.sheetNameHint ?? spec.targetName,
        fallbackToFirstTab: ref.spreadsheetId !== archiveSpreadsheetId,
      });
    } catch {
      preloadedIndex = undefined;
    }
  }

  if (signal.aborted) {
    return {
      status: 'aborted',
      enrichedCount: 0,
      appendedCount: 0,
      updatedCount: 0,
      skippedDuplicateCount: 0,
      warningCount,
      errorMessage: null,
    };
  }

  // 2. Per-target enrichment (only new posts unless overwrite_all)
  const postByKey = new Map<string, UnifiedPostRecord>();
  for (const post of posts) {
    postByKey.set(`${post.platform}:${post.postId}`, post);
  }

  const postsForEnrichment: UnifiedPostRecord[] = [];
  if (needsEnrichment && posts.length > 0) {
    const seenKeys = new Set<string>();
    for (const post of posts) {
      if (
        duplicatePolicy !== 'overwrite_all' &&
        preloadedIndex &&
        findExistingRowNumber(preloadedIndex, post) !== null
      ) {
        continue;
      }
      const key = `${post.platform}:${post.postId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      postsForEnrichment.push(postByKey.get(key) ?? post);
    }
  }

  if (needsEnrichment && postsForEnrichment.length > 0 && !signal.aborted) {
    onStageDetail?.(`正在增强 ${spec.targetName} (${postsForEnrichment.length} 贴)`);
    const profiles = await resolveEnrichProfiles();
    const enriched = await runEnrichmentPipeline({
      host,
      posts: postsForEnrichment,
      options: effectiveEnrich,
      ...(profiles.enrichProfileId ? { profileId: profiles.enrichProfileId } : {}),
      ...(profiles.ocrProfileId ? { ocrProfileId: profiles.ocrProfileId } : {}),
      ...(profiles.audioProfileId ? { audioProfileId: profiles.audioProfileId } : {}),
      signal,
      onStageProgress: (stageLabel, partialPosts, partialWarnings) => {
        for (const p of partialPosts) {
          postByKey.set(`${p.platform}:${p.postId}`, p);
          store.upsertPost(
            p,
            jobId,
            partialWarnings.filter((w) => w.includes(p.postId)),
          );
        }
        onStageDetail?.(`${spec.targetName}: ${stageLabel}`);
        host.log('INFO', 'ENRICH_STAGE', {
          reason: `[${jobId}] ${spec.targetName} ${stageLabel}`,
        });
      },
    });
    warningCount += enriched.warnings.length;
    enrichedCount = enriched.enrichedCount;
    for (const p of enriched.posts) {
      postByKey.set(`${p.platform}:${p.postId}`, p);
      store.upsertPost(p, jobId, resolveWarningsForPost(enriched, p.postId));
    }
  }

  if (signal.aborted) {
    return {
      status: 'aborted',
      enrichedCount,
      appendedCount: 0,
      updatedCount: 0,
      skippedDuplicateCount: 0,
      warningCount,
      errorMessage: null,
    };
  }

  // 3. Atomic sub-sheet write + serialized master-sheet metadata writeback
  const latestPosts = posts.map((p) => postByKey.get(`${p.platform}:${p.postId}`) ?? p);
  onStageDetail?.(`正在写入子表 ${spec.targetName}`);

  try {
    let writtenSubSheetUrl = '';
    let appendedCount = 0;
    let updatedCount = 0;
    let skippedDuplicateCount = 0;

    if (!spec.subSheetCell.trim() && host.googleSheets.createSpreadsheet) {
      const created = await host.googleSheets.createSpreadsheet({
        title: sanitizeSheetTabTitle(spec.targetName),
        ...(templateSpreadsheetId ? { templateSpreadsheetId } : {}),
        ...(targetFolderId ? { folderId: targetFolderId } : {}),
        ...(!templateSpreadsheetId
          ? {
              firstSheetName: '贴文库',
              headers: effectivePreset.columns.map((col) => col.header),
            }
          : {}),
      });
      const summary = await writePostsToSubSheetSmart({
        host,
        posts: latestPosts,
        preset: effectivePreset,
        spreadsheetId: created.spreadsheetId,
        sheetIdHint: created.firstSheetId,
        sheetNameHint: created.firstSheetName,
        duplicatePolicy,
      });
      writtenSubSheetUrl = created.spreadsheetUrl;
      appendedCount = summary.appendedCount;
      updatedCount = summary.updatedCount;
      skippedDuplicateCount = summary.skippedDuplicateCount;
    } else {
      const ref = parseSubSheetCellRef({
        cellValue: spec.subSheetCell,
        defaultSpreadsheetId: archiveSpreadsheetId,
        fallbackTabName: spec.targetName,
        extractSpreadsheetId: (raw) => host.googleSheets.parseSpreadsheetId(raw),
      });
      const summary = await writePostsToSubSheetSmart({
        host,
        posts: latestPosts,
        preset: effectivePreset,
        spreadsheetId: ref.spreadsheetId,
        sheetIdHint: ref.gid,
        sheetNameHint: ref.sheetNameHint ?? spec.targetName,
        fallbackToFirstTab: ref.spreadsheetId !== archiveSpreadsheetId,
        duplicatePolicy,
        ...(preloadedIndex !== undefined ? { preloadedIndex } : {}),
      });
      writtenSubSheetUrl = summary.subSheetUrl;
      appendedCount = summary.appendedCount;
      updatedCount = summary.updatedCount;
      skippedDuplicateCount = summary.skippedDuplicateCount;
    }

    if (req.writeBackMasterMeta) {
      const rowUpdates: MasterCellUpdate[] = [];
      if (subColIdx >= 0 && !spec.subSheetCell.trim() && writtenSubSheetUrl) {
        rowUpdates.push({
          rowNumber: spec.sheetRowNumber,
          colIndex: subColIdx,
          value: writtenSubSheetUrl,
        });
      }
      if (lastDateColIdx >= 0) {
        rowUpdates.push({
          rowNumber: spec.sheetRowNumber,
          colIndex: lastDateColIdx,
          value: todayYmd,
        });
      }
      if (countColIdx >= 0) {
        rowUpdates.push({
          rowNumber: spec.sheetRowNumber,
          colIndex: countColIdx,
          value: String(spec.existingPostCount + appendedCount),
        });
      }
      if (rowUpdates.length > 0) {
        await masterUpdater.enqueueAndWait(rowUpdates);
      }
    }

    return {
      status: 'committed',
      enrichedCount,
      appendedCount,
      updatedCount,
      skippedDuplicateCount,
      warningCount,
      errorMessage: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'failed',
      enrichedCount,
      appendedCount: 0,
      updatedCount: 0,
      skippedDuplicateCount: 0,
      warningCount: warningCount + 1,
      errorMessage: `子表写入异常 (${spec.targetName}): ${msg}`,
    };
  }
}
