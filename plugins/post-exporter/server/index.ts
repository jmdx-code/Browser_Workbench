import { defineWorkbenchPlugin, PostPlatformSchema } from '../../../src/shared/plugin-sdk.js';
import {
  formatPostsAsJson,
  formatPostsAsTsv,
  formatPostsAsUtf8BomCsv,
} from './export-formatter.js';
import { CrawlRiskLedgerStore } from './crawl-risk-limits.js';
import { PostExporterJobRunner } from './job-runner.js';
import { registerLibraryRoutes } from './library-routes.js';
import { createProductionBackfillProviders } from './library-backfill-prod-providers.js';
import { PostLibraryBackfillService } from './library-backfill-service.js';
import { PostLibraryBackfillStore } from './library-backfill-store.js';
import { PostLibraryEnrichmentCacheStore } from './library-enrichment-cache.js';
import { PostLibraryGroupImportService } from './library-group-import-service.js';
import { PostLibraryGroupImportStore } from './library-group-import-store.js';
import { PostLibraryGroupsStore } from './library-groups-store.js';
import { PostLibraryStageABOrchestrator } from './library-stage-ab-orchestrator.js';
import { PostLibraryStore } from './library-store.js';
import { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import { LibraryThumbProxy } from './library-thumb-proxy.js';
import { Stage2ASandboxGuard } from './library-write-sandbox.js';
import { PostLibraryWriteService } from './library-write-service.js';
import { PostLibraryWriteStore } from './library-write-store.js';
import { registerSocialServiceDrivers } from './service-drivers.js';
import { inspectSpreadsheetHeaders, writePostsToGoogleSheet } from './sheets-sink.js';
import { PostExporterStore } from './store.js';
import { TableAutomationRunner } from './table-automation-runner.js';
import {
  CreateExportJobRequestSchema,
  DeleteWorkflowPresetRequestSchema,
  DirectoryBatchJobRequestSchema,
  ExportQueryInputSchema,
  InspectSheetRequestSchema,
  PostBackfillJobRequestSchema,
  STANDARD_17_COLUMNS,
  STANDARD_17_PRESET_ID,
  SaveCarrierRulesRequestSchema,
  SaveExportPresetRequestSchema,
  SaveWorkflowPresetRequestSchema,
  SheetsWriteRequestSchema,
} from './types.js';
import { z } from 'zod';

const JobActionBodySchema = z
  .object({
    jobId: z.string().trim().min(1),
  })
  .strict();

const DiscoverAiStudioModelsBodySchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
  })
  .strict();

const FALLBACK_AI_STUDIO_MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
];

export default defineWorkbenchPlugin({
  async activate(host) {
    const db = host.storage.openSqlite('plugin.sqlite');
    const store = new PostExporterStore(db);
    const enrichmentCache = new PostLibraryEnrichmentCacheStore(db);
    enrichmentCache.clearExpired();
    const riskLedger = new CrawlRiskLedgerStore(db);
    const libraryStore = new PostLibraryStore(db, { dataDir: host.dataDir });
    const writeStore = new PostLibraryWriteStore(db);
    const backfillStore = new PostLibraryBackfillStore(db);
    const groupsStore = new PostLibraryGroupsStore(db);
    const groupImportStore = new PostLibraryGroupImportStore(db);
    writeStore.recoverInterruptedBatches();
    groupImportStore.recoverInterruptedGroupJobs(writeStore);
    store.markStaleRunningJobsStopped();

    const runner = new PostExporterJobRunner(host, store, undefined, { riskLedger });
    const tableRunner = new TableAutomationRunner(host, store, runner, { riskLedger });
    const libraryMetrics = new LibraryRequestMetricsTracker();
    const librarySync = new PostLibrarySyncService(host, libraryStore, libraryMetrics);
    const sandboxGuard = new Stage2ASandboxGuard(host.dataDir);
    let backfillServiceRef: PostLibraryBackfillService | null = null;
    const stageABOrchestrator = new PostLibraryStageABOrchestrator({
      rawHost: host,
      libraryStore,
      sandbox: sandboxGuard,
      getBackfillService: () => backfillServiceRef,
      defaultServiceOptions: {
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
      },
    });
    const writeService = new PostLibraryWriteService(
      host,
      libraryStore,
      writeStore,
      sandboxGuard,
      librarySync,
      libraryMetrics,
      runner,
      {
        onStageAAfterLocksReleased: (ctx) =>
          stageABOrchestrator.handleStageACompletedAfterLocksReleased(ctx),
      },
    );
    const prodBackfillProviders = createProductionBackfillProviders({
      host,
      cacheStore: enrichmentCache,
    });
    const backfillService = new PostLibraryBackfillService(
      host,
      libraryStore,
      writeStore,
      backfillStore,
      sandboxGuard,
      libraryMetrics,
      writeService.getQuotaScheduler(),
      { providers: prodBackfillProviders },
    );
    backfillServiceRef = backfillService;
    const groupImportService = new PostLibraryGroupImportService(
      host,
      libraryStore,
      writeStore,
      groupsStore,
      groupImportStore,
      sandboxGuard,
      writeService,
    );
    const thumbProxy = new LibraryThumbProxy(host.dataDir, libraryMetrics);
    host.signal.addEventListener(
      'abort',
      () => {
        librarySync.stopBatchIndexPages();
      },
      { once: true },
    );

    interface RuntimeLogEntry {
      readonly atMs: number;
      readonly level: 'INFO' | 'WARN' | 'ERROR';
      readonly event: string;
      readonly message: string;
    }
    const recentLogs: RuntimeLogEntry[] = [];
    const addLog = (level: 'INFO' | 'WARN' | 'ERROR', event: string, message: string): void => {
      recentLogs.push({ atMs: Date.now(), level, event, message });
      if (recentLogs.length > 100) {
        recentLogs.splice(0, recentLogs.length - 100);
      }
      host.log(level, event, { reason: message });
    };

    registerSocialServiceDrivers(host, addLog);

    host.execution.setParticipant({
      isProfileRunning: (profileId) =>
        runner.isProfileRunning(profileId) || tableRunner.isProfileRunning(profileId),
      hasActiveExecution: () =>
        runner.hasActiveExecution() ||
        tableRunner.hasActiveExecution() ||
        writeService.hasActiveExecution() ||
        backfillService.hasActiveExecution() ||
        groupImportService.hasActiveExecution(),
      stopProfiles: async (profileIds) => {
        await Promise.all([runner.stopProfiles(profileIds), tableRunner.stopProfiles(profileIds)]);
      },
    });

    host.capabilities.register('post-exporter:export', async (rawInput) => {
      const parsed = CreateExportJobRequestSchema.parse(rawInput);
      const started = await runner.createAndStartJob(parsed);
      return {
        ok: started.job.status !== 'failed',
        job: started.job,
        items: started.items,
      };
    });

    host.capabilities.register('post-exporter:directory-batch', async (rawInput) => {
      const parsed = DirectoryBatchJobRequestSchema.parse(rawInput);
      const started = await tableRunner.createAndStartDirectoryBatchJob(parsed);
      return {
        ok: started.job.status !== 'failed',
        job: started.job,
        items: started.items,
        matchedColumns: started.matchedColumns,
      };
    });

    host.capabilities.register('post-exporter:backfill', async (rawInput) => {
      const parsed = PostBackfillJobRequestSchema.parse(rawInput);
      const started = await tableRunner.createAndStartPostBackfillJob(parsed);
      return {
        ok: started.job.status !== 'failed',
        job: started.job,
        items: started.items,
        skippedPreFilledRows: started.skippedPreFilledRows,
      };
    });

    host.capabilities.register('post-exporter:export-query', async (rawInput) => {
      const parsed = ExportQueryInputSchema.parse(rawInput ?? {});
      const posts = store.listPosts({
        ...(parsed.jobId ? { jobId: parsed.jobId } : {}),
        ...(parsed.platform ? { platform: parsed.platform } : {}),
        limit: parsed.limit,
      });
      const preset = store.getPreset(parsed.presetId) ?? store.getPreset(STANDARD_17_PRESET_ID);
      const columns = preset?.columns ?? STANDARD_17_COLUMNS;
      const rawText =
        parsed.format === 'csv'
          ? formatPostsAsUtf8BomCsv(posts, columns)
          : parsed.format === 'json'
            ? formatPostsAsJson(posts, columns)
            : formatPostsAsTsv(posts, columns);
      return {
        format: parsed.format,
        presetId: preset?.id ?? STANDARD_17_PRESET_ID,
        count: posts.length,
        rawText,
        posts,
      };
    });

    host.http.registerRoute('GET', '/state', async () => {
      const [profiles, sheetsStatus] = await Promise.all([
        host.profiles.list().catch(() => []),
        host.googleSheets.status().catch(() => ({
          authorized: false,
          authorizedEmail: null,
          lastError: 'Google Sheets 状态读取失败',
        })),
      ]);
      const jobs = store.listJobsWithRetryState(30);
      const latestJob = jobs[0] ?? null;
      const posts = store.listPosts({
        ...(latestJob ? { jobId: latestJob.id } : {}),
        limit: 200,
      });
      return {
        pluginId: host.pluginId,
        version: host.pluginVersion,
        profiles,
        capabilities: host.capabilities.list(),
        jobs,
        latestItems: latestJob ? store.listJobItems(latestJob.id) : [],
        posts,
        presets: store.listPresets(),
        workflowPresets: store.listWorkflowPresets(),
        carrierRules: store.listCarrierRules(),
        sheetsStatus,
      };
    });

    host.http.registerRoute('GET', '/runtime', async (req) => {
      const [profiles, sheetsStatus] = await Promise.all([
        host.profiles.list().catch(() => []),
        host.googleSheets.status().catch(() => ({
          authorized: false,
          authorizedEmail: null,
          lastError: 'Google Sheets 状态读取失败',
        })),
      ]);
      const jobs = store.listJobsWithRetryState(30);
      const requestedJobId = req.query.jobId?.trim();
      const selectedJob =
        (requestedJobId ? jobs.find((j) => j.id === requestedJobId) : undefined) ?? jobs[0] ?? null;
      const selectedJobId = selectedJob?.id ?? null;
      const latestItems = selectedJobId ? store.listJobItems(selectedJobId).slice(0, 200) : [];
      const queueSummary = selectedJobId
        ? store.summarizeJobItems(selectedJobId)
        : {
            total: 0,
            pending: 0,
            running: 0,
            completed: 0,
            failed: 0,
            skipped: 0,
            verificationRequired: 0,
            loginRequired: 0,
          };
      const totalPosts = store.countPosts(selectedJobId ? { jobId: selectedJobId } : undefined);
      const allPostsTotal = store.countPosts();
      return {
        pluginId: host.pluginId,
        version: host.pluginVersion,
        running: runner.hasActiveExecution() || tableRunner.hasActiveExecution(),
        profiles,
        capabilities: host.capabilities.list(),
        jobs,
        selectedJobId,
        latestItems,
        queueSummary,
        totalPosts,
        allPostsTotal,
        presets: store.listPresets(),
        workflowPresets: store.listWorkflowPresets(),
        carrierRules: store.listCarrierRules(),
        sheetsStatus,
        recentLogs: recentLogs.slice(-50),
      };
    });

    host.http.registerRoute('GET', '/posts', (req) => {
      const jobId = req.query.jobId?.trim() || undefined;
      const platformParsed = PostPlatformSchema.safeParse(req.query.platform);
      const parsedOffset = Number.parseInt(req.query.offset ?? '0', 10);
      const parsedLimit = Number.parseInt(req.query.limit ?? '100', 10);
      const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      const limit =
        Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(500, parsedLimit) : 100;
      const filter = {
        ...(jobId ? { jobId } : {}),
        ...(platformParsed.success ? { platform: platformParsed.data } : {}),
      };
      const posts = store.listPostsPage({ ...filter, offset, limit });
      const total = store.countPosts(filter);
      return { posts, total, offset, limit };
    });

    host.http.registerRoute('GET', '/jobs', (req) => {
      const jobId = req.query.jobId?.trim() || req.query.id?.trim();
      if (jobId) {
        const job = store.getJob(jobId);
        if (!job) {
          return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定导出任务' } };
        }
        return {
          job,
          items: store.listJobItems(jobId),
          jobs: store.listJobsWithRetryState(30),
        };
      }
      const jobs = store.listJobsWithRetryState(30);
      return { jobs };
    });

    host.http.registerRoute('POST', '/jobs', async (req) => {
      const parsed = CreateExportJobRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_EXPORT_JOB_REQUEST',
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          },
        };
      }
      try {
        const started = await runner.createAndStartJob(parsed.data);
        return { ok: true, job: started.job, items: started.items };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'CREATE_JOB_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('POST', '/jobs/stop', async (req) => {
      const parsed = JobActionBodySchema.safeParse(req.body);
      const jobId = parsed.success ? parsed.data.jobId : req.query.jobId?.trim();
      if (!jobId) {
        return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
      }
      const [tJob, rJob] = await Promise.all([tableRunner.stopJob(jobId), runner.stopJob(jobId)]);
      const job = tJob ?? rJob;
      if (!job) {
        return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定导出任务' } };
      }
      return { ok: true, job };
    });

    host.http.registerRoute('POST', '/jobs/delete', async (req) => {
      const parsed = JobActionBodySchema.safeParse(req.body);
      const jobId = parsed.success ? parsed.data.jobId : req.query.jobId?.trim();
      if (!jobId) {
        return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
      }
      await Promise.all([
        runner.stopJob(jobId, '任务已删除'),
        tableRunner.stopJob(jobId, '任务已删除'),
      ]);
      const deleted = store.deleteJob(jobId);
      host.events.emit('post-exporter-updated');
      return { ok: true, deleted };
    });

    host.http.registerRoute('POST', '/jobs/clear-completed', () => {
      const drainingJobIds = [...runner.getActiveJobIds(), ...tableRunner.getActiveJobIds()];
      const result = store.deleteCompletedJobs(drainingJobIds);
      host.events.emit('post-exporter-updated');
      return { ok: true, deletedCount: result.deletedJobs };
    });

    host.http.registerRoute('POST', '/jobs/retry-failed', async (req) => {
      const parsed = JobActionBodySchema.safeParse(req.body);
      const jobId = parsed.success ? parsed.data.jobId : req.query.jobId?.trim();
      if (!jobId) {
        return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
      }
      const sourceJob = store.getJob(jobId);
      if (!sourceJob) {
        return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定导出任务' } };
      }
      try {
        const retried =
          sourceJob.taskKind === 'directory-batch'
            ? await tableRunner.retryFailedDirectoryBatchJob(jobId)
            : sourceJob.taskKind === 'post-backfill'
              ? await tableRunner.retryFailedPostBackfillJob(jobId)
              : await runner.retryFailedQuickExportJob(jobId);
        return {
          ok: true,
          job: retried.job,
          items: retried.items,
          retriedCount: retried.retriedCount,
          sourceJobId: retried.sourceJobId,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'JOB_NOT_FOUND') {
          return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定导出任务' } };
        }
        if (msg === 'NO_FAILED_ITEMS') {
          return {
            status: 400,
            body: { code: 'NO_FAILED_ITEMS', error: '该任务没有可重试的失败目标' },
          };
        }
        return {
          status: 400,
          body: { code: 'RETRY_FAILED_JOB_ERROR', error: msg },
        };
      }
    });

    host.http.registerRoute('GET', '/jobs/posts', (req) => {
      const jobId = req.query.jobId?.trim() || undefined;
      const platformParsed = PostPlatformSchema.safeParse(req.query.platform);
      const limitNum = Number(req.query.limit ?? 300);
      const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(5000, limitNum) : 300;
      const posts = store.listPosts({
        ...(jobId ? { jobId } : {}),
        ...(platformParsed.success ? { platform: platformParsed.data } : {}),
        limit,
      });
      return { posts, total: posts.length };
    });

    host.http.registerRoute('GET', '/export', (req) => {
      const parsed = ExportQueryInputSchema.safeParse({
        ...(req.query.jobId?.trim() ? { jobId: req.query.jobId.trim() } : {}),
        ...(req.query.platform?.trim() ? { platform: req.query.platform.trim() } : {}),
        ...(req.query.format?.trim() ? { format: req.query.format.trim() } : {}),
        ...(req.query.presetId?.trim() ? { presetId: req.query.presetId.trim() } : {}),
        ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
      });
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_EXPORT_QUERY',
            error: parsed.error.issues.map((i) => i.message).join('; '),
          },
        };
      }
      const posts = store.listPosts({
        ...(parsed.data.jobId ? { jobId: parsed.data.jobId } : {}),
        ...(parsed.data.platform ? { platform: parsed.data.platform } : {}),
        limit: parsed.data.limit,
      });
      const preset =
        store.getPreset(parsed.data.presetId) ?? store.getPreset(STANDARD_17_PRESET_ID);
      const jobForCols = parsed.data.jobId ? store.getJob(parsed.data.jobId) : null;
      const columns =
        jobForCols?.customColumns &&
        jobForCols.customColumns.length > 0 &&
        parsed.data.presetId === jobForCols.presetId
          ? jobForCols.customColumns
          : (preset?.columns ?? STANDARD_17_COLUMNS);

      if (parsed.data.format === 'csv') {
        return {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="post-exporter.csv"',
          },
          body: null,
          rawText: formatPostsAsUtf8BomCsv(posts, columns),
        };
      }
      if (parsed.data.format === 'json') {
        return {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': 'attachment; filename="post-exporter.json"',
          },
          body: null,
          rawText: formatPostsAsJson(posts, columns),
        };
      }
      return {
        status: 200,
        headers: {
          'content-type': 'text/tab-separated-values; charset=utf-8',
          'content-disposition': 'attachment; filename="post-exporter.tsv"',
        },
        body: null,
        rawText: formatPostsAsTsv(posts, columns),
      };
    });

    host.http.registerRoute('GET', '/presets', () => ({
      presets: store.listPresets(),
    }));

    host.http.registerRoute('POST', '/presets', (req) => {
      const parsed = SaveExportPresetRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_PRESET',
            error: parsed.error.issues.map((i) => i.message).join('; '),
          },
        };
      }
      const preset = store.savePreset({
        ...(parsed.data.id ? { id: parsed.data.id } : {}),
        name: parsed.data.name,
        columns: parsed.data.columns,
      });
      host.events.emit('post-exporter-updated');
      return { ok: true, preset, presets: store.listPresets() };
    });

    host.http.registerRoute('POST', '/sheets/write', async (req) => {
      const parsed = SheetsWriteRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_SHEETS_WRITE_REQUEST',
            error: parsed.error.issues.map((i) => i.message).join('; '),
          },
        };
      }
      let posts = store.listPosts({
        ...(parsed.data.jobId ? { jobId: parsed.data.jobId } : {}),
        ...(parsed.data.platform ? { platform: parsed.data.platform } : {}),
        limit: 2000,
      });
      if (parsed.data.postIds && parsed.data.postIds.length > 0) {
        const allow = new Set(parsed.data.postIds);
        posts = posts.filter((p) => allow.has(p.postId));
      }
      if (posts.length === 0) {
        return {
          status: 400,
          body: { code: 'NO_POSTS_TO_WRITE', error: '当前筛选下没有可写入 Google Sheets 的贴文' },
        };
      }
      const preset =
        store.getPreset(parsed.data.presetId) ?? store.getPreset(STANDARD_17_PRESET_ID);
      const jobForSheet = parsed.data.jobId ? store.getJob(parsed.data.jobId) : null;
      const sheetColumns =
        jobForSheet?.customColumns &&
        jobForSheet.customColumns.length > 0 &&
        parsed.data.presetId === jobForSheet.presetId
          ? jobForSheet.customColumns
          : (preset?.columns ?? STANDARD_17_COLUMNS);
      try {
        const summary = await writePostsToGoogleSheet({
          host,
          spreadsheetUrlOrId: parsed.data.spreadsheetUrlOrId,
          ...(parsed.data.sheetName ? { sheetName: parsed.data.sheetName } : {}),
          posts,
          columns: sheetColumns,
          duplicatePolicy: parsed.data.duplicatePolicy ?? 'update_metrics',
        });
        return { ok: true, summary };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'SHEETS_WRITE_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('POST', '/sheets/inspect', async (req) => {
      const parsed = InspectSheetRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_SHEETS_INSPECT_REQUEST',
            error: parsed.error.issues.map((i) => i.message).join('; '),
          },
        };
      }
      try {
        const result = await inspectSpreadsheetHeaders({
          host,
          spreadsheetUrlOrId: parsed.data.spreadsheetUrlOrId,
          ...(parsed.data.sheetName ? { sheetName: parsed.data.sheetName } : {}),
          ...(parsed.data.gid !== undefined ? { gid: parsed.data.gid } : {}),
        });
        return { ok: true, ...result };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'SHEETS_INSPECT_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('POST', '/jobs/directory-batch', async (req) => {
      const parsed = DirectoryBatchJobRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_DIRECTORY_BATCH_REQUEST',
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          },
        };
      }
      try {
        const started = await tableRunner.createAndStartDirectoryBatchJob(parsed.data);
        return {
          ok: true,
          job: started.job,
          items: started.items,
          matchedColumns: started.matchedColumns,
          skippedTodayRows: started.skippedTodayRows,
        };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'CREATE_DIRECTORY_BATCH_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('POST', '/jobs/backfill', async (req) => {
      const parsed = PostBackfillJobRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_BACKFILL_REQUEST',
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          },
        };
      }
      try {
        const started = await tableRunner.createAndStartPostBackfillJob(parsed.data);
        return {
          ok: true,
          job: started.job,
          items: started.items,
          skippedPreFilledRows: started.skippedPreFilledRows,
        };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'CREATE_BACKFILL_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('GET', '/workflow-presets', (req) => {
      const modeRaw = req.query.mode?.trim();
      const mode =
        modeRaw === 'directory-batch' || modeRaw === 'post-backfill' || modeRaw === 'quick-export'
          ? modeRaw
          : undefined;
      return { workflowPresets: store.listWorkflowPresets(mode) };
    });

    host.http.registerRoute('POST', '/workflow-presets', (req) => {
      const parsed = SaveWorkflowPresetRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_WORKFLOW_PRESET',
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          },
        };
      }
      const preset = store.saveWorkflowPreset(parsed.data);
      host.events.emit('post-exporter-updated');
      return { ok: true, preset, workflowPresets: store.listWorkflowPresets() };
    });

    host.http.registerRoute('POST', '/workflow-presets/delete', (req) => {
      const parsed = DeleteWorkflowPresetRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: { code: 'INVALID_DELETE_WORKFLOW_PRESET', error: '缺少有效 preset id' },
        };
      }
      const deleted = store.deleteWorkflowPreset(parsed.data.id);
      host.events.emit('post-exporter-updated');
      return { ok: true, deleted, workflowPresets: store.listWorkflowPresets() };
    });

    host.http.registerRoute('GET', '/ai-studio/models', async () => {
      try {
        const res = (await host.capabilities.invoke(
          'ai-studio-workbench:list-models',
          {},
          host.signal,
        )) as {
          ok?: boolean;
          defaultModelId?: string;
          models?: Array<{ id: string; label: string; paid?: boolean }>;
        };
        const models =
          Array.isArray(res?.models) && res.models.length > 0
            ? res.models
            : FALLBACK_AI_STUDIO_MODELS;
        return {
          ok: true,
          defaultModelId: res?.defaultModelId || 'gemini-3.8-flash',
          models,
        };
      } catch {
        return {
          ok: true,
          defaultModelId: 'gemini-3.8-flash',
          models: FALLBACK_AI_STUDIO_MODELS,
          fallback: true,
        };
      }
    });

    host.http.registerRoute('POST', '/ai-studio/models/discover', async (req) => {
      const parsed = DiscoverAiStudioModelsBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return {
          status: 400,
          body: { code: 'INVALID_DISCOVER_REQUEST', error: '参数无效' },
        };
      }
      try {
        const res = (await host.capabilities.invoke(
          'ai-studio-workbench:discover-models',
          parsed.data,
          host.signal,
        )) as {
          ok?: boolean;
          currentModelId?: string;
          models?: Array<{ id: string; label: string; paid?: boolean }>;
          profileId?: string;
        };
        return {
          ok: true,
          currentModelId: res?.currentModelId ?? 'gemini-3.8-flash',
          models: Array.isArray(res?.models) ? res.models : FALLBACK_AI_STUDIO_MODELS,
          ...(res?.profileId ? { profileId: res.profileId } : {}),
        };
      } catch (err) {
        return {
          status: 400,
          body: {
            code: 'DISCOVER_MODELS_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    });

    host.http.registerRoute('POST', '/carrier-rules', (req) => {
      const parsed = SaveCarrierRulesRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            code: 'INVALID_CARRIER_RULES',
            error: `参数校验失败: ${parsed.error.issues[0]?.message ?? 'invalid payload'}`,
          },
        };
      }
      const carrierRules = store.saveCarrierRules(parsed.data.rules);
      host.events.emit('post-exporter-updated');
      return { ok: true, carrierRules };
    });

    host.http.registerRoute('GET', '/risk-ledger', async (req) => {
      const platform = PostPlatformSchema.safeParse(req.query.platform);
      const targetPlatform = platform.success ? platform.data : 'facebook';
      const profiles = await host.profiles.list().catch(() => []);
      const entries = profiles
        .map((p) => riskLedger.getEntry(p.id, targetPlatform))
        .filter((e): e is NonNullable<typeof e> => e !== null);
      return {
        ok: true,
        platform: targetPlatform,
        limits: riskLedger.getLimits(),
        entries,
      };
    });

    registerLibraryRoutes({
      host,
      libraryStore,
      syncService: librarySync,
      thumbProxy,
      metrics: libraryMetrics,
      legacyStore: store,
      isLegacyRunning: () => runner.hasActiveExecution() || tableRunner.hasActiveExecution(),
      writeStore,
      sandbox: sandboxGuard,
      writeService,
      backfillService,
      groupsStore,
      groupImportStore,
      groupImportService,
    });
  },

  async deactivate() {
    // Cleanup handled via host.signal abort listeners & runtime DB disposal
  },
});
