import { randomUUID } from 'node:crypto';
import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import {
  extractRowNumberFromItemId,
  formatTodayYmd,
  normalizeYmdDate,
  parseNonNegativeInt,
  type DirectoryRowSpec,
} from './directory-pipeline-helpers.js';
import type { CrawlRiskLedgerStore } from './crawl-risk-limits.js';
import { executeDirectoryBatchJobImpl } from './directory-batch-executor.js';
import type { PostExporterJobRunner } from './job-runner.js';
import {
  createAndStartPostBackfillJobImpl,
  type ActiveTableJobRuntime,
} from './post-backfill-executor.js';
import {
  DIRECTORY_COLUMN_KEYWORDS,
  detectPlatformFromCellOrUrl,
  matchHeaderColumnIndex,
} from './sheet-matcher.js';
import { readSheetHeaders, readSparseColumns } from '../../_shared/sheets-kit.js';
import { resolveTargetSheetTab } from './sheets-sink.js';
import type { PostExporterStore } from './store.js';
import {
  SKIPPED_TODAY_REASON,
  parseDateStartMs,
  resolveCrawlLimitPlan,
  type DirectoryBatchJobRequest,
  type ExportJobItemRecord,
  type ExportJobRecord,
  type JobRetryMeta,
  type PostBackfillJobRequest,
} from './types.js';

export interface TableAutomationRunnerOptions {
  readonly interTargetDelayMs?: number | ((platform: PostPlatform) => number);
  readonly tiktokWarmupSettleMs?: number;
  readonly workerNotRegisteredRetryMs?: number;
  readonly masterWriteMinIntervalMs?: number;
  readonly consecutiveFailuresToTrip?: number;
  readonly commitConcurrency?: number;
  readonly itemIdleTimeoutMs?: number;
  readonly itemMaxTotalTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly riskLedger?: CrawlRiskLedgerStore;
}

export class TableAutomationRunner {
  private readonly activeJobs = new Map<string, ActiveTableJobRuntime>();

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: PostExporterStore,
    private readonly jobRunner: PostExporterJobRunner,
    private readonly options: TableAutomationRunnerOptions = {},
  ) {
    this.jobRunner.registerExternalActiveProfileChecker((profileId) =>
      this.isProfileRunning(profileId),
    );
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

  async stopAll(reason = '插件卸载停止全部表格自动化任务'): Promise<void> {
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

  private resolveInterTargetDelayFn(): ((platform: PostPlatform) => number) | undefined {
    const configured = this.options.interTargetDelayMs;
    if (configured === undefined) return undefined;
    if (typeof configured === 'function') return configured;
    const fixed = Math.max(0, Math.trunc(configured));
    return () => fixed;
  }

  async retryFailedDirectoryBatchJob(sourceJobId: string): Promise<{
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
    const meta = this.store.getJobRetryMeta(sourceJobId);
    if (!meta || meta.kind !== 'directory-batch') {
      throw Error('该历史目录任务缺少可复用的重试元数据，请重新发起任务');
    }

    const onlyRowNumbers = new Set<number>();
    for (const item of retryableItems) {
      const mapped = meta.rowNumbersByItemId[item.id] ?? extractRowNumberFromItemId(item.id);
      if (mapped !== null && mapped >= 2) {
        onlyRowNumbers.add(mapped);
      }
    }
    if (onlyRowNumbers.size === 0) {
      throw Error('NO_FAILED_ITEMS');
    }

    const started = await this.createAndStartDirectoryBatchJob(meta.request, {
      onlyRowNumbers,
      ignoreSkipToday: true,
    });
    return {
      job: started.job,
      items: started.items,
      retriedCount: started.items.length,
      sourceJobId,
    };
  }

  async retryFailedPostBackfillJob(sourceJobId: string): Promise<{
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
    const meta = this.store.getJobRetryMeta(sourceJobId);
    if (!meta || meta.kind !== 'post-backfill') {
      throw Error('该历史回填任务缺少可复用的重试元数据，请重新发起任务');
    }

    const onlyRowNumbers = new Set<number>();
    for (const item of retryableItems) {
      const mapped = meta.rowNumbersByItemId[item.id] ?? extractRowNumberFromItemId(item.id);
      if (mapped !== null && mapped >= 2) {
        onlyRowNumbers.add(mapped);
      }
    }
    if (onlyRowNumbers.size === 0) {
      throw Error('NO_FAILED_ITEMS');
    }

    const started = await this.createAndStartPostBackfillJob(meta.request, {
      onlyRowNumbers,
    });
    return {
      job: started.job,
      items: started.items,
      retriedCount: started.items.length,
      sourceJobId,
    };
  }

  async createAndStartDirectoryBatchJob(
    req: DirectoryBatchJobRequest,
    internalOpts?: {
      readonly onlyRowNumbers?: ReadonlySet<number>;
      readonly ignoreSkipToday?: boolean;
    },
  ): Promise<{
    job: ExportJobRecord;
    items: ExportJobItemRecord[];
    matchedColumns: Readonly<Record<string, string | null>>;
    skippedTodayRows: number;
  }> {
    const masterSpreadsheetId = this.host.googleSheets.parseSpreadsheetId(req.spreadsheetUrlOrId);
    if (req.subSheetTemplateUrl && req.subSheetTemplateUrl.trim()) {
      this.host.googleSheets.parseSpreadsheetId(req.subSheetTemplateUrl.trim());
    }
    if (
      req.subSheetFolderUrl &&
      req.subSheetFolderUrl.trim() &&
      this.host.googleSheets.parseDriveFolderId
    ) {
      if (!this.host.googleSheets.parseDriveFolderId(req.subSheetFolderUrl.trim())) {
        throw Error('目标 Google Drive 文件夹链接或 ID 格式无效');
      }
    }
    const resolvedMaster = await resolveTargetSheetTab({
      host: this.host,
      spreadsheetUrlOrId: req.spreadsheetUrlOrId,
      ...(req.masterSheetName ? { legacySheetName: req.masterSheetName } : {}),
    });
    const masterSheetName = resolvedMaster.sheetName;

    const headers = await readSheetHeaders(this.host, masterSpreadsheetId, masterSheetName);
    if (headers.every((h) => h.length === 0)) {
      throw Error(`母表工作表「${masterSheetName}」第 1 行表头为空`);
    }

    const urlIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.targetUrlHeader,
      DIRECTORY_COLUMN_KEYWORDS.targetUrlHeader,
    );
    if (urlIdx < 0) {
      throw Error(
        `未在「${masterSheetName}」表头中匹配到目标链接列（预期包含：${req.columnMapping.targetUrlHeader}）`,
      );
    }

    const nameIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.targetNameHeader,
      DIRECTORY_COLUMN_KEYWORDS.targetNameHeader,
    );
    const platIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.platformHeader,
      DIRECTORY_COLUMN_KEYWORDS.platformHeader,
    );
    const subIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.subSheetLinkHeader,
      DIRECTORY_COLUMN_KEYWORDS.subSheetLinkHeader,
    );
    const lastDateIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.lastExportDateHeader,
      DIRECTORY_COLUMN_KEYWORDS.lastExportDateHeader,
    );
    const countIdx = matchHeaderColumnIndex(
      headers,
      req.columnMapping.postCountHeader,
      DIRECTORY_COLUMN_KEYWORDS.postCountHeader,
    );

    const onlyRows = internalOpts?.onlyRowNumbers;
    const minOnlyRow =
      onlyRows && onlyRows.size > 0 ? Math.max(2, Math.min(...onlyRows)) : undefined;
    const maxOnlyRow =
      onlyRows && onlyRows.size > 0 ? Math.max(2, Math.max(...onlyRows)) : undefined;
    const startRow = minOnlyRow ?? Math.max(2, req.rowRange?.startRow ?? 2);
    const endRow = maxOnlyRow ?? req.rowRange?.endRow;

    const sparse = await readSparseColumns({
      host: this.host,
      spreadsheetId: masterSpreadsheetId,
      sheetTitle: masterSheetName,
      columns: [urlIdx, nameIdx, platIdx, subIdx, lastDateIdx, countIdx].filter((c) => c >= 0),
      formulaColumns: [urlIdx, subIdx].filter((c) => c >= 0),
      startRow,
      ...(endRow ? { endRow } : {}),
      maxSheetRowCount: resolvedMaster.rowCount,
      maxSheetColumnCount: resolvedMaster.columnCount,
    });

    const now = this.options.nowMs ? this.options.nowMs() : Date.now();
    const todayYmd = formatTodayYmd(now);
    const shouldSkipToday = Boolean(req.skipExportedToday) && !internalOpts?.ignoreSkipToday;
    const explicitLimitRequested = req.limitMode !== undefined || req.recentDays !== undefined;
    const limitPlan = resolveCrawlLimitPlan({
      limitMode: req.limitMode,
      recentDays: req.recentDays,
      maxCount: req.maxCountPerTarget,
      dateFrom: req.dateFrom,
      dateTo: req.dateTo,
      nowMs: now,
    });
    const jobId = `dir_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    const rowSpecs: DirectoryRowSpec[] = [];
    const items: ExportJobItemRecord[] = [];
    const rowNumbersByItemId: Record<string, number> = {};
    let skippedTodayRows = 0;
    let initialFailedTargets = 0;

    for (let rowNum = startRow; rowNum <= sparse.lastRow; rowNum += 1) {
      if (onlyRows && !onlyRows.has(rowNum)) continue;
      const targetUrl = sparse.getUrl(rowNum, urlIdx);
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) continue;

      const platformCell = platIdx >= 0 ? sparse.getFormatted(rowNum, platIdx) : '';
      const platform = detectPlatformFromCellOrUrl(platformCell, targetUrl, req.defaultPlatform);
      const rawName = nameIdx >= 0 ? sparse.getFormatted(rowNum, nameIdx).trim() : '';
      const targetName = rawName || `row_${rowNum}`;
      const subSheetCell = subIdx >= 0 ? sparse.getUrl(rowNum, subIdx) : '';
      const rowDateCell =
        lastDateIdx >= 0 ? normalizeYmdDate(sparse.getFormatted(rowNum, lastDateIdx)) : null;
      const existingPostCount =
        countIdx >= 0 ? parseNonNegativeInt(sparse.getFormatted(rowNum, countIdx)) : 0;

      const itemId = `${jobId}_row_${rowNum}`;
      rowNumbersByItemId[itemId] = rowNum;

      if (shouldSkipToday && rowDateCell === todayYmd) {
        skippedTodayRows += 1;
        items.push({
          id: itemId,
          jobId,
          targetUrl,
          status: 'skipped',
          assignedProfileId: null,
          extractedCount: 0,
          errorMessage: SKIPPED_TODAY_REASON,
          updatedAtMs: now,
        });
        continue;
      }

      const adapter = this.jobRunner.getAdapter(platform);
      const modeUnsupported =
        adapter.supportedModes && !adapter.supportedModes.includes(req.targetKind);
      const itemError = !adapter.enabled
        ? `${platform} 导出适配器未启用`
        : modeUnsupported
          ? `${platform} 不支持「${req.targetKind}」模式`
          : null;
      if (itemError) {
        initialFailedTargets += 1;
      }

      rowSpecs.push({
        itemId,
        sheetRowNumber: rowNum,
        platform,
        targetUrl,
        targetName,
        subSheetCell,
        rowDateFromMs: explicitLimitRequested
          ? limitPlan.dateFromMs
          : req.useLastExportDateAsStart && rowDateCell
            ? parseDateStartMs(rowDateCell)
            : limitPlan.dateFromMs,
        existingPostCount,
      });

      items.push({
        id: itemId,
        jobId,
        targetUrl,
        status: itemError ? 'failed' : 'pending',
        assignedProfileId: null,
        extractedCount: 0,
        errorMessage: itemError,
        updatedAtMs: now,
      });
    }

    if (items.length === 0) {
      throw Error(`在「${masterSheetName}」选定行范围内未找到有效的目标 URL`);
    }

    const uniquePlatforms = [...new Set(rowSpecs.map((s) => s.platform))];
    const resolvedJobPlatform =
      uniquePlatforms.length === 1 && uniquePlatforms[0] ? uniquePlatforms[0] : req.defaultPlatform;
    const allSkippedToday = rowSpecs.length === 0 && skippedTodayRows > 0;
    const unitLabel = req.targetKind === 'group' ? '小组' : '专页';

    const job: ExportJobRecord = {
      id: jobId,
      platform: resolvedJobPlatform,
      mode: req.targetKind,
      urls: items.map((it) => it.targetUrl),
      dateFrom: limitPlan.dateFrom,
      dateTo: limitPlan.dateTo,
      limitMode: limitPlan.limitMode,
      recentDays: limitPlan.recentDays,
      maxCount: limitPlan.maxCount,
      minLikes: req.minLikes,
      onlyReels: req.onlyReels,
      duplicatePolicy: req.duplicatePolicy ?? 'update_metrics',
      taskKind: 'directory-batch',
      profileIds: [...req.profileIds],
      enrich: req.enrich,
      presetId: req.presetId,
      customColumns: req.customColumns ?? null,
      sheets: {
        spreadsheetUrlOrId: req.spreadsheetUrlOrId,
        sheetName: masterSheetName,
      },
      status: allSkippedToday ? 'completed' : 'queued',
      totalTargets: items.length,
      completedTargets: allSkippedToday ? items.length : 0,
      writtenTargets: 0,
      skippedTargets: skippedTodayRows,
      failedTargets: initialFailedTargets,
      extractedPosts: 0,
      enrichedPosts: 0,
      appendedPosts: 0,
      updatedPosts: 0,
      skippedPosts: 0,
      warningCount: 0,
      stageSummary: allSkippedToday
        ? `全部 ${skippedTodayRows} 个${unitLabel}今日已导出，已自动跳过`
        : skippedTodayRows > 0
          ? `准备中 · 跳过今日已导 ${skippedTodayRows} 行`
          : '准备中 · 等待载体调度',
      lastError: null,
      createdAtMs: now,
      updatedAtMs: now,
      finishedAtMs: allSkippedToday ? now : null,
    };

    const retryMeta: JobRetryMeta = {
      kind: 'directory-batch',
      request: req,
      rowNumbersByItemId,
    };
    this.store.createJob(job, items, retryMeta);
    this.host.events.emit('post-exporter-updated');

    if (!allSkippedToday) {
      void this.executeDirectoryBatchJob({
        jobId,
        req,
        masterSpreadsheetId,
        masterSheetName,
        subColIdx: subIdx,
        lastDateColIdx: lastDateIdx,
        countColIdx: countIdx,
        rowSpecs,
        skippedTodayRows,
        todayYmd,
      }).catch((err) => {
        this.handleUnhandledJobError(jobId, 'DIRECTORY_BATCH_JOB_UNHANDLED', err);
      });
    }

    return {
      job: this.store.getJob(jobId) ?? job,
      items: this.store.listJobItems(jobId),
      matchedColumns: {
        targetUrl: headers[urlIdx] ?? null,
        targetName: nameIdx >= 0 ? (headers[nameIdx] ?? null) : null,
        platform: platIdx >= 0 ? (headers[platIdx] ?? null) : null,
        subSheetLink: subIdx >= 0 ? (headers[subIdx] ?? null) : null,
        lastExportDate: lastDateIdx >= 0 ? (headers[lastDateIdx] ?? null) : null,
        postCount: countIdx >= 0 ? (headers[countIdx] ?? null) : null,
      },
      skippedTodayRows,
    };
  }

  private async executeDirectoryBatchJob(params: {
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
  }): Promise<void> {
    const riskLedger = this.options.riskLedger ?? this.jobRunner.getRiskLedger();
    await executeDirectoryBatchJobImpl(
      {
        host: this.host,
        store: this.store,
        jobRunner: this.jobRunner,
        activeJobs: this.activeJobs,
        isProfileRunningInTable: (profileId) => this.isProfileRunning(profileId),
        getNowMs: () => (this.options.nowMs ? this.options.nowMs() : Date.now()),
        getInterTargetDelayFn: () => this.resolveInterTargetDelayFn(),
        ...(this.options.tiktokWarmupSettleMs !== undefined
          ? { tiktokWarmupSettleMs: this.options.tiktokWarmupSettleMs }
          : {}),
        ...(this.options.workerNotRegisteredRetryMs !== undefined
          ? { workerNotRegisteredRetryMs: this.options.workerNotRegisteredRetryMs }
          : {}),
        masterWriteMinIntervalMs: this.options.masterWriteMinIntervalMs ?? 1_100,
        consecutiveFailuresToTrip: Math.max(1, this.options.consecutiveFailuresToTrip ?? 3),
        commitConcurrency: Math.max(1, this.options.commitConcurrency ?? 1),
        ...(this.options.itemIdleTimeoutMs !== undefined
          ? { itemIdleTimeoutMs: this.options.itemIdleTimeoutMs }
          : {}),
        ...(this.options.itemMaxTotalTimeoutMs !== undefined
          ? { itemMaxTotalTimeoutMs: this.options.itemMaxTotalTimeoutMs }
          : {}),
        ...(riskLedger ? { riskLedger } : {}),
      },
      params,
    );
  }

  async createAndStartPostBackfillJob(
    req: PostBackfillJobRequest,
    internalOpts?: { readonly onlyRowNumbers?: ReadonlySet<number> },
  ): Promise<{
    job: ExportJobRecord;
    items: ExportJobItemRecord[];
    skippedPreFilledRows: number;
  }> {
    return createAndStartPostBackfillJobImpl(
      {
        host: this.host,
        store: this.store,
        jobRunner: this.jobRunner,
        activeJobs: this.activeJobs,
        isProfileRunningInTable: (profileId) => this.isProfileRunning(profileId),
        getNowMs: () => (this.options.nowMs ? this.options.nowMs() : Date.now()),
        getInterTargetDelayFn: () => this.resolveInterTargetDelayFn(),
        ...(this.options.tiktokWarmupSettleMs !== undefined
          ? { tiktokWarmupSettleMs: this.options.tiktokWarmupSettleMs }
          : {}),
        ...(this.options.workerNotRegisteredRetryMs !== undefined
          ? { workerNotRegisteredRetryMs: this.options.workerNotRegisteredRetryMs }
          : {}),
        consecutiveFailuresToTrip: Math.max(1, this.options.consecutiveFailuresToTrip ?? 3),
        handleUnhandledJobError: (jobId, logCode, err) => {
          this.handleUnhandledJobError(jobId, logCode, err);
        },
      },
      req,
      internalOpts,
    );
  }

  private handleUnhandledJobError(jobId: string, logCode: string, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.host.log('ERROR', logCode, {
      reason,
      data: { jobId },
    });
    const current = this.store.getJob(jobId);
    if (current && (current.status === 'queued' || current.status === 'running')) {
      this.store.updateJob(jobId, {
        status: 'failed',
        stageSummary: `任务异常: ${reason}`,
        lastError: reason,
        finishedAtMs: Date.now(),
      });
      this.host.events.emit('post-exporter-updated');
    }
  }
}
