import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  NotebookLmSettingsSchema,
  type NotebookLmJobRecord,
  type NotebookLmLogRecord,
  type NotebookLmSettings,
  type NotebookLmSettingsPatch,
  type TranscriptTaskResult,
  type WorkspaceRowPhase,
  type WorkspaceRowRecord,
  detectMediaProviderFromUrl,
  mergeNotebookLmSettings,
  normalizeMediaUrl,
} from './types.js';

const SETTINGS_KEY = 'default';

export class NotebookLmStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nlm_settings (
        key TEXT PRIMARY KEY,
        json_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nlm_jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        download_engine TEXT NOT NULL,
        transcode_mode TEXT NOT NULL,
        enable_translation INTEGER NOT NULL DEFAULT 1,
        target_lang TEXT NOT NULL,
        total_items INTEGER NOT NULL DEFAULT 0,
        completed_items INTEGER NOT NULL DEFAULT 0,
        failed_items INTEGER NOT NULL DEFAULT 0,
        write_to_sheet INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        results_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS nlm_job_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nlm_workspace_rows (
        row_id TEXT PRIMARY KEY,
        display_id TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        source_id TEXT NOT NULL DEFAULT '',
        notebook_id TEXT NOT NULL DEFAULT '',
        profile_id TEXT NOT NULL DEFAULT '',
        engine_used TEXT NOT NULL DEFAULT '',
        transcript TEXT NOT NULL DEFAULT '',
        translation TEXT NOT NULL DEFAULT '',
        phase TEXT NOT NULL DEFAULT 'pending',
        translation_phase TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        registered_key TEXT NOT NULL DEFAULT '',
        locked INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nlm_google_accounts (
        profile_id TEXT PRIMARY KEY,
        google_email TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nlm_profile_notebooks (
        profile_id TEXT PRIMARY KEY,
        notebook_id TEXT NOT NULL,
        notebook_url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nlm_logs_job ON nlm_job_logs(job_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_nlm_ws_rows_order ON nlm_workspace_rows(sort_order ASC, created_at_ms ASC);
    `);
  }

  markStaleRunningJobsStopped(): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE nlm_jobs
         SET status = 'stopped',
             error = COALESCE(error, '工作台重启，未完成任务已停止（已转录结果已保存）'),
             updated_at = ?,
             finished_at = COALESCE(finished_at, ?)
         WHERE status IN ('queued', 'running')`,
      )
      .run(nowIso, nowIso);
    const nowMs = Date.now();
    this.db
      .prepare(
        `UPDATE nlm_workspace_rows
         SET phase = CASE WHEN phase = 'working' THEN 'pending' ELSE phase END,
             translation_phase = CASE WHEN translation_phase = 'working' THEN 'pending' ELSE translation_phase END,
             updated_at_ms = ?
         WHERE phase = 'working' OR translation_phase = 'working'`,
      )
      .run(nowMs);
  }

  getSettings(): NotebookLmSettings {
    const row = this.db
      .prepare('SELECT json_value FROM nlm_settings WHERE key = ?')
      .get(SETTINGS_KEY);
    if (!row || typeof row['json_value'] !== 'string') {
      return NotebookLmSettingsSchema.parse({});
    }
    try {
      const raw = JSON.parse(row['json_value']) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const { importBatchSize: _legacyImportBatchSize, ...clean } = raw as Record<
          string,
          unknown
        >;
        return NotebookLmSettingsSchema.parse(clean);
      }
      return NotebookLmSettingsSchema.parse(raw);
    } catch {
      return NotebookLmSettingsSchema.parse({});
    }
  }

  updateSettings(patch: NotebookLmSettingsPatch): NotebookLmSettings {
    const next = mergeNotebookLmSettings(this.getSettings(), patch);
    this.db
      .prepare(
        `INSERT INTO nlm_settings (key, json_value, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET json_value = excluded.json_value, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(SETTINGS_KEY, JSON.stringify(next), Date.now());
    return next;
  }

  insertJob(job: NotebookLmJobRecord): void {
    this.db
      .prepare(
        `INSERT INTO nlm_jobs (
          id, title, status, download_engine, transcode_mode, enable_translation,
          target_lang, total_items, completed_items, failed_items, write_to_sheet,
          error, results_json, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.title,
        job.status,
        job.downloadEngine,
        job.transcodeMode,
        job.enableTranslation ? 1 : 0,
        job.targetLang,
        job.totalItems,
        job.completedItems,
        job.failedItems,
        job.writeToSheet ? 1 : 0,
        job.error ?? null,
        JSON.stringify(job.results),
        job.createdAt,
        job.updatedAt,
        job.finishedAt ?? null,
      );
  }

  updateJob(
    jobId: string,
    patch: {
      status?: NotebookLmJobRecord['status'];
      completedItems?: number;
      failedItems?: number;
      error?: string | null;
      results?: TranscriptTaskResult[];
      finishedAt?: string | null;
    },
  ): void {
    const current = this.getJob(jobId);
    if (!current) {
      return;
    }
    const next: NotebookLmJobRecord = {
      ...current,
      status: patch.status ?? current.status,
      completedItems: patch.completedItems ?? current.completedItems,
      failedItems: patch.failedItems ?? current.failedItems,
      error: patch.error === undefined ? current.error : (patch.error ?? undefined),
      results: patch.results ?? current.results,
      updatedAt: new Date().toISOString(),
      finishedAt:
        patch.finishedAt === undefined ? current.finishedAt : (patch.finishedAt ?? undefined),
    };
    this.db
      .prepare(
        `UPDATE nlm_jobs
         SET status = ?, completed_items = ?, failed_items = ?, error = ?,
             results_json = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        next.status,
        next.completedItems,
        next.failedItems,
        next.error ?? null,
        JSON.stringify(next.results),
        next.updatedAt,
        next.finishedAt ?? null,
        jobId,
      );
  }

  getJob(jobId: string): NotebookLmJobRecord | null {
    const row = this.db.prepare('SELECT * FROM nlm_jobs WHERE id = ?').get(jobId);
    return row ? this.mapJobRow(row) : null;
  }

  listJobs(limit = 30): NotebookLmJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM nlm_jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit);
    return rows.map((row) => this.mapJobRow(row));
  }

  deleteJob(jobId: string): void {
    this.db.prepare('DELETE FROM nlm_job_logs WHERE job_id = ?').run(jobId);
    this.db.prepare('DELETE FROM nlm_jobs WHERE id = ?').run(jobId);
  }

  appendLog(jobId: string, level: 'info' | 'warn' | 'error', message: string): void {
    this.db
      .prepare('INSERT INTO nlm_job_logs (job_id, level, message, created_at) VALUES (?, ?, ?, ?)')
      .run(jobId, level, message, new Date().toISOString());
  }

  listLogs(jobId: string, limit = 150): NotebookLmLogRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, job_id, level, message, created_at FROM nlm_job_logs WHERE job_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(jobId, limit);
    return rows.map((row) => ({
      id: Number(row['id'] ?? 0),
      jobId: String(row['job_id'] ?? ''),
      level: (row['level'] as 'info' | 'warn' | 'error') ?? 'info',
      message: String(row['message'] ?? ''),
      createdAt: String(row['created_at'] ?? ''),
    }));
  }

  upsertGoogleAccount(profileId: string, googleEmail: string): void {
    const cleanId = profileId.trim();
    const cleanEmail = googleEmail.trim();
    if (!cleanId || !cleanEmail) return;
    this.db
      .prepare(
        `INSERT INTO nlm_google_accounts(profile_id, google_email, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET google_email = excluded.google_email, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(cleanId, cleanEmail, Date.now());
  }

  listGoogleAccounts(): Map<string, string> {
    const rows = this.db.prepare('SELECT profile_id, google_email FROM nlm_google_accounts').all();
    const out = new Map<string, string>();
    for (const row of rows) {
      const pid = String(row['profile_id'] ?? '').trim();
      const email = String(row['google_email'] ?? '').trim();
      if (pid && email) out.set(pid, email);
    }
    return out;
  }

  getProfileNotebook(
    profileId: string,
  ): { profileId: string; notebookId: string; notebookUrl: string; title: string } | null {
    const cleanId = profileId.trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare(
        'SELECT profile_id, notebook_id, notebook_url, title FROM nlm_profile_notebooks WHERE profile_id = ?',
      )
      .get(cleanId);
    if (!row) return null;
    const notebookId = String(row['notebook_id'] ?? '').trim();
    if (!notebookId) return null;
    return {
      profileId: cleanId,
      notebookId,
      notebookUrl: String(row['notebook_url'] ?? '').trim(),
      title: String(row['title'] ?? '').trim(),
    };
  }

  listProfileNotebooks(): Map<
    string,
    { profileId: string; notebookId: string; notebookUrl: string; title: string }
  > {
    const rows = this.db
      .prepare('SELECT profile_id, notebook_id, notebook_url, title FROM nlm_profile_notebooks')
      .all();
    const out = new Map<
      string,
      { profileId: string; notebookId: string; notebookUrl: string; title: string }
    >();
    for (const row of rows) {
      const pid = String(row['profile_id'] ?? '').trim();
      const nbId = String(row['notebook_id'] ?? '').trim();
      if (pid && nbId) {
        out.set(pid, {
          profileId: pid,
          notebookId: nbId,
          notebookUrl: String(row['notebook_url'] ?? '').trim(),
          title: String(row['title'] ?? '').trim(),
        });
      }
    }
    return out;
  }

  upsertProfileNotebook(params: {
    profileId: string;
    notebookId: string;
    notebookUrl: string;
    title?: string;
  }): void {
    const cleanPid = params.profileId.trim();
    const cleanNb = params.notebookId.trim();
    if (!cleanPid || !cleanNb) return;
    this.db
      .prepare(
        `INSERT INTO nlm_profile_notebooks(profile_id, notebook_id, notebook_url, title, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           notebook_id = excluded.notebook_id,
           notebook_url = excluded.notebook_url,
           title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE nlm_profile_notebooks.title END,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(cleanPid, cleanNb, params.notebookUrl.trim(), (params.title ?? '').trim(), Date.now());
  }

  listWorkspaceRows(): WorkspaceRowRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM nlm_workspace_rows ORDER BY sort_order ASC, created_at_ms ASC')
      .all();
    return rows.map((r) => this.mapWorkspaceRow(r));
  }

  countWorkspaceRows(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM nlm_workspace_rows').get();
    return Number(row?.['cnt'] ?? 0);
  }

  listWorkspaceRowsPage(offset: number, limit: number): WorkspaceRowRecord[] {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        'SELECT * FROM nlm_workspace_rows ORDER BY sort_order ASC, created_at_ms ASC LIMIT ? OFFSET ?',
      )
      .all(safeLimit, safeOffset);
    return rows.map((r) => this.mapWorkspaceRow(r));
  }

  getWorkspaceRowStats(): { total: number; succeeded: number; failed: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN phase = 'done' AND transcript <> '' AND (error = '' OR error IS NULL) THEN 1 ELSE 0 END), 0) AS succeeded,
           COALESCE(SUM(CASE WHEN phase = 'failed' OR (error <> '' AND error IS NOT NULL) THEN 1 ELSE 0 END), 0) AS failed
         FROM nlm_workspace_rows`,
      )
      .get();
    return {
      total: Number(row?.['total'] ?? 0),
      succeeded: Number(row?.['succeeded'] ?? 0),
      failed: Number(row?.['failed'] ?? 0),
    };
  }

  upsertWorkspaceRows(
    items: ReadonlyArray<{
      rowId: string;
      displayId?: string;
      url?: string;
      provider?: WorkspaceRowRecord['provider'];
      sourceId?: string;
      notebookId?: string;
      profileId?: string;
      engineUsed?: WorkspaceRowRecord['engineUsed'];
      transcript?: string;
      translation?: string;
      phase?: WorkspaceRowPhase;
      translationPhase?: WorkspaceRowPhase;
      error?: string;
      registeredKey?: string;
      locked?: boolean;
      sortOrder?: number;
    }>,
  ): WorkspaceRowRecord[] {
    const nowMs = Date.now();
    const existingMap = new Map(this.listWorkspaceRows().map((r) => [r.rowId, r]));
    let maxOrder = 0;
    for (const r of existingMap.values()) {
      if (r.sortOrder > maxOrder) maxOrder = r.sortOrder;
    }

    const stmt = this.db.prepare(
      `INSERT INTO nlm_workspace_rows (
        row_id, display_id, url, provider, source_id, notebook_id, profile_id,
        engine_used, transcript, translation, phase, translation_phase, error,
        registered_key, locked, sort_order, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(row_id) DO UPDATE SET
        display_id = excluded.display_id,
        url = excluded.url,
        provider = excluded.provider,
        source_id = excluded.source_id,
        notebook_id = excluded.notebook_id,
        profile_id = excluded.profile_id,
        engine_used = excluded.engine_used,
        transcript = excluded.transcript,
        translation = excluded.translation,
        phase = excluded.phase,
        translation_phase = excluded.translation_phase,
        error = excluded.error,
        registered_key = excluded.registered_key,
        locked = excluded.locked,
        sort_order = excluded.sort_order,
        updated_at_ms = excluded.updated_at_ms`,
    );

    for (const item of items) {
      const prev = existingMap.get(item.rowId);
      const nextUrl =
        item.url !== undefined ? normalizeMediaUrl(item.url) : normalizeMediaUrl(prev?.url ?? '');
      const inferredProvider =
        item.provider || prev?.provider || detectMediaProviderFromUrl(nextUrl);
      const sortOrder = item.sortOrder ?? prev?.sortOrder ?? ++maxOrder;
      stmt.run(
        item.rowId,
        item.displayId !== undefined ? item.displayId.trim() : (prev?.displayId ?? ''),
        nextUrl,
        inferredProvider,
        item.sourceId ?? prev?.sourceId ?? '',
        item.notebookId ?? prev?.notebookId ?? '',
        item.profileId ?? prev?.profileId ?? '',
        item.engineUsed ?? prev?.engineUsed ?? '',
        item.transcript ?? prev?.transcript ?? '',
        item.translation ?? prev?.translation ?? '',
        item.phase ?? prev?.phase ?? 'pending',
        item.translationPhase ?? prev?.translationPhase ?? 'pending',
        item.error ?? prev?.error ?? '',
        item.registeredKey ?? prev?.registeredKey ?? '',
        item.locked !== undefined ? (item.locked ? 1 : 0) : prev?.locked ? 1 : 0,
        sortOrder,
        prev?.createdAtMs ?? nowMs,
        nowMs,
      );
    }

    return this.listWorkspaceRows();
  }

  updateWorkspaceRow(rowId: string, patch: Partial<Omit<WorkspaceRowRecord, 'rowId'>>): void {
    const rows = this.listWorkspaceRows();
    const current = rows.find((r) => r.rowId === rowId);
    if (!current) return;
    this.upsertWorkspaceRows([{ ...current, ...patch, rowId }]);
  }

  deleteWorkspaceRows(rowIds: readonly string[]): WorkspaceRowRecord[] {
    for (const rowId of rowIds) {
      this.db.prepare('DELETE FROM nlm_workspace_rows WHERE row_id = ?').run(rowId);
    }
    return this.listWorkspaceRows();
  }

  deleteSucceededWorkspaceRows(): WorkspaceRowRecord[] {
    this.db
      .prepare(
        `DELETE FROM nlm_workspace_rows
         WHERE phase = 'done' AND transcript <> '' AND (error = '' OR error IS NULL)`,
      )
      .run();
    return this.listWorkspaceRows();
  }

  clearWorkspaceRows(): WorkspaceRowRecord[] {
    this.db.prepare('DELETE FROM nlm_workspace_rows').run();
    return [];
  }

  private mapWorkspaceRow(row: Record<string, unknown>): WorkspaceRowRecord {
    const phaseRaw = String(row['phase'] ?? 'pending');
    const trPhaseRaw = String(row['translation_phase'] ?? 'pending');
    const normalizePhase = (val: string): WorkspaceRowPhase =>
      val === 'working' || val === 'done' || val === 'failed' ? val : 'pending';
    return {
      rowId: String(row['row_id'] ?? ''),
      displayId: String(row['display_id'] ?? ''),
      url: String(row['url'] ?? ''),
      provider: (String(row['provider'] ?? '') as WorkspaceRowRecord['provider']) || '',
      sourceId: String(row['source_id'] ?? ''),
      notebookId: String(row['notebook_id'] ?? ''),
      profileId: String(row['profile_id'] ?? ''),
      engineUsed: (String(row['engine_used'] ?? '') as WorkspaceRowRecord['engineUsed']) || '',
      transcript: String(row['transcript'] ?? ''),
      translation: String(row['translation'] ?? ''),
      phase: normalizePhase(phaseRaw),
      translationPhase: normalizePhase(trPhaseRaw),
      error: String(row['error'] ?? ''),
      registeredKey: String(row['registered_key'] ?? ''),
      locked: Number(row['locked'] ?? 0) === 1,
      sortOrder: Number(row['sort_order'] ?? 0),
      createdAtMs: Number(row['created_at_ms'] ?? 0),
      updatedAtMs: Number(row['updated_at_ms'] ?? 0),
    };
  }

  private mapJobRow(row: Record<string, unknown>): NotebookLmJobRecord {
    let results: TranscriptTaskResult[] = [];
    try {
      results = JSON.parse(String(row['results_json'] ?? '[]')) as TranscriptTaskResult[];
    } catch {
      results = [];
    }
    return {
      id: String(row['id'] ?? ''),
      title: String(row['title'] ?? ''),
      status: (row['status'] as NotebookLmJobRecord['status']) ?? 'queued',
      downloadEngine: (row['download_engine'] as NotebookLmJobRecord['downloadEngine']) ?? 'auto',
      transcodeMode:
        (row['transcode_mode'] as NotebookLmJobRecord['transcodeMode']) ?? 'audio-only',
      enableTranslation: Number(row['enable_translation'] ?? 1) === 1,
      targetLang: String(row['target_lang'] ?? '简体中文'),
      totalItems: Number(row['total_items'] ?? 0),
      completedItems: Number(row['completed_items'] ?? 0),
      failedItems: Number(row['failed_items'] ?? 0),
      writeToSheet: Number(row['write_to_sheet'] ?? 0) === 1,
      error: typeof row['error'] === 'string' && row['error'] ? row['error'] : undefined,
      results,
      createdAt: String(row['created_at'] ?? ''),
      updatedAt: String(row['updated_at'] ?? ''),
      finishedAt:
        typeof row['finished_at'] === 'string' && row['finished_at']
          ? row['finished_at']
          : undefined,
    };
  }
}
