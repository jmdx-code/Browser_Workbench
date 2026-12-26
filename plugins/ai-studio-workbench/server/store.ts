import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  DEFAULT_FREE_STUDIO_MODELS,
  filterFreeChatStudioModels,
} from './model-and-cooldown-guard.js';
import {
  SharedStudioSettingsSchema,
  type ClassifierJobRequest,
  type OrganizerJobRequest,
  type SharedStudioSettings,
  type SharedStudioSettingsPatch,
  type StudioJobKind,
  type StudioJobLogRecord,
  type StudioJobRecord,
  type StudioJobRowRecord,
  type StudioJobStatus,
  type StudioModelOption,
  type StudioRowStats,
  stripUndefined,
} from './types.js';

const SETTINGS_KEY = 'shared';

const DEFAULT_FALLBACK_MODELS: readonly StudioModelOption[] = DEFAULT_FREE_STUDIO_MODELS;

export class AiStudioStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_settings (
        key TEXT PRIMARY KEY,
        json_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_models_cache (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        paid INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        config_json TEXT NOT NULL,
        sheet_title TEXT NOT NULL DEFAULT '',
        total_rows INTEGER NOT NULL DEFAULT 0,
        current_row INTEGER NOT NULL DEFAULT 0,
        processed_rows INTEGER NOT NULL DEFAULT 0,
        skipped_rows INTEGER NOT NULL DEFAULT 0,
        failed_rows INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS studio_job_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_profile_accounts (
        profile_id TEXT PRIMARY KEY,
        google_email TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_job_rows (
        job_id TEXT NOT NULL,
        row_number INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        input_preview TEXT NOT NULL DEFAULT '',
        output_primary TEXT NOT NULL DEFAULT '',
        output_secondary TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (job_id, row_number)
      );

      CREATE INDEX IF NOT EXISTS idx_studio_logs_job ON studio_job_logs(job_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_studio_rows_updated ON studio_job_rows(updated_at_ms DESC, row_number ASC);
    `);

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM studio_models_cache').get();
    if (Number(countRow?.cnt ?? 0) === 0) {
      this.saveCachedModels(DEFAULT_FALLBACK_MODELS);
    } else {
      const legacyDefaultRow = this.db
        .prepare("SELECT id FROM studio_models_cache WHERE id = 'gemini-3.5-flash-lite'")
        .get();
      const hasCurrentDefault = this.db
        .prepare("SELECT id FROM studio_models_cache WHERE id = 'gemini-3.8-flash'")
        .get();
      if (legacyDefaultRow && !hasCurrentDefault) {
        this.saveCachedModels(DEFAULT_FALLBACK_MODELS);
      }
    }

    const settingsRow = this.db
      .prepare('SELECT json_value FROM studio_settings WHERE key = ?')
      .get(SETTINGS_KEY);
    if (settingsRow && typeof settingsRow.json_value === 'string') {
      try {
        const parsed = JSON.parse(settingsRow.json_value) as Record<string, unknown>;
        if (parsed.studioModelId === 'gemini-3.5-flash-lite') {
          this.db
            .prepare('UPDATE studio_settings SET json_value = ?, updated_at_ms = ? WHERE key = ?')
            .run(
              JSON.stringify({ ...parsed, studioModelId: 'gemini-3.8-flash' }),
              Date.now(),
              SETTINGS_KEY,
            );
        }
      } catch {
        // Ignore malformed legacy settings JSON
      }
    }
  }

  markStaleRunningJobsStopped(): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE studio_jobs
         SET status = 'stopped',
             last_error = COALESCE(last_error, '工作台重启，任务已停止（已完成行已写入表格）'),
             updated_at_ms = ?,
             finished_at_ms = COALESCE(finished_at_ms, ?)
         WHERE status IN ('queued', 'running')`,
      )
      .run(now, now);
  }

  getSettings(): SharedStudioSettings {
    const row = this.db
      .prepare('SELECT json_value FROM studio_settings WHERE key = ?')
      .get(SETTINGS_KEY);
    if (!row || typeof row.json_value !== 'string') {
      return SharedStudioSettingsSchema.parse({});
    }
    try {
      return SharedStudioSettingsSchema.parse(JSON.parse(row.json_value));
    } catch {
      return SharedStudioSettingsSchema.parse({});
    }
  }

  updateSettings(patch: SharedStudioSettingsPatch): SharedStudioSettings {
    const current = this.getSettings();
    const merged = SharedStudioSettingsSchema.parse({
      ...current,
      ...stripUndefined(patch),
    });
    this.db
      .prepare(
        `INSERT INTO studio_settings(key, json_value, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET json_value = excluded.json_value, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(SETTINGS_KEY, JSON.stringify(merged), Date.now());
    return merged;
  }

  listCachedModels(): StudioModelOption[] {
    const rows = this.db
      .prepare('SELECT id, label, paid FROM studio_models_cache ORDER BY sort_order ASC, id ASC')
      .all();
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      label: String(r.label ?? r.id ?? ''),
      paid: Number(r.paid ?? 0) === 1,
    }));
  }

  listFreeCachedModels(): StudioModelOption[] {
    return filterFreeChatStudioModels(this.listCachedModels());
  }

  saveCachedModels(models: readonly StudioModelOption[]): StudioModelOption[] {
    const now = Date.now();
    this.db.exec('DELETE FROM studio_models_cache');
    const stmt = this.db.prepare(
      `INSERT INTO studio_models_cache(id, label, paid, sort_order, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
    );
    models.forEach((m, idx) => {
      stmt.run(m.id, m.label, m.paid ? 1 : 0, idx, now);
    });
    return this.listCachedModels();
  }

  createJob(job: StudioJobRecord): void {
    this.db
      .prepare(
        `INSERT INTO studio_jobs (
           id, kind, status, config_json, sheet_title, total_rows, current_row,
           processed_rows, skipped_rows, failed_rows, message, last_error,
           created_at_ms, updated_at_ms, finished_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.kind,
        job.status,
        JSON.stringify(job.config),
        job.sheetTitle,
        job.totalRows,
        job.currentRow,
        job.processedRows,
        job.skippedRows,
        job.failedRows,
        job.message,
        job.lastError,
        job.createdAtMs,
        job.updatedAtMs,
        job.finishedAtMs,
      );
  }

  updateJob(
    jobId: string,
    patch: {
      status?: StudioJobStatus;
      sheetTitle?: string;
      totalRows?: number;
      currentRow?: number;
      processedRows?: number;
      skippedRows?: number;
      failedRows?: number;
      message?: string;
      lastError?: string | null;
      finishedAtMs?: number | null;
    },
  ): void {
    const sets: string[] = ['updated_at_ms = ?'];
    const params: Array<string | number | null> = [Date.now()];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.sheetTitle !== undefined) {
      sets.push('sheet_title = ?');
      params.push(patch.sheetTitle);
    }
    if (patch.totalRows !== undefined) {
      sets.push('total_rows = ?');
      params.push(patch.totalRows);
    }
    if (patch.currentRow !== undefined) {
      sets.push('current_row = ?');
      params.push(patch.currentRow);
    }
    if (patch.processedRows !== undefined) {
      sets.push('processed_rows = ?');
      params.push(patch.processedRows);
    }
    if (patch.skippedRows !== undefined) {
      sets.push('skipped_rows = ?');
      params.push(patch.skippedRows);
    }
    if (patch.failedRows !== undefined) {
      sets.push('failed_rows = ?');
      params.push(patch.failedRows);
    }
    if (patch.message !== undefined) {
      sets.push('message = ?');
      params.push(patch.message);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(patch.lastError);
    }
    if (patch.finishedAtMs !== undefined) {
      sets.push('finished_at_ms = ?');
      params.push(patch.finishedAtMs);
    }
    params.push(jobId);
    this.db.prepare(`UPDATE studio_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  getJob(jobId: string): StudioJobRecord | null {
    const row = this.db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(jobId);
    return row ? this.mapJobRow(row) : null;
  }

  listJobs(limit = 30): StudioJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM studio_jobs ORDER BY created_at_ms DESC LIMIT ?')
      .all(limit);
    return rows.map((r) => this.mapJobRow(r));
  }

  deleteJob(jobId: string): boolean {
    this.db.prepare('DELETE FROM studio_job_logs WHERE job_id = ?').run(jobId);
    this.db.prepare('DELETE FROM studio_job_rows WHERE job_id = ?').run(jobId);
    const res = this.db.prepare('DELETE FROM studio_jobs WHERE id = ?').run(jobId);
    return Number(res.changes) > 0;
  }

  upsertJobRows(rows: readonly StudioJobRowRecord[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO studio_job_rows (
         job_id, row_number, kind, status, input_preview, output_primary, output_secondary, error_message, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, row_number) DO UPDATE SET
         kind = excluded.kind,
         status = excluded.status,
         input_preview = excluded.input_preview,
         output_primary = excluded.output_primary,
         output_secondary = excluded.output_secondary,
         error_message = excluded.error_message,
         updated_at_ms = excluded.updated_at_ms`,
    );
    for (const r of rows) {
      stmt.run(
        r.jobId,
        r.rowNumber,
        r.kind,
        r.status,
        r.inputPreview.slice(0, 300),
        r.outputPrimary.slice(0, 800),
        r.outputSecondary.slice(0, 800),
        r.errorMessage.slice(0, 400),
        r.updatedAtMs,
      );
    }
  }

  listJobRows(options?: { jobId?: string; offset?: number; limit?: number }): StudioJobRowRecord[] {
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(500, Math.max(1, options?.limit ?? 100));
    const jobId = options?.jobId?.trim();
    const rawRows = jobId
      ? this.db
          .prepare(
            `SELECT * FROM studio_job_rows WHERE job_id = ? ORDER BY row_number ASC LIMIT ? OFFSET ?`,
          )
          .all(jobId, limit, offset)
      : this.db
          .prepare(
            `SELECT * FROM studio_job_rows ORDER BY updated_at_ms DESC, row_number ASC LIMIT ? OFFSET ?`,
          )
          .all(limit, offset);
    return rawRows.map((r) => ({
      jobId: String(r.job_id ?? ''),
      rowNumber: Number(r.row_number ?? 0),
      kind: (r.kind === 'classify' ? 'classify' : 'organize') as StudioJobKind,
      status: r.status === 'failed' ? 'failed' : 'done',
      inputPreview: String(r.input_preview ?? ''),
      outputPrimary: String(r.output_primary ?? ''),
      outputSecondary: String(r.output_secondary ?? ''),
      errorMessage: String(r.error_message ?? ''),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    }));
  }

  countJobRows(jobId?: string): number {
    const clean = jobId?.trim();
    const row = clean
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM studio_job_rows WHERE job_id = ?').get(clean)
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM studio_job_rows').get();
    return Number(row?.cnt ?? 0);
  }

  getRowStats(jobId?: string): StudioRowStats {
    const clean = jobId?.trim();
    const row = clean
      ? this.db
          .prepare(
            `SELECT COUNT(*) AS total,
                    SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS succeeded,
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
             FROM studio_job_rows WHERE job_id = ?`,
          )
          .get(clean)
      : this.db
          .prepare(
            `SELECT COUNT(*) AS total,
                    SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS succeeded,
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
             FROM studio_job_rows`,
          )
          .get();
    return {
      total: Number(row?.total ?? 0),
      succeeded: Number(row?.succeeded ?? 0),
      failed: Number(row?.failed ?? 0),
    };
  }

  upsertProfileAccount(profileId: string, googleEmail: string): void {
    const cleanId = profileId.trim();
    const cleanEmail = googleEmail.trim();
    if (!cleanId || !cleanEmail) return;
    this.db
      .prepare(
        `INSERT INTO studio_profile_accounts(profile_id, google_email, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET google_email = excluded.google_email, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(cleanId, cleanEmail, Date.now());
  }

  listProfileAccounts(): Map<string, string> {
    const rows = this.db
      .prepare('SELECT profile_id, google_email FROM studio_profile_accounts')
      .all();
    const out = new Map<string, string>();
    for (const row of rows) {
      const pid = String(row.profile_id ?? '').trim();
      const email = String(row.google_email ?? '').trim();
      if (pid && email) out.set(pid, email);
    }
    return out;
  }

  appendLog(jobId: string, level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    this.db
      .prepare(
        `INSERT INTO studio_job_logs(job_id, level, message, created_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(jobId, level, message, Date.now());
  }

  listLogs(jobId?: string, limit = 80): StudioJobLogRecord[] {
    const rows = jobId
      ? this.db
          .prepare('SELECT * FROM studio_job_logs WHERE job_id = ? ORDER BY id DESC LIMIT ?')
          .all(jobId, limit)
      : this.db.prepare('SELECT * FROM studio_job_logs ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => ({
      id: Number(r.id ?? 0),
      jobId: String(r.job_id ?? ''),
      level: r.level === 'WARN' ? 'WARN' : r.level === 'ERROR' ? 'ERROR' : ('INFO' as 'INFO'),
      message: String(r.message ?? ''),
      createdAtMs: Number(r.created_at_ms ?? 0),
    }));
  }

  private mapJobRow(row: Record<string, unknown>): StudioJobRecord {
    return {
      id: String(row.id ?? ''),
      kind: (row.kind === 'classify' ? 'classify' : 'organize') as StudioJobKind,
      status: String(row.status ?? 'stopped') as StudioJobStatus,
      config: JSON.parse(String(row.config_json ?? '{}')) as
        OrganizerJobRequest | ClassifierJobRequest,
      sheetTitle: String(row.sheet_title ?? ''),
      totalRows: Number(row.total_rows ?? 0),
      currentRow: Number(row.current_row ?? 0),
      processedRows: Number(row.processed_rows ?? 0),
      skippedRows: Number(row.skipped_rows ?? 0),
      failedRows: Number(row.failed_rows ?? 0),
      message: String(row.message ?? ''),
      lastError: typeof row.last_error === 'string' ? row.last_error : null,
      createdAtMs: Number(row.created_at_ms ?? 0),
      updatedAtMs: Number(row.updated_at_ms ?? 0),
      finishedAtMs: typeof row.finished_at_ms === 'number' ? row.finished_at_ms : null,
    };
  }
}
