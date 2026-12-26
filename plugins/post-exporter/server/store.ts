import type {
  PluginSqliteDatabase,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import {
  CarrierCapabilityFlagsSchema,
  CarrierPlatformFlagsSchema,
  ExportEnrichOptionsSchema,
  ExportJobItemStatusSchema,
  ExportJobStatusSchema,
  ExportModeSchema,
  ExportPresetColumnSchema,
  ExportSheetsTargetSchema,
  JobRetryMetaSchema,
  STANDARD_17_PRESET_ID,
  StoredPostRecordSchema,
  WorkflowModeSchema,
  WorkflowPresetConfigSchema,
  buildDefaultPreset,
  isJobItemRetryable,
  type CarrierCapabilityRule,
  type ExportJobItemRecord,
  type ExportJobItemStatus,
  type ExportJobRecord,
  type ExportJobStatus,
  type ExportPreset,
  type ExportPresetColumn,
  type JobRetryMeta,
  type SaveWorkflowPresetRequest,
  type StoredPostRecord,
  type WorkflowMode,
  type WorkflowPreset,
} from './types.js';
import { z } from 'zod';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS export_jobs (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  mode TEXT NOT NULL,
  urls_json TEXT NOT NULL,
  date_from TEXT,
  date_to TEXT,
  max_count INTEGER NOT NULL,
  profile_ids_json TEXT NOT NULL,
  enrich_json TEXT NOT NULL,
  preset_id TEXT NOT NULL,
  sheets_json TEXT,
  status TEXT NOT NULL,
  total_targets INTEGER NOT NULL DEFAULT 0,
  completed_targets INTEGER NOT NULL DEFAULT 0,
  extracted_posts INTEGER NOT NULL DEFAULT 0,
  enriched_posts INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS export_job_items (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  status TEXT NOT NULL,
  assigned_profile_id TEXT,
  extracted_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_export_job_items_job ON export_job_items(job_id);

CREATE TABLE IF NOT EXISTS exported_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  post_id TEXT NOT NULL,
  post_url TEXT NOT NULL,
  published_at_iso TEXT,
  published_at_epoch_ms INTEGER,
  image_urls_json TEXT NOT NULL,
  hosted_image_url TEXT,
  likes_count INTEGER,
  comments_count INTEGER,
  shares_count INTEGER,
  views_count INTEGER,
  content_text TEXT NOT NULL DEFAULT '',
  content_text_translated TEXT NOT NULL DEFAULT '',
  ocr_text TEXT NOT NULL DEFAULT '',
  ocr_text_translated TEXT NOT NULL DEFAULT '',
  audio_text TEXT NOT NULL DEFAULT '',
  audio_text_translated TEXT NOT NULL DEFAULT '',
  post_type TEXT NOT NULL,
  origin_type TEXT NOT NULL,
  edited_status TEXT NOT NULL,
  author_id TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  raw_packet_source TEXT NOT NULL DEFAULT 'unknown',
  captured_at_ms INTEGER NOT NULL,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(platform, post_id)
);
CREATE INDEX IF NOT EXISTS idx_exported_posts_job ON exported_posts(job_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS export_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  columns_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS export_workflow_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workflow_mode TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS export_carrier_rules (
  profile_id TEXT PRIMARY KEY,
  platforms_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS export_item_checkpoints (
  item_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  target_url TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'in_progress',
  resolved_target_owner_id TEXT,
  posts_json TEXT NOT NULL DEFAULT '[]',
  attribution_conflicts_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_export_item_checkpoints_job
  ON export_item_checkpoints(job_id);
`;

export type ExportItemCheckpointStatus =
  'in_progress' | 'recoverable' | 'completed' | 'interrupted' | 'dismissed';

export interface ExportItemCheckpointRecord {
  readonly itemId: string;
  readonly jobId: string;
  readonly platform: PostPlatform;
  readonly targetUrl: string;
  readonly round: number;
  readonly status: ExportItemCheckpointStatus;
  readonly resolvedTargetOwnerId: string | null;
  readonly posts: UnifiedPostRecord[];
  readonly attributionConflicts: UnifiedPostRecord[];
  readonly lastError: string | null;
  readonly pageId: string | null;
  readonly directoryId: string | null;
  readonly accountScope: string | null;
  readonly stopReason: string | null;
  readonly earliestPublishedAtIso: string | null;
  readonly requestedDateFromIso: string | null;
  readonly pendingGapFromIso: string | null;
  readonly pendingGapToIso: string | null;
  readonly settledAtMs: number | null;
  readonly updatedAtMs: number;
}

function parseJsonSafe<T>(raw: unknown, schema: z.ZodType<T>, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function asInt(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function asNullableInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

function mapJobRow(row: Record<string, unknown>): ExportJobRecord {
  const platform =
    row.platform === 'instagram' || row.platform === 'youtube' || row.platform === 'tiktok'
      ? row.platform
      : 'facebook';
  const modeParsed = ExportModeSchema.safeParse(row.mode);
  const statusParsed = ExportJobStatusSchema.safeParse(row.status);
  const defaultEnrich = ExportEnrichOptionsSchema.parse({});
  return {
    id: asStr(row.id),
    platform,
    mode: modeParsed.success ? modeParsed.data : 'single',
    urls: parseJsonSafe(row.urls_json, z.array(z.string()), []),
    dateFrom: asNullableStr(row.date_from),
    dateTo: asNullableStr(row.date_to),
    limitMode:
      row.limit_mode === 'recent_days' || row.limit_mode === 'max_count'
        ? row.limit_mode
        : undefined,
    recentDays: asNullableInt(row.recent_days),
    maxCount: asInt(row.max_count, 50),
    minLikes: asInt(row.min_likes, 0),
    onlyReels: asInt(row.only_reels, 0) === 1,
    duplicatePolicy:
      row.duplicate_policy === 'update_metrics' ||
      row.duplicate_policy === 'overwrite_all' ||
      row.duplicate_policy === 'skip'
        ? row.duplicate_policy
        : undefined,
    taskKind:
      row.task_kind === 'directory-batch' || row.task_kind === 'post-backfill'
        ? row.task_kind
        : 'quick-export',
    profileIds: parseJsonSafe(row.profile_ids_json, z.array(z.string()), []),
    enrich: parseJsonSafe(row.enrich_json, ExportEnrichOptionsSchema, defaultEnrich),
    presetId: asStr(row.preset_id, STANDARD_17_PRESET_ID),
    customColumns: parseJsonSafe(
      row.custom_columns_json,
      z.array(ExportPresetColumnSchema).nullable(),
      null,
    ),
    sheets: parseJsonSafe(row.sheets_json, ExportSheetsTargetSchema.nullable(), null),
    status: statusParsed.success ? statusParsed.data : 'queued',
    totalTargets: asInt(row.total_targets, 0),
    completedTargets: asInt(row.completed_targets, 0),
    writtenTargets: asInt(row.written_targets, 0),
    skippedTargets: asInt(row.skipped_targets, 0),
    failedTargets: asInt(row.failed_targets, 0),
    extractedPosts: asInt(row.extracted_posts, 0),
    enrichedPosts: asInt(row.enriched_posts, 0),
    appendedPosts: asInt(row.appended_posts, 0),
    updatedPosts: asInt(row.updated_posts, 0),
    skippedPosts: asInt(row.skipped_posts, 0),
    warningCount: asInt(row.warning_count, 0),
    stageSummary: asNullableStr(row.stage_summary),
    lastError: asNullableStr(row.last_error),
    createdAtMs: asInt(row.created_at_ms, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
    finishedAtMs: asNullableInt(row.finished_at_ms),
  };
}

function mapJobItemRow(row: Record<string, unknown>): ExportJobItemRecord {
  const st = ExportJobItemStatusSchema.safeParse(row.status);
  return {
    id: asStr(row.id),
    jobId: asStr(row.job_id),
    targetUrl: asStr(row.target_url),
    status: st.success ? st.data : 'pending',
    assignedProfileId: asNullableStr(row.assigned_profile_id),
    extractedCount: asInt(row.extracted_count, 0),
    errorMessage: asNullableStr(row.error_message),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

function mapPostRow(row: Record<string, unknown>): StoredPostRecord {
  const candidate = {
    jobId: asStr(row.job_id),
    platform: row.platform,
    postId: asStr(row.post_id),
    postUrl: asStr(row.post_url),
    publishedAtIso: asNullableStr(row.published_at_iso),
    publishedAtEpochMs: asNullableInt(row.published_at_epoch_ms),
    imageUrls: parseJsonSafe(row.image_urls_json, z.array(z.string()), []),
    hostedImageUrl: asNullableStr(row.hosted_image_url),
    likesCount: asNullableInt(row.likes_count),
    commentsCount: asNullableInt(row.comments_count),
    sharesCount: asNullableInt(row.shares_count),
    viewsCount: asNullableInt(row.views_count),
    contentText: asStr(row.content_text),
    contentTextTranslated: asStr(row.content_text_translated),
    ocrText: asStr(row.ocr_text),
    ocrTextTranslated: asStr(row.ocr_text_translated),
    audioText: asStr(row.audio_text),
    audioTextTranslated: asStr(row.audio_text_translated),
    postType: row.post_type,
    originType: row.origin_type,
    editedStatus: row.edited_status,
    authorId: asStr(row.author_id),
    authorName: asStr(row.author_name),
    sourceType: row.source_type,
    sourceUrl: asStr(row.source_url),
    rawPacketSource: asStr(row.raw_packet_source, 'unknown'),
    capturedAtMs: asInt(row.captured_at_ms, 0),
    warnings: parseJsonSafe(row.warnings_json, z.array(z.string()), []),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
  return StoredPostRecordSchema.parse(candidate);
}

function mapPresetRow(row: Record<string, unknown>): ExportPreset {
  const cols = parseJsonSafe(row.columns_json, z.array(ExportPresetColumnSchema), []);
  const fallback = buildDefaultPreset(Date.now());
  return {
    id: asStr(row.id),
    name: asStr(row.name, fallback.name),
    isBuiltin: asInt(row.is_builtin, 0) === 1,
    columns: cols.length > 0 ? cols : fallback.columns,
    createdAtMs: asInt(row.created_at_ms, fallback.createdAtMs),
    updatedAtMs: asInt(row.updated_at_ms, fallback.updatedAtMs),
  };
}

function mapWorkflowPresetRow(row: Record<string, unknown>): WorkflowPreset {
  const modeParsed = WorkflowModeSchema.safeParse(row.workflow_mode);
  const configParsed = parseJsonSafe(row.config_json, WorkflowPresetConfigSchema, {});
  return {
    id: asStr(row.id),
    name: asStr(row.name, '未命名工作流预设'),
    workflowMode: modeParsed.success ? modeParsed.data : 'directory-batch',
    config: configParsed,
    createdAtMs: asInt(row.created_at_ms, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

export class PostExporterStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(SCHEMA_SQL);
    this.ensureJobColumnsMigration();
    this.ensureCheckpointColumnsMigration();
    this.seedDefaultPreset();
  }

  private ensureCheckpointColumnsMigration(): void {
    const cols = this.db.prepare('PRAGMA table_info(export_item_checkpoints)').all();
    const names = new Set(cols.map((c) => asStr(c.name)));
    const addCols: ReadonlyArray<[string, string]> = [
      ['page_id', 'TEXT'],
      ['directory_id', 'TEXT'],
      ['account_scope', 'TEXT'],
      ['stop_reason', 'TEXT'],
      ['earliest_published_at_iso', 'TEXT'],
      ['requested_date_from_iso', 'TEXT'],
      ['pending_gap_from_iso', 'TEXT'],
      ['pending_gap_to_iso', 'TEXT'],
      ['settled_at_ms', 'INTEGER'],
    ];
    for (const [colName, colType] of addCols) {
      if (!names.has(colName)) {
        this.db.exec(`ALTER TABLE export_item_checkpoints ADD COLUMN ${colName} ${colType}`);
      }
    }
  }

  private ensureJobColumnsMigration(): void {
    const cols = this.db.prepare('PRAGMA table_info(export_jobs)').all();
    const names = new Set(cols.map((c) => asStr(c.name)));
    if (!names.has('min_likes')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN min_likes INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('task_kind')) {
      this.db.exec(
        "ALTER TABLE export_jobs ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'quick-export'",
      );
    }
    if (!names.has('custom_columns_json')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN custom_columns_json TEXT');
    }
    if (!names.has('limit_mode')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN limit_mode TEXT');
    }
    if (!names.has('recent_days')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN recent_days INTEGER');
    }
    if (!names.has('only_reels')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN only_reels INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('duplicate_policy')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN duplicate_policy TEXT');
    }
    if (!names.has('stage_summary')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN stage_summary TEXT');
    }
    if (!names.has('written_targets')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN written_targets INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('skipped_targets')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN skipped_targets INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('failed_targets')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN failed_targets INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('appended_posts')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN appended_posts INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('updated_posts')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN updated_posts INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('skipped_posts')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN skipped_posts INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('retry_meta_json')) {
      this.db.exec('ALTER TABLE export_jobs ADD COLUMN retry_meta_json TEXT');
    }
  }

  private seedDefaultPreset(): void {
    const existing = this.db
      .prepare('SELECT id FROM export_presets WHERE id = ?')
      .get(STANDARD_17_PRESET_ID);
    if (!existing) {
      const def = buildDefaultPreset(Date.now());
      this.db
        .prepare(
          `INSERT INTO export_presets (id, name, is_builtin, columns_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(def.id, def.name, 1, JSON.stringify(def.columns), def.createdAtMs, def.updatedAtMs);
    }
  }

  markStaleRunningJobsStopped(reason = '插件重启，未完成任务已停止'): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE export_jobs
         SET status = 'stopped', last_error = COALESCE(last_error, ?), stage_summary = COALESCE(stage_summary, ?), updated_at_ms = ?, finished_at_ms = COALESCE(finished_at_ms, ?)
         WHERE status IN ('queued', 'running')`,
      )
      .run(reason, reason, now, now);
    this.db
      .prepare(
        `UPDATE export_job_items
         SET status = 'skipped', updated_at_ms = ?
         WHERE status IN ('pending', 'running')`,
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE export_item_checkpoints
         SET status = 'interrupted',
             last_error = COALESCE(last_error, ?),
             updated_at_ms = ?
         WHERE status = 'in_progress'`,
      )
      .run(reason, now);
    return Number(res.changes);
  }

  createJob(
    job: ExportJobRecord,
    items: readonly ExportJobItemRecord[],
    retryMeta?: JobRetryMeta | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO export_jobs (
          id, platform, mode, urls_json, date_from, date_to, limit_mode, recent_days, max_count,
          min_likes, only_reels, duplicate_policy, task_kind,
          profile_ids_json, enrich_json, preset_id, custom_columns_json, sheets_json, status,
          total_targets, completed_targets, written_targets, skipped_targets, failed_targets,
          extracted_posts, enriched_posts, appended_posts, updated_posts, skipped_posts,
          warning_count, stage_summary, retry_meta_json, last_error,
          created_at_ms, updated_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.platform,
        job.mode,
        JSON.stringify(job.urls),
        job.dateFrom,
        job.dateTo,
        job.limitMode ?? null,
        job.recentDays ?? null,
        job.maxCount,
        job.minLikes ?? 0,
        job.onlyReels ? 1 : 0,
        job.duplicatePolicy ?? null,
        job.taskKind ?? 'quick-export',
        JSON.stringify(job.profileIds),
        JSON.stringify(job.enrich),
        job.presetId,
        job.customColumns && job.customColumns.length > 0
          ? JSON.stringify(job.customColumns)
          : null,
        job.sheets ? JSON.stringify(job.sheets) : null,
        job.status,
        job.totalTargets,
        job.completedTargets,
        job.writtenTargets ?? 0,
        job.skippedTargets ?? 0,
        job.failedTargets ?? 0,
        job.extractedPosts,
        job.enrichedPosts,
        job.appendedPosts ?? 0,
        job.updatedPosts ?? 0,
        job.skippedPosts ?? 0,
        job.warningCount,
        job.stageSummary ?? null,
        retryMeta ? JSON.stringify(retryMeta) : null,
        job.lastError,
        job.createdAtMs,
        job.updatedAtMs,
        job.finishedAtMs,
      );

    const stmt = this.db.prepare(
      `INSERT INTO export_job_items (
        id, job_id, target_url, status, assigned_profile_id, extracted_count, error_message, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of items) {
      stmt.run(
        item.id,
        item.jobId,
        item.targetUrl,
        item.status,
        item.assignedProfileId,
        item.extractedCount,
        item.errorMessage,
        item.updatedAtMs,
      );
    }
  }

  updateJob(
    jobId: string,
    patch: {
      status?: ExportJobStatus;
      completedTargets?: number;
      writtenTargets?: number;
      skippedTargets?: number;
      failedTargets?: number;
      extractedPosts?: number;
      enrichedPosts?: number;
      appendedPosts?: number;
      updatedPosts?: number;
      skippedPosts?: number;
      warningCount?: number;
      stageSummary?: string | null;
      lastError?: string | null;
      finishedAtMs?: number | null;
    },
  ): void {
    const current = this.getJob(jobId);
    if (!current) return;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE export_jobs
         SET status = ?, completed_targets = ?, written_targets = ?, skipped_targets = ?, failed_targets = ?,
             extracted_posts = ?, enriched_posts = ?, appended_posts = ?, updated_posts = ?, skipped_posts = ?,
             warning_count = ?, stage_summary = ?, last_error = ?, updated_at_ms = ?, finished_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.completedTargets ?? current.completedTargets,
        patch.writtenTargets ?? current.writtenTargets ?? 0,
        patch.skippedTargets ?? current.skippedTargets ?? 0,
        patch.failedTargets ?? current.failedTargets ?? 0,
        patch.extractedPosts ?? current.extractedPosts,
        patch.enrichedPosts ?? current.enrichedPosts,
        patch.appendedPosts ?? current.appendedPosts ?? 0,
        patch.updatedPosts ?? current.updatedPosts ?? 0,
        patch.skippedPosts ?? current.skippedPosts ?? 0,
        patch.warningCount ?? current.warningCount,
        patch.stageSummary !== undefined ? patch.stageSummary : (current.stageSummary ?? null),
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        now,
        patch.finishedAtMs !== undefined ? patch.finishedAtMs : current.finishedAtMs,
        jobId,
      );
  }

  saveJobRetryMeta(jobId: string, meta: JobRetryMeta): void {
    this.db
      .prepare('UPDATE export_jobs SET retry_meta_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(meta), Date.now(), jobId);
  }

  getJobRetryMeta(jobId: string): JobRetryMeta | null {
    const row = this.db.prepare('SELECT retry_meta_json FROM export_jobs WHERE id = ?').get(jobId);
    if (!row || typeof row.retry_meta_json !== 'string' || !row.retry_meta_json) {
      return null;
    }
    return parseJsonSafe(row.retry_meta_json, JobRetryMetaSchema.nullable(), null);
  }

  listRetryableJobItems(jobId: string): ExportJobItemRecord[] {
    const job = this.getJob(jobId);
    if (!job) return [];
    return this.listJobItems(jobId).filter((item) => isJobItemRetryable(item, job.status));
  }

  listJobsWithRetryState(limit = 30): ExportJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM export_jobs ORDER BY created_at_ms DESC LIMIT ?')
      .all(limit);
    return rows.map((row) => {
      const job = mapJobRow(row);
      const isActive = job.status === 'queued' || job.status === 'running';
      const items = this.listJobItems(job.id);
      const retryableCount = items.filter((it) => isJobItemRetryable(it, job.status)).length;
      const failedCount = items.filter(
        (it) =>
          it.status === 'failed' ||
          it.status === 'verification_required' ||
          it.status === 'login_required',
      ).length;
      const hasRetryMeta =
        typeof row.retry_meta_json === 'string' && row.retry_meta_json.trim().length > 0;
      const supportsRetry =
        job.taskKind === 'quick-export' ||
        ((job.taskKind === 'directory-batch' || job.taskKind === 'post-backfill') && hasRetryMeta);
      return {
        ...job,
        failedTargets: Math.max(job.failedTargets ?? 0, failedCount),
        canRetryFailed: !isActive && supportsRetry && retryableCount > 0,
      };
    });
  }

  updateJobItem(
    itemId: string,
    patch: {
      status?: ExportJobItemStatus;
      assignedProfileId?: string | null;
      extractedCount?: number;
      errorMessage?: string | null;
    },
  ): void {
    const row = this.db.prepare('SELECT * FROM export_job_items WHERE id = ?').get(itemId);
    if (!row) return;
    const cur = mapJobItemRow(row);
    this.db
      .prepare(
        `UPDATE export_job_items
         SET status = ?, assigned_profile_id = ?, extracted_count = ?, error_message = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.assignedProfileId !== undefined ? patch.assignedProfileId : cur.assignedProfileId,
        patch.extractedCount ?? cur.extractedCount,
        patch.errorMessage !== undefined ? patch.errorMessage : cur.errorMessage,
        Date.now(),
        itemId,
      );
  }

  getJob(jobId: string): ExportJobRecord | null {
    const row = this.db.prepare('SELECT * FROM export_jobs WHERE id = ?').get(jobId);
    return row ? mapJobRow(row) : null;
  }

  listJobs(limit = 30): ExportJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM export_jobs ORDER BY created_at_ms DESC LIMIT ?')
      .all(limit);
    return rows.map(mapJobRow);
  }

  listJobItems(jobId: string): ExportJobItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM export_job_items WHERE job_id = ? ORDER BY id ASC')
      .all(jobId);
    return rows.map(mapJobItemRow);
  }

  deleteJob(jobId: string): boolean {
    this.db.prepare('DELETE FROM export_item_checkpoints WHERE job_id = ?').run(jobId);
    this.db.prepare('DELETE FROM export_job_items WHERE job_id = ?').run(jobId);
    const res = this.db.prepare('DELETE FROM export_jobs WHERE id = ?').run(jobId);
    return Number(res.changes) > 0;
  }

  deleteCompletedJobs(excludeJobIds: readonly string[] = []): { readonly deletedJobs: number } {
    const exclusions = [...new Set(excludeJobIds.map((id) => id.trim()).filter(Boolean))];
    const whereSql =
      exclusions.length > 0
        ? `status IN ('completed', 'stopped') AND id NOT IN (${exclusions.map(() => '?').join(', ')})`
        : `status IN ('completed', 'stopped')`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `DELETE FROM export_item_checkpoints WHERE job_id IN (SELECT id FROM export_jobs WHERE ${whereSql})`,
        )
        .run(...exclusions);
      this.db
        .prepare(
          `DELETE FROM export_job_items WHERE job_id IN (SELECT id FROM export_jobs WHERE ${whereSql})`,
        )
        .run(...exclusions);
      const res = this.db.prepare(`DELETE FROM export_jobs WHERE ${whereSql}`).run(...exclusions);
      this.db.exec('COMMIT');
      return { deletedJobs: Number(res.changes) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure to preserve original error
      }
      throw err;
    }
  }

  private mapCheckpointRow(row: Record<string, unknown>): ExportItemCheckpointRecord {
    const platform: PostPlatform =
      row.platform === 'instagram' || row.platform === 'youtube' || row.platform === 'tiktok'
        ? row.platform
        : 'facebook';
    const rawStatus = asStr(row.status, 'in_progress');
    const status: ExportItemCheckpointStatus =
      rawStatus === 'recoverable' ||
      rawStatus === 'completed' ||
      rawStatus === 'interrupted' ||
      rawStatus === 'dismissed'
        ? rawStatus
        : 'in_progress';
    const parsePostArray = (raw: unknown): UnifiedPostRecord[] => {
      if (typeof raw !== 'string') return [];
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as UnifiedPostRecord[]) : [];
      } catch {
        return [];
      }
    };
    return {
      itemId: asStr(row.item_id),
      jobId: asStr(row.job_id),
      platform,
      targetUrl: asStr(row.target_url),
      round: asInt(row.round, 0),
      status,
      resolvedTargetOwnerId: asNullableStr(row.resolved_target_owner_id),
      posts: parsePostArray(row.posts_json),
      attributionConflicts: parsePostArray(row.attribution_conflicts_json),
      lastError: asNullableStr(row.last_error),
      pageId: asNullableStr(row.page_id),
      directoryId: asNullableStr(row.directory_id),
      accountScope: asNullableStr(row.account_scope),
      stopReason: asNullableStr(row.stop_reason),
      earliestPublishedAtIso: asNullableStr(row.earliest_published_at_iso),
      requestedDateFromIso: asNullableStr(row.requested_date_from_iso),
      pendingGapFromIso: asNullableStr(row.pending_gap_from_iso),
      pendingGapToIso: asNullableStr(row.pending_gap_to_iso),
      settledAtMs: asNullableInt(row.settled_at_ms),
      updatedAtMs: asInt(row.updated_at_ms, 0),
    };
  }

  saveItemCheckpoint(input: {
    readonly itemId: string;
    readonly jobId: string;
    readonly platform: PostPlatform;
    readonly targetUrl: string;
    readonly round: number;
    readonly status: ExportItemCheckpointStatus;
    readonly resolvedTargetOwnerId?: string | null;
    readonly posts: readonly UnifiedPostRecord[];
    readonly attributionConflicts?: readonly UnifiedPostRecord[];
    readonly lastError?: string | null;
    readonly pageId?: string | null;
    readonly directoryId?: string | null;
    readonly accountScope?: string | null;
    readonly stopReason?: string | null;
    readonly earliestPublishedAtIso?: string | null;
    readonly requestedDateFromIso?: string | null;
    readonly pendingGapFromIso?: string | null;
    readonly pendingGapToIso?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO export_item_checkpoints (
          item_id, job_id, platform, target_url, round, status,
          resolved_target_owner_id, posts_json, attribution_conflicts_json,
          last_error, page_id, directory_id, account_scope, stop_reason,
          earliest_published_at_iso, requested_date_from_iso,
          pending_gap_from_iso, pending_gap_to_iso, settled_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          round = excluded.round,
          status = excluded.status,
          resolved_target_owner_id = excluded.resolved_target_owner_id,
          posts_json = excluded.posts_json,
          attribution_conflicts_json = excluded.attribution_conflicts_json,
          last_error = excluded.last_error,
          page_id = COALESCE(excluded.page_id, export_item_checkpoints.page_id),
          directory_id = COALESCE(excluded.directory_id, export_item_checkpoints.directory_id),
          account_scope = COALESCE(excluded.account_scope, export_item_checkpoints.account_scope),
          stop_reason = COALESCE(excluded.stop_reason, export_item_checkpoints.stop_reason),
          earliest_published_at_iso = COALESCE(excluded.earliest_published_at_iso, export_item_checkpoints.earliest_published_at_iso),
          requested_date_from_iso = COALESCE(excluded.requested_date_from_iso, export_item_checkpoints.requested_date_from_iso),
          pending_gap_from_iso = COALESCE(excluded.pending_gap_from_iso, export_item_checkpoints.pending_gap_from_iso),
          pending_gap_to_iso = COALESCE(excluded.pending_gap_to_iso, export_item_checkpoints.pending_gap_to_iso),
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        input.itemId,
        input.jobId,
        input.platform,
        input.targetUrl,
        Math.max(0, Math.trunc(input.round)),
        input.status,
        input.resolvedTargetOwnerId ?? null,
        JSON.stringify(input.posts),
        JSON.stringify(input.attributionConflicts ?? []),
        input.lastError ?? null,
        input.pageId ?? null,
        input.directoryId ?? null,
        input.accountScope ?? null,
        input.stopReason ?? null,
        input.earliestPublishedAtIso ?? null,
        input.requestedDateFromIso ?? null,
        input.pendingGapFromIso ?? null,
        input.pendingGapToIso ?? null,
        null,
        now,
      );
  }

  getItemCheckpoint(itemId: string): ExportItemCheckpointRecord | null {
    const row = this.db
      .prepare('SELECT * FROM export_item_checkpoints WHERE item_id = ?')
      .get(itemId);
    return row ? this.mapCheckpointRow(row) : null;
  }

  listJobItemCheckpoints(jobId: string): ExportItemCheckpointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM export_item_checkpoints WHERE job_id = ? ORDER BY updated_at_ms DESC')
      .all(jobId);
    return rows.map((r) => this.mapCheckpointRow(r));
  }

  /**
   * Lists recoverable or restart-interrupted checkpoints that contain converged candidate posts,
   * strictly EXCLUDING checkpoints belonging to manually `stopped` jobs so stopped tasks never
   * silently resurrect after restart.
   */
  listRecoverableCheckpoints(opts?: {
    readonly accountScope?: string;
    readonly directoryId?: string;
    readonly pageId?: string;
    readonly jobId?: string;
    readonly limit?: number;
  }): ExportItemCheckpointRecord[] {
    const clauses = ["c.status IN ('recoverable', 'interrupted')"];
    const args: unknown[] = [];
    if (opts?.accountScope) {
      clauses.push('(c.account_scope IS NULL OR c.account_scope = ?)');
      args.push(opts.accountScope);
    }
    if (opts?.directoryId) {
      clauses.push('(c.directory_id IS NULL OR c.directory_id = ?)');
      args.push(opts.directoryId);
    }
    if (opts?.pageId) {
      clauses.push('c.page_id = ?');
      args.push(opts.pageId);
    }
    if (opts?.jobId) {
      clauses.push('c.job_id = ?');
      args.push(opts.jobId);
    }
    const limit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 30)));
    args.push(limit);
    const rows = this.db
      .prepare(
        `SELECT c.*
         FROM export_item_checkpoints c
         LEFT JOIN export_jobs j ON j.id = c.job_id
         WHERE ${clauses.join(' AND ')}
           AND (j.id IS NULL OR j.status != 'stopped')
         ORDER BY c.updated_at_ms DESC
         LIMIT ?`,
      )
      .all(...args);
    return rows.map((r) => this.mapCheckpointRow(r)).filter((cp) => cp.posts.length > 0);
  }

  /**
   * Settles a recoverable checkpoint's converged candidate posts into `exported_posts` with
   * strict `(platform, post_id)` deduplication, refusing to revive manually `stopped` jobs.
   */
  recoverCheckpointToLocalExportedPosts(itemId: string): {
    readonly ok: boolean;
    readonly reason?: string;
    readonly checkpoint: ExportItemCheckpointRecord | null;
    readonly insertedCount: number;
    readonly deduplicatedCount: number;
  } {
    const cp = this.getItemCheckpoint(itemId);
    if (!cp) {
      return {
        ok: false,
        reason: 'CHECKPOINT_NOT_FOUND',
        checkpoint: null,
        insertedCount: 0,
        deduplicatedCount: 0,
      };
    }
    const parentJob = this.getJob(cp.jobId);
    if (parentJob && parentJob.status === 'stopped') {
      return {
        ok: false,
        reason: 'JOB_STOPPED_IRREVERSIBLE',
        checkpoint: cp,
        insertedCount: 0,
        deduplicatedCount: 0,
      };
    }
    if (cp.status !== 'recoverable' && cp.status !== 'interrupted') {
      return {
        ok: false,
        reason: `CHECKPOINT_NOT_RECOVERABLE:${cp.status}`,
        checkpoint: cp,
        insertedCount: 0,
        deduplicatedCount: 0,
      };
    }

    let insertedCount = 0;
    let deduplicatedCount = 0;
    const seen = new Set<string>();
    for (const post of cp.posts) {
      const key = `${post.platform}:${post.postId.trim()}`;
      if (!post.postId.trim() || seen.has(key)) {
        deduplicatedCount += 1;
        continue;
      }
      seen.add(key);
      const existed = this.db
        .prepare('SELECT 1 AS hit FROM exported_posts WHERE platform = ? AND post_id = ? LIMIT 1')
        .get(post.platform, post.postId.trim());
      if (existed) {
        deduplicatedCount += 1;
      } else {
        insertedCount += 1;
      }
      this.upsertPost(post, cp.jobId, []);
    }

    const now = Date.now();
    this.db
      .prepare(
        `UPDATE export_item_checkpoints
         SET status = 'completed',
             settled_at_ms = ?,
             updated_at_ms = ?
         WHERE item_id = ?`,
      )
      .run(now, now, itemId);

    return {
      ok: true,
      checkpoint: this.getItemCheckpoint(itemId),
      insertedCount,
      deduplicatedCount,
    };
  }

  markItemCheckpointStatus(
    itemId: string,
    status: ExportItemCheckpointStatus,
    lastError?: string | null,
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE export_item_checkpoints
         SET status = ?,
             last_error = COALESCE(?, last_error),
             settled_at_ms = CASE WHEN ? IN ('completed', 'dismissed') THEN ? ELSE settled_at_ms END,
             updated_at_ms = ?
         WHERE item_id = ?`,
      )
      .run(status, lastError ?? null, status, now, now, itemId);
  }

  upsertPost(
    post: UnifiedPostRecord,
    jobId: string,
    warnings: readonly string[] = [],
  ): StoredPostRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO exported_posts (
          job_id, platform, post_id, post_url, published_at_iso, published_at_epoch_ms,
          image_urls_json, hosted_image_url, likes_count, comments_count, shares_count, views_count,
          content_text, content_text_translated, ocr_text, ocr_text_translated,
          audio_text, audio_text_translated, post_type, origin_type, edited_status,
          author_id, author_name, source_type, source_url, raw_packet_source,
          captured_at_ms, warnings_json, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, post_id) DO UPDATE SET
          job_id = excluded.job_id,
          post_url = CASE WHEN length(excluded.post_url) > 0 THEN excluded.post_url ELSE exported_posts.post_url END,
          published_at_iso = COALESCE(excluded.published_at_iso, exported_posts.published_at_iso),
          published_at_epoch_ms = COALESCE(excluded.published_at_epoch_ms, exported_posts.published_at_epoch_ms),
          image_urls_json = CASE WHEN excluded.image_urls_json != '[]' THEN excluded.image_urls_json ELSE exported_posts.image_urls_json END,
          hosted_image_url = COALESCE(NULLIF(excluded.hosted_image_url, ''), exported_posts.hosted_image_url),
          likes_count = COALESCE(excluded.likes_count, exported_posts.likes_count),
          comments_count = COALESCE(excluded.comments_count, exported_posts.comments_count),
          shares_count = COALESCE(excluded.shares_count, exported_posts.shares_count),
          views_count = COALESCE(excluded.views_count, exported_posts.views_count),
          content_text = CASE WHEN length(excluded.content_text) > 0 THEN excluded.content_text ELSE exported_posts.content_text END,
          content_text_translated = CASE WHEN length(trim(excluded.content_text_translated)) > 0 THEN excluded.content_text_translated ELSE exported_posts.content_text_translated END,
          ocr_text = CASE WHEN length(trim(excluded.ocr_text)) > 0 THEN excluded.ocr_text ELSE exported_posts.ocr_text END,
          ocr_text_translated = CASE WHEN length(trim(excluded.ocr_text_translated)) > 0 THEN excluded.ocr_text_translated ELSE exported_posts.ocr_text_translated END,
          audio_text = CASE WHEN length(trim(excluded.audio_text)) > 0 THEN excluded.audio_text ELSE exported_posts.audio_text END,
          audio_text_translated = CASE WHEN length(trim(excluded.audio_text_translated)) > 0 THEN excluded.audio_text_translated ELSE exported_posts.audio_text_translated END,
          post_type = excluded.post_type,
          origin_type = CASE WHEN excluded.origin_type != '无法识别' THEN excluded.origin_type ELSE exported_posts.origin_type END,
          edited_status = CASE WHEN excluded.edited_status != '无法识别' THEN excluded.edited_status ELSE exported_posts.edited_status END,
          author_id = CASE WHEN length(excluded.author_id) > 0 THEN excluded.author_id ELSE exported_posts.author_id END,
          author_name = CASE WHEN length(excluded.author_name) > 0 THEN excluded.author_name ELSE exported_posts.author_name END,
          source_type = excluded.source_type,
          source_url = excluded.source_url,
          raw_packet_source = excluded.raw_packet_source,
          captured_at_ms = excluded.captured_at_ms,
          warnings_json = excluded.warnings_json,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        jobId,
        post.platform,
        post.postId,
        post.postUrl,
        post.publishedAtIso,
        post.publishedAtEpochMs,
        JSON.stringify(post.imageUrls),
        post.hostedImageUrl,
        post.likesCount,
        post.commentsCount,
        post.sharesCount,
        post.viewsCount,
        post.contentText,
        post.contentTextTranslated,
        post.ocrText,
        post.ocrTextTranslated,
        post.audioText,
        post.audioTextTranslated,
        post.postType,
        post.originType,
        post.editedStatus,
        post.authorId ?? '',
        post.authorName ?? '',
        post.sourceType ?? 'profile',
        post.sourceUrl ?? '',
        post.rawPacketSource ?? 'unknown',
        post.capturedAtMs ?? now,
        JSON.stringify(warnings),
        now,
      );

    const saved = this.db
      .prepare('SELECT * FROM exported_posts WHERE platform = ? AND post_id = ?')
      .get(post.platform, post.postId);
    if (!saved) {
      throw Error(`FAILED_TO_READ_UPSERTED_POST:${post.platform}:${post.postId}`);
    }
    return mapPostRow(saved);
  }

  listPosts(options?: {
    jobId?: string;
    platform?: PostPlatform;
    limit?: number;
  }): StoredPostRecord[] {
    const limit = Math.max(1, Math.min(5000, options?.limit ?? 500));
    if (options?.jobId && options?.platform) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE job_id = ? AND platform = ? ORDER BY COALESCE(published_at_epoch_ms, captured_at_ms) DESC, id DESC LIMIT ?',
        )
        .all(options.jobId, options.platform, limit)
        .map(mapPostRow);
    }
    if (options?.jobId) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE job_id = ? ORDER BY COALESCE(published_at_epoch_ms, captured_at_ms) DESC, id DESC LIMIT ?',
        )
        .all(options.jobId, limit)
        .map(mapPostRow);
    }
    if (options?.platform) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE platform = ? ORDER BY updated_at_ms DESC, id DESC LIMIT ?',
        )
        .all(options.platform, limit)
        .map(mapPostRow);
    }
    return this.db
      .prepare('SELECT * FROM exported_posts ORDER BY updated_at_ms DESC, id DESC LIMIT ?')
      .all(limit)
      .map(mapPostRow);
  }

  listPostsPage(options?: {
    jobId?: string;
    platform?: PostPlatform;
    offset?: number;
    limit?: number;
  }): StoredPostRecord[] {
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
    const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
    if (options?.jobId && options?.platform) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE job_id = ? AND platform = ? ORDER BY COALESCE(published_at_epoch_ms, captured_at_ms) DESC, id DESC LIMIT ? OFFSET ?',
        )
        .all(options.jobId, options.platform, limit, offset)
        .map(mapPostRow);
    }
    if (options?.jobId) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE job_id = ? ORDER BY COALESCE(published_at_epoch_ms, captured_at_ms) DESC, id DESC LIMIT ? OFFSET ?',
        )
        .all(options.jobId, limit, offset)
        .map(mapPostRow);
    }
    if (options?.platform) {
      return this.db
        .prepare(
          'SELECT * FROM exported_posts WHERE platform = ? ORDER BY updated_at_ms DESC, id DESC LIMIT ? OFFSET ?',
        )
        .all(options.platform, limit, offset)
        .map(mapPostRow);
    }
    return this.db
      .prepare('SELECT * FROM exported_posts ORDER BY updated_at_ms DESC, id DESC LIMIT ? OFFSET ?')
      .all(limit, offset)
      .map(mapPostRow);
  }

  countPosts(options?: { jobId?: string; platform?: PostPlatform }): number {
    let row: Record<string, unknown> | undefined;
    if (options?.jobId && options?.platform) {
      row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM exported_posts WHERE job_id = ? AND platform = ?')
        .get(options.jobId, options.platform);
    } else if (options?.jobId) {
      row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM exported_posts WHERE job_id = ?')
        .get(options.jobId);
    } else if (options?.platform) {
      row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM exported_posts WHERE platform = ?')
        .get(options.platform);
    } else {
      row = this.db.prepare('SELECT COUNT(*) AS cnt FROM exported_posts').get();
    }
    return asInt(row?.cnt, 0);
  }

  summarizeJobItems(jobId: string): {
    total: number;
    pending: number;
    running: number;
    completed: number;
    failed: number;
    skipped: number;
    verificationRequired: number;
    loginRequired: number;
  } {
    const rows = this.db
      .prepare(
        'SELECT status, COUNT(*) AS cnt FROM export_job_items WHERE job_id = ? GROUP BY status',
      )
      .all(jobId);
    const summary = {
      total: 0,
      pending: 0,
      running: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      verificationRequired: 0,
      loginRequired: 0,
    };
    for (const row of rows) {
      const cnt = asInt(row.cnt, 0);
      summary.total += cnt;
      const st = asStr(row.status);
      if (st === 'pending') summary.pending += cnt;
      else if (st === 'running') summary.running += cnt;
      else if (st === 'completed') summary.completed += cnt;
      else if (st === 'failed') summary.failed += cnt;
      else if (st === 'skipped') summary.skipped += cnt;
      else if (st === 'verification_required') summary.verificationRequired += cnt;
      else if (st === 'login_required') summary.loginRequired += cnt;
    }
    return summary;
  }

  listPresets(): ExportPreset[] {
    return this.db
      .prepare('SELECT * FROM export_presets ORDER BY is_builtin DESC, updated_at_ms DESC')
      .all()
      .map(mapPresetRow);
  }

  getPreset(id: string): ExportPreset | null {
    const row = this.db.prepare('SELECT * FROM export_presets WHERE id = ?').get(id);
    return row ? mapPresetRow(row) : null;
  }

  savePreset(input: {
    id?: string;
    name: string;
    columns: readonly ExportPresetColumn[];
  }): ExportPreset {
    const now = Date.now();
    const id =
      input.id && input.id !== STANDARD_17_PRESET_ID ? input.id : `preset-${now.toString(36)}`;
    const existing = this.getPreset(id);
    const createdAtMs = existing ? existing.createdAtMs : now;
    this.db
      .prepare(
        `INSERT INTO export_presets (id, name, is_builtin, columns_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           columns_json = excluded.columns_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(id, input.name, JSON.stringify(input.columns), createdAtMs, now);
    const saved = this.getPreset(id);
    if (!saved) throw Error(`FAILED_TO_SAVE_PRESET:${id}`);
    return saved;
  }

  listWorkflowPresets(mode?: WorkflowMode): WorkflowPreset[] {
    if (mode) {
      return this.db
        .prepare(
          'SELECT * FROM export_workflow_presets WHERE workflow_mode = ? ORDER BY updated_at_ms DESC',
        )
        .all(mode)
        .map(mapWorkflowPresetRow);
    }
    return this.db
      .prepare('SELECT * FROM export_workflow_presets ORDER BY updated_at_ms DESC')
      .all()
      .map(mapWorkflowPresetRow);
  }

  getWorkflowPreset(id: string): WorkflowPreset | null {
    const row = this.db.prepare('SELECT * FROM export_workflow_presets WHERE id = ?').get(id);
    return row ? mapWorkflowPresetRow(row) : null;
  }

  saveWorkflowPreset(input: SaveWorkflowPresetRequest): WorkflowPreset {
    const now = Date.now();
    const id = input.id && input.id.trim() ? input.id.trim() : `wf-${now.toString(36)}`;
    const existing = this.getWorkflowPreset(id);
    const createdAtMs = existing ? existing.createdAtMs : now;
    this.db
      .prepare(
        `INSERT INTO export_workflow_presets (id, name, workflow_mode, config_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           workflow_mode = excluded.workflow_mode,
           config_json = excluded.config_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(id, input.name, input.workflowMode, JSON.stringify(input.config), createdAtMs, now);
    const saved = this.getWorkflowPreset(id);
    if (!saved) throw Error(`FAILED_TO_SAVE_WORKFLOW_PRESET:${id}`);
    return saved;
  }

  deleteWorkflowPreset(id: string): boolean {
    const res = this.db.prepare('DELETE FROM export_workflow_presets WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listCarrierRules(): CarrierCapabilityRule[] {
    const rows = this.db
      .prepare('SELECT * FROM export_carrier_rules ORDER BY updated_at_ms DESC')
      .all();
    return rows.map((row) => ({
      profileId: asStr(row.profile_id),
      platforms: parseJsonSafe(
        row.platforms_json,
        CarrierPlatformFlagsSchema,
        CarrierPlatformFlagsSchema.parse({}),
      ),
      capabilities: parseJsonSafe(
        row.capabilities_json,
        CarrierCapabilityFlagsSchema,
        CarrierCapabilityFlagsSchema.parse({}),
      ),
      updatedAtMs: asInt(row.updated_at_ms, 0),
    }));
  }

  saveCarrierRules(rules: readonly CarrierCapabilityRule[]): CarrierCapabilityRule[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM export_carrier_rules').run();
    const stmt = this.db.prepare(
      `INSERT INTO export_carrier_rules (profile_id, platforms_json, capabilities_json, updated_at_ms)
       VALUES (?, ?, ?, ?)`,
    );
    for (const rule of rules) {
      stmt.run(
        rule.profileId,
        JSON.stringify(rule.platforms),
        JSON.stringify(rule.capabilities),
        now,
      );
    }
    return this.listCarrierRules();
  }
}
