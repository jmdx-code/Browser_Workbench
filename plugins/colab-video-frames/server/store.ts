import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  ColabFramesConfigSchema,
  stripUndefined,
  type ColabFramesConfig,
  type ColabFramesConfigPatch,
  type FrameExceptionItem,
  type FrameRunSnapshot,
  type FrameRunStatus,
  type UploadReceipt,
} from './types.js';

const CONFIG_KEY = 'config';
const RUN_KEY = 'current';

export function makeIdleRunSnapshot(): FrameRunSnapshot {
  return {
    status: 'idle',
    runId: '',
    sheetTitle: '',
    timeZone: '',
    targetColumnLetter: '',
    totalMatched: 0,
    completedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    currentRow: 0,
    currentStage: '待机',
    waitingReason: '',
    summary: '',
    lastError: null,
    startedAtMs: 0,
    updatedAtMs: 0,
    finishedAtMs: null,
    exceptions: [],
    metrics: {
      colabCalls: 0,
      gyazoUploads: 0,
      gyazoReused: 0,
      sheetsReads: 0,
      sheetsWrites: 0,
    },
  };
}

export class ColabFramesStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_settings (
        key TEXT PRIMARY KEY,
        json_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS current_run (
        key TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_exceptions (
        row_number INTEGER PRIMARY KEY,
        post_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        reason TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_receipts (
        spreadsheet_id TEXT NOT NULL,
        sheet_gid INTEGER NOT NULL,
        post_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        gyazo_url TEXT NOT NULL,
        cols INTEGER NOT NULL,
        ms_json TEXT NOT NULL,
        cell_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (spreadsheet_id, sheet_gid, post_id, source_hash)
      );

      CREATE TABLE IF NOT EXISTS machine_cell_receipts (
        spreadsheet_id TEXT NOT NULL,
        sheet_gid INTEGER NOT NULL,
        post_id TEXT NOT NULL,
        col_index INTEGER NOT NULL,
        cell_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (spreadsheet_id, sheet_gid, post_id, col_index)
      );

      CREATE TABLE IF NOT EXISTS non_video_receipts (
        spreadsheet_id TEXT NOT NULL,
        sheet_gid INTEGER NOT NULL,
        post_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (spreadsheet_id, sheet_gid, post_id, source_hash)
      );
    `);
  }

  markStaleRunStopped(): void {
    const snap = this.getCurrentRun();
    if (snap.status === 'running' || snap.status === 'paused') {
      const next: FrameRunSnapshot = {
        ...snap,
        status: 'stopped',
        currentStage: '已中断',
        waitingReason: '',
        summary: '工作台重启，任务已停止（已写入结果与上传回执已保留，再次开始将自动跳过或复用）',
        updatedAtMs: Date.now(),
        finishedAtMs: Date.now(),
      };
      this.saveCurrentRun(next);
    }
  }

  getConfig(): ColabFramesConfig {
    const row = this.db
      .prepare('SELECT json_value FROM plugin_settings WHERE key = ?')
      .get(CONFIG_KEY);
    if (!row || typeof row['json_value'] !== 'string') {
      return ColabFramesConfigSchema.parse({});
    }
    try {
      return ColabFramesConfigSchema.parse(JSON.parse(row['json_value']));
    } catch {
      return ColabFramesConfigSchema.parse({});
    }
  }

  updateConfig(patch: ColabFramesConfigPatch): ColabFramesConfig {
    const current = this.getConfig();
    const merged = ColabFramesConfigSchema.parse({
      ...current,
      ...stripUndefined(patch),
    });
    this.db
      .prepare(
        `INSERT INTO plugin_settings(key, json_value, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET json_value = excluded.json_value, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(CONFIG_KEY, JSON.stringify(merged), Date.now());
    return merged;
  }

  getCurrentRun(): FrameRunSnapshot {
    const row = this.db.prepare('SELECT snapshot_json FROM current_run WHERE key = ?').get(RUN_KEY);
    const exceptions = this.listExceptions(200);
    if (!row || typeof row['snapshot_json'] !== 'string') {
      return { ...makeIdleRunSnapshot(), exceptions };
    }
    try {
      const parsed = JSON.parse(row['snapshot_json']) as FrameRunSnapshot;
      return {
        ...makeIdleRunSnapshot(),
        ...parsed,
        exceptions,
        metrics: {
          ...makeIdleRunSnapshot().metrics,
          ...(parsed.metrics ?? {}),
        },
      };
    } catch {
      return { ...makeIdleRunSnapshot(), exceptions };
    }
  }

  saveCurrentRun(snapshot: FrameRunSnapshot): void {
    const { exceptions: _ignored, ...withoutExceptions } = snapshot;
    const status: FrameRunStatus = snapshot.status;
    this.db
      .prepare(
        `INSERT INTO current_run(key, status, snapshot_json, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = excluded.status, snapshot_json = excluded.snapshot_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(RUN_KEY, status, JSON.stringify(withoutExceptions), Date.now());
  }

  clearExceptions(): void {
    this.db.exec('DELETE FROM run_exceptions');
  }

  upsertException(item: FrameExceptionItem): void {
    this.db
      .prepare(
        `INSERT INTO run_exceptions(row_number, post_id, stage, reason, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(row_number) DO UPDATE SET
           post_id = excluded.post_id,
           stage = excluded.stage,
           reason = excluded.reason,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(item.rowNumber, item.postId, item.stage, item.reason.slice(0, 400), item.updatedAtMs);
  }

  removeException(rowNumber: number): void {
    this.db.prepare('DELETE FROM run_exceptions WHERE row_number = ?').run(rowNumber);
  }

  listExceptions(limit = 200): FrameExceptionItem[] {
    const rows = this.db
      .prepare(
        'SELECT row_number, post_id, stage, reason, updated_at_ms FROM run_exceptions ORDER BY row_number ASC LIMIT ?',
      )
      .all(limit);
    return rows.map((r) => ({
      rowNumber: Number(r['row_number'] ?? 0),
      postId: String(r['post_id'] ?? ''),
      stage: String(r['stage'] ?? ''),
      reason: String(r['reason'] ?? ''),
      updatedAtMs: Number(r['updated_at_ms'] ?? 0),
    }));
  }

  getUploadReceipt(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    sourceHash: string,
  ): UploadReceipt | null {
    const row = this.db
      .prepare(
        `SELECT spreadsheet_id, sheet_gid, post_id, source_hash, gyazo_url, cols, ms_json, cell_json, created_at_ms
         FROM upload_receipts
         WHERE spreadsheet_id = ? AND sheet_gid = ? AND post_id = ? AND source_hash = ?`,
      )
      .get(spreadsheetId, sheetGid, postId, sourceHash);
    if (!row) return null;
    try {
      const ms = JSON.parse(String(row['ms_json'] ?? '[]')) as number[];
      return {
        spreadsheetId: String(row['spreadsheet_id'] ?? ''),
        sheetGid: Number(row['sheet_gid'] ?? 0),
        postId: String(row['post_id'] ?? ''),
        sourceHash: String(row['source_hash'] ?? ''),
        gyazoUrl: String(row['gyazo_url'] ?? ''),
        cols: Number(row['cols'] ?? 1),
        ms: Array.isArray(ms) ? ms : [],
        cellJson: String(row['cell_json'] ?? ''),
        createdAtMs: Number(row['created_at_ms'] ?? 0),
      };
    } catch {
      return null;
    }
  }

  saveUploadReceipt(receipt: UploadReceipt): void {
    this.db
      .prepare(
        `INSERT INTO upload_receipts (
           spreadsheet_id, sheet_gid, post_id, source_hash, gyazo_url, cols, ms_json, cell_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(spreadsheet_id, sheet_gid, post_id, source_hash) DO UPDATE SET
           gyazo_url = excluded.gyazo_url,
           cols = excluded.cols,
           ms_json = excluded.ms_json,
           cell_json = excluded.cell_json,
           created_at_ms = excluded.created_at_ms`,
      )
      .run(
        receipt.spreadsheetId,
        receipt.sheetGid,
        receipt.postId,
        receipt.sourceHash,
        receipt.gyazoUrl,
        receipt.cols,
        JSON.stringify(receipt.ms),
        receipt.cellJson,
        receipt.createdAtMs,
      );
  }

  deleteUploadReceipt(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    sourceHash: string,
  ): void {
    this.db
      .prepare(
        'DELETE FROM upload_receipts WHERE spreadsheet_id = ? AND sheet_gid = ? AND post_id = ? AND source_hash = ?',
      )
      .run(spreadsheetId, sheetGid, postId, sourceHash);
  }

  saveMachineReceipt(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    colIndex: number,
    cellValue: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO machine_cell_receipts(spreadsheet_id, sheet_gid, post_id, col_index, cell_value, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(spreadsheet_id, sheet_gid, post_id, col_index) DO UPDATE SET
           cell_value = excluded.cell_value,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(spreadsheetId, sheetGid, postId, colIndex, cellValue, Date.now());
  }

  getMachineReceiptValue(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    colIndex: number,
  ): string | null {
    const row = this.db
      .prepare(
        'SELECT cell_value FROM machine_cell_receipts WHERE spreadsheet_id = ? AND sheet_gid = ? AND post_id = ? AND col_index = ?',
      )
      .get(spreadsheetId, sheetGid, postId, colIndex);
    return row && typeof row['cell_value'] === 'string' ? row['cell_value'] : null;
  }

  saveNonVideoReceipt(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    sourceHash: string,
    reason: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO non_video_receipts(spreadsheet_id, sheet_gid, post_id, source_hash, reason, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(spreadsheet_id, sheet_gid, post_id, source_hash) DO UPDATE SET
           reason = excluded.reason,
           created_at_ms = excluded.created_at_ms`,
      )
      .run(spreadsheetId, sheetGid, postId, sourceHash, reason.slice(0, 200), Date.now());
  }

  hasNonVideoReceipt(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    sourceHash: string,
  ): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 AS found FROM non_video_receipts WHERE spreadsheet_id = ? AND sheet_gid = ? AND post_id = ? AND source_hash = ?',
      )
      .get(spreadsheetId, sheetGid, postId, sourceHash);
    return Boolean(row);
  }
}
