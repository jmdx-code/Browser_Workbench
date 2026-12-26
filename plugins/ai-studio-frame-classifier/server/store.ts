import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  FrameClassifierConfigSchema,
  stripUndefined,
  type ClassifyExceptionItem,
  type ClassifyRunSnapshot,
  type FrameClassifierConfig,
  type FrameClassifierConfigPatch,
} from './types.js';

const CONFIG_KEY = 'config';
const RUN_KEY = 'current';

export function makeIdleClassifyRun(): ClassifyRunSnapshot {
  return {
    status: 'idle',
    runId: '',
    sheetTitle: '',
    timeZone: '',
    targetColumnLetter: '',
    catalogSheetTitle: '',
    catalogRange: '',
    catalogCount: 0,
    modelId: '',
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
      aiCalls: 0,
      imageDownloads: 0,
      videoDownloads: 0,
      gyazoUploads: 0,
      sheetsReads: 0,
      sheetsWrites: 0,
    },
  };
}

export class FrameClassifierStore {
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

      CREATE TABLE IF NOT EXISTS machine_cell_receipts (
        spreadsheet_id TEXT NOT NULL,
        sheet_gid INTEGER NOT NULL,
        post_id TEXT NOT NULL,
        col_index INTEGER NOT NULL,
        cell_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (spreadsheet_id, sheet_gid, post_id, col_index)
      );
    `);
  }

  markStaleRunStopped(): void {
    const snap = this.getCurrentRun();
    if (snap.status === 'running' || snap.status === 'paused') {
      this.saveCurrentRun({
        ...snap,
        status: 'stopped',
        currentStage: '已中断',
        waitingReason: '',
        summary: '工作台重启，任务已停止（再次启动将直接从表格读取镜头帧与缩略图继续）',
        updatedAtMs: Date.now(),
        finishedAtMs: Date.now(),
      });
    }
  }

  getConfig(): FrameClassifierConfig {
    const row = this.db
      .prepare('SELECT json_value FROM plugin_settings WHERE key = ?')
      .get(CONFIG_KEY);
    if (!row || typeof row['json_value'] !== 'string') {
      return FrameClassifierConfigSchema.parse({});
    }
    try {
      return FrameClassifierConfigSchema.parse(JSON.parse(row['json_value']));
    } catch {
      return FrameClassifierConfigSchema.parse({});
    }
  }

  updateConfig(patch: FrameClassifierConfigPatch): FrameClassifierConfig {
    const current = this.getConfig();
    const merged = FrameClassifierConfigSchema.parse({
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

  getCurrentRun(): ClassifyRunSnapshot {
    const row = this.db.prepare('SELECT snapshot_json FROM current_run WHERE key = ?').get(RUN_KEY);
    const exceptions = this.listExceptions(200);
    if (!row || typeof row['snapshot_json'] !== 'string') {
      return { ...makeIdleClassifyRun(), exceptions };
    }
    try {
      const parsed = JSON.parse(row['snapshot_json']) as ClassifyRunSnapshot;
      return {
        ...makeIdleClassifyRun(),
        ...parsed,
        exceptions,
        metrics: {
          ...makeIdleClassifyRun().metrics,
          ...(parsed.metrics ?? {}),
        },
      };
    } catch {
      return { ...makeIdleClassifyRun(), exceptions };
    }
  }

  saveCurrentRun(snapshot: ClassifyRunSnapshot): void {
    const { exceptions: _ignored, ...withoutExceptions } = snapshot;
    this.db
      .prepare(
        `INSERT INTO current_run(key, status, snapshot_json, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = excluded.status, snapshot_json = excluded.snapshot_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(RUN_KEY, snapshot.status, JSON.stringify(withoutExceptions), Date.now());
  }

  clearExceptions(): void {
    this.db.exec('DELETE FROM run_exceptions');
  }

  upsertException(item: ClassifyExceptionItem): void {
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

  listExceptions(limit = 200): ClassifyExceptionItem[] {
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
}
