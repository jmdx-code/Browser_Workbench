import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { asInt, asNullableInt, asNullableStr, asPlatform, asStr } from './library-store-schema.js';
import type {
  BackfillBatchSummary,
  BackfillFieldKey,
  BackfillTargetColumnKey,
} from './library-backfill-schema.js';
import {
  LIBRARY_WRITE_SCHEMA_SQL,
  QuarantineStatusSchema,
  WriteBatchStatusSchema,
  WriteIntentStatusSchema,
  WriteIntentTargetKindSchema,
  WriteStageIdSchema,
  WriteTargetSettleStatusSchema,
  createInitialWriteTelemetry,
  type OversizeQuarantineRecord,
  type QuarantineStatus,
  type SinglePageWritePreviewSummary,
  type WriteBatchRecord,
  type WriteBatchStatus,
  type WriteBatchTelemetry,
  type WriteFilterScope,
  type WriteIntentRecord,
  type WriteIntentStatus,
  type WriteIntentTargetKind,
  type WriteStageId,
  type WriteTargetDescriptor,
  type WriteTargetSettleStatus,
} from './library-write-schema.js';

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class PostLibraryWriteStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(LIBRARY_WRITE_SCHEMA_SQL);
    this.ensureSchemaUpgrades();
  }

  getDb(): PluginSqliteDatabase {
    return this.db;
  }

  private ensureSchemaUpgrades(): void {
    const ensureColumns = (table: string, defs: ReadonlyArray<readonly [string, string]>): void => {
      const cols = new Set(
        this.db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((r) => asStr(r.name)),
      );
      for (const [colName, colType] of defs) {
        if (!cols.has(colName)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colType}`);
        }
      }
    };
    ensureColumns('library_write_batches', [
      ['preview_options_fingerprint', 'TEXT'],
      ['preview_expires_at_ms', 'INTEGER'],
      ['preview_consumed_at_ms', 'INTEGER'],
      ['staged_plan_json', 'TEXT'],
      ['master_baseline_json', 'TEXT'],
      ['business_date_ymd', 'TEXT'],
      ['backfill_summary_json', 'TEXT'],
      ['stop_requested_at_ms', 'INTEGER'],
      ['parent_group_job_id', 'TEXT'],
    ]);
    ensureColumns('library_oversize_quarantine', [
      ['header_signature', "TEXT NOT NULL DEFAULT ''"],
      ['binding_generation', 'INTEGER NOT NULL DEFAULT 0'],
      ['write_intent_id', 'TEXT'],
      ['truncated_value_fingerprint', 'TEXT'],
      ['decision_claimed_at_ms', 'INTEGER'],
    ]);
  }

  /**
   * Called on startup / plugin activation: converts any mid-flight `running` batch and `submitting`
   * intent into `pending_review` / `submitted_unknown` so crash recovery reconciles via readback
   * instead of blindly re-sending append/update writes.
   */
  recoverInterruptedBatches(nowMs = Date.now()): {
    batchesRecovered: number;
    intentsMarkedUnknown: number;
  } {
    const runningBatches = this.db
      .prepare(
        `SELECT id, status, telemetry_json, subsheet_status, master_status, stop_requested_at_ms
         FROM library_write_batches
         WHERE status IN ('running', 'paused')`,
      )
      .all();

    let intentsMarkedUnknown = 0;
    let batchesRecovered = 0;

    this.db.exec('BEGIN');
    try {
      const submittingRes = this.db
        .prepare(
          `UPDATE library_write_intents
           SET status = 'submitted_unknown',
               last_error = COALESCE(last_error, '进程重启或连接中断，提交结果未读回，需核对'),
               updated_at_ms = ?
           WHERE status = 'submitting'`,
        )
        .run(nowMs);
      intentsMarkedUnknown = Number(submittingRes.changes ?? 0);

      const backfillTableExists = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_backfill_results'",
        )
        .get();
      if (backfillTableExists) {
        this.db
          .prepare(
            `UPDATE library_backfill_results
             SET status = 'planned',
                 updated_at_ms = ?
             WHERE status = 'generating'`,
          )
          .run(nowMs);
        this.db
          .prepare(
            `UPDATE library_backfill_results
             SET status = 'submitted_unknown',
                 updated_at_ms = ?
             WHERE status = 'submitting'`,
          )
          .run(nowMs);
      }

      // Recover interrupted quarantine truncate claims across process restarts:
      // 1) If a write intent was already persisted before crash, move to `pending_review` so
      //    read-only reconcile settles without duplicate writes and old actions cannot replay.
      const interruptedQRows = this.db
        .prepare(
          `SELECT id, batch_id, write_intent_id FROM library_oversize_quarantine
           WHERE status = 'submitting'`,
        )
        .all();
      const batchesNeedingQuarantineReview = new Set<string>();
      for (const qRow of interruptedQRows) {
        const qId = asStr(qRow.id);
        const qBatchId = asStr(qRow.batch_id);
        const qIntentId = asNullableStr(qRow.write_intent_id);
        if (qIntentId) {
          this.db
            .prepare(
              `UPDATE library_oversize_quarantine
               SET status = 'pending_review',
                   last_error = COALESCE(last_error, '进程重启或连接中断，截断回写结果未确认，请先只读核对'),
                   updated_at_ms = ?
               WHERE id = ?`,
            )
            .run(nowMs, qId);
          batchesNeedingQuarantineReview.add(qBatchId);
        } else {
          // Crashed before persisting any write intent (guaranteed 0 remote send) -> restore to quarantined.
          this.db
            .prepare(
              `UPDATE library_oversize_quarantine
               SET status = 'quarantined',
                   decision_claimed_at_ms = NULL,
                   last_error = COALESCE(last_error, '上次截断预检中断（未发起远程写入），可重新处理'),
                   updated_at_ms = ?
               WHERE id = ?`,
            )
            .run(nowMs, qId);
        }
      }
      for (const qBatchId of batchesNeedingQuarantineReview) {
        this.db
          .prepare(
            `UPDATE library_write_batches
             SET status = 'pending_review',
                 subsheet_status = 'pending_review',
                 last_error = COALESCE(last_error, '存在未确认的截断回写，请先只读核对'),
                 updated_at_ms = ?
             WHERE id = ? AND status NOT IN ('running', 'pending_review')`,
          )
          .run(nowMs, qBatchId);
        batchesRecovered += 1;
      }

      // Also detect any batch with split-brain confirmed `quarantine_truncate` intent where
      // quarantine or backfill_result failed to commit before crash (never touches healthy batches).
      const inconsistentQBatches = this.db
        .prepare(
          `SELECT DISTINCT i.batch_id AS batch_id
           FROM library_write_intents i
           LEFT JOIN library_oversize_quarantine q
             ON q.account_scope = i.account_scope AND q.write_intent_id = i.id
           WHERE i.target_kind = 'quarantine_truncate'
             AND i.status = 'confirmed'
             AND q.id IS NOT NULL
             AND q.status != 'written_truncated'`,
        )
        .all();
      const splitBrainBatchIds = new Set<string>(
        inconsistentQBatches.map((r) => asStr(r.batch_id)).filter(Boolean),
      );
      if (backfillTableExists) {
        const inconsistentBfBatches = this.db
          .prepare(
            `SELECT DISTINCT i.batch_id AS batch_id
             FROM library_write_intents i
             JOIN library_backfill_results r
               ON r.account_scope = i.account_scope AND r.write_intent_id = i.id
             WHERE i.target_kind = 'quarantine_truncate'
               AND i.status = 'confirmed'
               AND r.status != 'confirmed'`,
          )
          .all();
        for (const r of inconsistentBfBatches) {
          const bid = asStr(r.batch_id);
          if (bid) splitBrainBatchIds.add(bid);
        }
      }
      for (const sbBatchId of splitBrainBatchIds) {
        if (batchesNeedingQuarantineReview.has(sbBatchId)) continue;
        this.db
          .prepare(
            `UPDATE library_write_batches
             SET status = 'pending_review',
                 subsheet_status = 'pending_review',
                 last_error = COALESCE(last_error, '截断回写本地结算未完成，请先只读核对收敛'),
                 updated_at_ms = ?
             WHERE id = ? AND status NOT IN ('running', 'pending_review')`,
          )
          .run(nowMs, sbBatchId);
        batchesRecovered += 1;
      }

      for (const row of runningBatches) {
        const batchId = asStr(row.id);
        const batchStatus = asStr(row.status);
        const stopRequestedAtMs = asNullableInt(row.stop_requested_at_ms);
        const batchUnknownCountRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM library_write_intents
             WHERE batch_id = ? AND status IN ('submitting', 'submitted_unknown', 'pending_review')`,
          )
          .get(batchId);
        const hasUnknownIntents = asInt(batchUnknownCountRow?.cnt, 0) > 0;
        if (stopRequestedAtMs !== null && !hasUnknownIntents) {
          this.db
            .prepare(
              `UPDATE library_write_batches
               SET status = 'stopped',
                   updated_at_ms = ?,
                   finished_at_ms = COALESCE(finished_at_ms, ?)
               WHERE id = ?`,
            )
            .run(nowMs, nowMs, batchId);
          batchesRecovered += 1;
          continue;
        }
        // Preserve cleanly paused batches as 'paused' if they had no mid-flight submitting intent!
        if (batchStatus === 'paused' && !hasUnknownIntents) {
          continue;
        }
        const telemetry = safeJsonParse<WriteBatchTelemetry>(
          row.telemetry_json,
          createInitialWriteTelemetry(false, nowMs),
        );
        const nextStages = telemetry.stages.map((s) =>
          s.status === 'running'
            ? {
                ...s,
                status: 'warn' as const,
                detail: '执行中断（重启后保留待核对意图，请先核对结果）',
                updatedAtMs: nowMs,
              }
            : s,
        );
        const nextTelemetry: WriteBatchTelemetry = {
          ...telemetry,
          stages: nextStages,
          waitingReason: '等待人工触发核对未确认项',
          waitingSinceMs: nowMs,
          pauseRequested: false,
        };
        const subSt = asStr(row.subsheet_status);
        const masterSt = asStr(row.master_status);
        const nextSub = subSt === 'submitting' ? 'pending_review' : subSt;
        const nextMaster = masterSt === 'submitting' ? 'pending_review' : masterSt;

        this.db
          .prepare(
            `UPDATE library_write_batches
             SET status = 'pending_review',
                 subsheet_status = ?,
                 master_status = ?,
                 telemetry_json = ?,
                 last_error = COALESCE(last_error, '上次写入未完成即中断，已保留待核对意图'),
                 updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(nextSub, nextMaster, JSON.stringify(nextTelemetry), nowMs, batchId);
        batchesRecovered += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }

    return { batchesRecovered, intentsMarkedUnknown };
  }

  createBatch(input: {
    readonly id?: string;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly pageId: string;
    readonly pageName: string;
    readonly platform: WriteBatchRecord['platform'];
    readonly mode: WriteBatchRecord['mode'];
    readonly status: WriteBatchStatus;
    readonly currentStage: WriteStageId;
    readonly subsheetStatus?: WriteTargetSettleStatus;
    readonly masterStatus?: WriteTargetSettleStatus;
    readonly target: WriteTargetDescriptor;
    readonly bindingGuardJson: string;
    readonly filterScope: WriteFilterScope;
    readonly preview: SinglePageWritePreviewSummary | null;
    readonly telemetry: WriteBatchTelemetry;
    readonly backfillSummary?: BackfillBatchSummary | null;
    readonly previewOptionsFingerprint?: string | null;
    readonly previewExpiresAtMs?: number | null;
    readonly stagedPlanJson?: string | null;
    readonly masterBaselineJson?: string | null;
    readonly businessDateYmd?: string | null;
    readonly parentGroupJobId?: string | null;
    readonly nowMs?: number;
  }): WriteBatchRecord {
    const now = input.nowMs ?? Date.now();
    const id = input.id ?? `wbatch_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO library_write_batches (
          id, account_scope, directory_id, page_id, page_name, platform, mode,
          status, current_stage, subsheet_status, master_status,
          target_json, binding_guard_json, filter_scope_json, preview_json, telemetry_json,
          newly_added_post_ids_json, last_error, summary_dismissed,
          preview_options_fingerprint, preview_expires_at_ms, preview_consumed_at_ms,
          staged_plan_json, master_baseline_json, business_date_ymd, backfill_summary_json,
          parent_group_job_id,
          created_at_ms, updated_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, 0, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.accountScope,
        input.directoryId,
        input.pageId,
        input.pageName,
        input.platform,
        input.mode,
        input.status,
        input.currentStage,
        input.subsheetStatus ?? 'pending',
        input.masterStatus ?? 'pending',
        JSON.stringify(input.target),
        input.bindingGuardJson,
        JSON.stringify(input.filterScope),
        input.preview ? JSON.stringify(input.preview) : null,
        JSON.stringify(input.telemetry),
        input.previewOptionsFingerprint ?? null,
        input.previewExpiresAtMs ?? null,
        input.stagedPlanJson ?? null,
        input.masterBaselineJson ?? null,
        input.businessDateYmd ?? null,
        input.backfillSummary ? JSON.stringify(input.backfillSummary) : null,
        input.parentGroupJobId ?? null,
        now,
        now,
      );
    const created = this.getBatch(input.accountScope, id);
    if (!created) throw Error('WRITE_BATCH_INSERT_FAILED');
    return created;
  }

  updateBatch(
    accountScope: string,
    batchId: string,
    patch: {
      readonly status?: WriteBatchStatus;
      readonly currentStage?: WriteStageId;
      readonly subsheetStatus?: WriteTargetSettleStatus;
      readonly masterStatus?: WriteTargetSettleStatus;
      readonly target?: WriteTargetDescriptor;
      readonly preview?: SinglePageWritePreviewSummary | null;
      readonly telemetry?: WriteBatchTelemetry;
      readonly backfillSummary?: BackfillBatchSummary | null;
      readonly newlyAddedPostIds?: readonly string[];
      readonly lastError?: string | null;
      readonly masterBaselineJson?: string | null;
      readonly businessDateYmd?: string | null;
      readonly stagedPlanJson?: string | null;
      readonly summaryDismissed?: boolean;
      readonly stopRequestedAtMs?: number | null;
      readonly finishedAtMs?: number | null;
      readonly nowMs?: number;
    },
  ): WriteBatchRecord | null {
    const existing = this.getBatch(accountScope, batchId);
    if (!existing) return null;
    const rawMeta = this.getBatchInternalMeta(accountScope, batchId);
    const now = patch.nowMs ?? Date.now();
    const nextStopRequestedAtMs = existing.stopRequestedAtMs ?? patch.stopRequestedAtMs ?? null;
    this.db
      .prepare(
        `UPDATE library_write_batches
         SET status = ?,
             current_stage = ?,
             subsheet_status = ?,
             master_status = ?,
             target_json = ?,
             preview_json = ?,
             telemetry_json = ?,
             backfill_summary_json = ?,
             newly_added_post_ids_json = ?,
             last_error = ?,
             summary_dismissed = ?,
             master_baseline_json = ?,
             business_date_ymd = ?,
             staged_plan_json = ?,
             stop_requested_at_ms = ?,
             updated_at_ms = ?,
             finished_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.currentStage ?? existing.currentStage,
        patch.subsheetStatus ?? existing.subsheetStatus,
        patch.masterStatus ?? existing.masterStatus,
        JSON.stringify(patch.target ?? existing.target),
        patch.preview !== undefined
          ? patch.preview
            ? JSON.stringify(patch.preview)
            : null
          : existing.preview
            ? JSON.stringify(existing.preview)
            : null,
        JSON.stringify(patch.telemetry ?? existing.telemetry),
        patch.backfillSummary !== undefined
          ? patch.backfillSummary
            ? JSON.stringify(patch.backfillSummary)
            : null
          : existing.backfillSummary
            ? JSON.stringify(existing.backfillSummary)
            : null,
        JSON.stringify(patch.newlyAddedPostIds ?? existing.newlyAddedPostIds),
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.summaryDismissed !== undefined
          ? patch.summaryDismissed
            ? 1
            : 0
          : existing.summaryDismissed
            ? 1
            : 0,
        patch.masterBaselineJson !== undefined
          ? patch.masterBaselineJson
          : (rawMeta?.masterBaselineJson ?? null),
        patch.businessDateYmd !== undefined
          ? patch.businessDateYmd
          : (rawMeta?.businessDateYmd ?? null),
        patch.stagedPlanJson !== undefined
          ? patch.stagedPlanJson
          : (rawMeta?.stagedPlanJson ?? null),
        nextStopRequestedAtMs,
        now,
        patch.finishedAtMs !== undefined ? patch.finishedAtMs : existing.finishedAtMs,
        accountScope,
        batchId,
      );
    return this.getBatch(accountScope, batchId);
  }

  /**
   * Persists irreversible stop intent on the batch so concurrent resume or reconcile can never
   * resurrect a stopped batch (even across SQLite restarts).
   */
  markStopRequested(
    accountScope: string,
    batchId: string,
    nowMs = Date.now(),
  ): WriteBatchRecord | null {
    this.db
      .prepare(
        `UPDATE library_write_batches
         SET stop_requested_at_ms = COALESCE(stop_requested_at_ms, ?),
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(nowMs, nowMs, accountScope, batchId);
    return this.getBatch(accountScope, batchId);
  }

  /**
   * Atomically transitions a non-stopped resumable batch to `running`.
   * Returns false if the batch was stopped (stop_requested_at_ms IS NOT NULL) or is not resumable.
   */
  tryClaimBatchForResume(accountScope: string, batchId: string, nowMs = Date.now()): boolean {
    const res = this.db
      .prepare(
        `UPDATE library_write_batches
         SET status = 'running',
             last_error = NULL,
             updated_at_ms = ?
         WHERE account_scope = ?
           AND id = ?
           AND stop_requested_at_ms IS NULL
           AND status IN ('paused', 'partial', 'failed', 'pending_review')`,
      )
      .run(nowMs, accountScope, batchId);
    return Number(res.changes ?? 0) === 1;
  }

  /**
   * Reads Stage 2B target + result + optional transcript dependency metadata for a quarantine row
   * directly from the shared plugin SQLite database so truncated writeback enforces full 2B guards.
   */
  getBackfillQuarantineGuardInfo(
    accountScope: string,
    batchId: string,
    quarantineId: string,
  ): {
    readonly targetId: string;
    readonly sheetRowNumber: number;
    readonly postId: string;
    readonly postUrl: string;
    readonly postType: string;
    readonly fieldKey: BackfillFieldKey;
    readonly columnKey: BackfillTargetColumnKey;
    readonly columnHeader: string;
    readonly colIndex: number;
    readonly sourceFingerprint: string;
    readonly dependsOnTargetId: string | null;
    readonly sourceValueFingerprint: string | null;
    readonly dependency: {
      readonly targetId: string;
      readonly colIndex: number;
      readonly columnHeader: string;
      readonly status: string;
      readonly generatedValue: string | null;
    } | null;
  } | null {
    const tbl = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='library_backfill_targets'",
      )
      .get();
    if (!tbl) return null;
    const row = this.db
      .prepare(
        `SELECT t.id AS target_id, t.sheet_row_number, t.post_id, t.post_url, t.post_type,
                t.field_key, t.column_key, t.column_header, t.col_index,
                t.source_fingerprint, t.depends_on_target_id,
                r.source_value_fingerprint
         FROM library_backfill_results r
         JOIN library_backfill_targets t ON t.id = r.target_id
         WHERE r.account_scope = ? AND r.batch_id = ? AND r.quarantine_id = ?
         LIMIT 1`,
      )
      .get(accountScope, batchId, quarantineId);
    if (!row) return null;
    const depId = asNullableStr(row.depends_on_target_id);
    let dependency: {
      readonly targetId: string;
      readonly colIndex: number;
      readonly columnHeader: string;
      readonly status: string;
      readonly generatedValue: string | null;
    } | null = null;
    if (depId) {
      const depRow = this.db
        .prepare(
          `SELECT t.id AS target_id, t.col_index, t.column_header, r.status, r.generated_value
           FROM library_backfill_targets t
           LEFT JOIN library_backfill_results r ON r.target_id = t.id
           WHERE t.account_scope = ? AND t.id = ?
           LIMIT 1`,
        )
        .get(accountScope, depId);
      if (depRow) {
        dependency = {
          targetId: asStr(depRow.target_id),
          colIndex: asInt(depRow.col_index, 0),
          columnHeader: asStr(depRow.column_header),
          status: asStr(depRow.status, 'planned'),
          generatedValue: asNullableStr(depRow.generated_value),
        };
      }
    }
    const rawFk = asStr(row.field_key);
    const fieldKey =
      rawFk === 'ocr' || rawFk === 'ocr_zh' || rawFk === 'audio_transcript' || rawFk === 'audio_zh'
        ? rawFk
        : ('zh' as const);
    const rawCk = asStr(row.column_key);
    const columnKey =
      rawCk === 'ocrText' ||
      rawCk === 'ocrTextTranslated' ||
      rawCk === 'audioText' ||
      rawCk === 'audioTextTranslated'
        ? rawCk
        : ('contentTextTranslated' as const);
    return {
      targetId: asStr(row.target_id),
      sheetRowNumber: asInt(row.sheet_row_number, 2),
      postId: asStr(row.post_id),
      postUrl: asStr(row.post_url),
      postType: asStr(row.post_type),
      fieldKey,
      columnKey,
      columnHeader: asStr(row.column_header),
      colIndex: asInt(row.col_index, 0),
      sourceFingerprint: asStr(row.source_fingerprint),
      dependsOnTargetId: depId,
      sourceValueFingerprint: asNullableStr(row.source_value_fingerprint),
      dependency,
    };
  }

  markBackfillQuarantineConfirmed(
    accountScope: string,
    targetId: string,
    writtenValue: string,
    nowMs = Date.now(),
  ): void {
    const tbl = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='library_backfill_results'",
      )
      .get();
    if (!tbl) return;
    const cols = new Set(
      this.db
        .prepare('PRAGMA table_info(library_backfill_results)')
        .all()
        .map((r) => asStr(r.name)),
    );
    if (!cols.has('written_value')) {
      this.db.exec('ALTER TABLE library_backfill_results ADD COLUMN written_value TEXT');
    }
    // Preserve `generated_value` as the full original text; store the actual truncated value separately in `written_value`!
    this.db
      .prepare(
        `UPDATE library_backfill_results
         SET status = 'confirmed',
             written_value = ?,
             conflict_kind = NULL,
             conflict_message = NULL,
             confirmed_at_ms = ?,
             updated_at_ms = ?
         WHERE account_scope = ? AND target_id = ?`,
      )
      .run(writtenValue, nowMs, nowMs, accountScope, targetId);
  }

  markBackfillQuarantineState(
    accountScope: string,
    targetId: string,
    patch: {
      readonly status: 'submitting' | 'submitted_unknown' | 'skipped' | 'conflict' | 'quarantined';
      readonly writeIntentId?: string | null;
      readonly conflictKind?: string | null;
      readonly conflictMessage?: string | null;
      readonly nowMs?: number;
    },
  ): void {
    const tbl = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='library_backfill_results'",
      )
      .get();
    if (!tbl) return;
    const now = patch.nowMs ?? Date.now();
    const sets = ['status = ?', 'updated_at_ms = ?'];
    const args: unknown[] = [patch.status, now];
    if (patch.writeIntentId !== undefined) {
      sets.push('write_intent_id = ?');
      args.push(patch.writeIntentId);
    }
    if (patch.conflictKind !== undefined) {
      sets.push('conflict_kind = ?');
      args.push(patch.conflictKind);
    }
    if (patch.conflictMessage !== undefined) {
      sets.push('conflict_message = ?');
      args.push(patch.conflictMessage);
    }
    args.push(accountScope, targetId);
    this.db
      .prepare(
        `UPDATE library_backfill_results
         SET ${sets.join(', ')}
         WHERE account_scope = ? AND target_id = ?`,
      )
      .run(...args);
  }

  getBatchInternalMeta(
    accountScope: string,
    batchId: string,
  ): {
    readonly bindingGuardJson: string | null;
    readonly previewOptionsFingerprint: string | null;
    readonly previewExpiresAtMs: number | null;
    readonly previewConsumedAtMs: number | null;
    readonly stagedPlanJson: string | null;
    readonly masterBaselineJson: string | null;
    readonly businessDateYmd: string | null;
    readonly parentGroupJobId: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT binding_guard_json, preview_options_fingerprint, preview_expires_at_ms,
                preview_consumed_at_ms, staged_plan_json, master_baseline_json, business_date_ymd,
                parent_group_job_id
         FROM library_write_batches WHERE account_scope = ? AND id = ?`,
      )
      .get(accountScope, batchId);
    if (!row) return null;
    return {
      bindingGuardJson: asNullableStr(row.binding_guard_json),
      previewOptionsFingerprint: asNullableStr(row.preview_options_fingerprint),
      previewExpiresAtMs: asNullableInt(row.preview_expires_at_ms),
      previewConsumedAtMs: asNullableInt(row.preview_consumed_at_ms),
      stagedPlanJson: asNullableStr(row.staged_plan_json),
      masterBaselineJson: asNullableStr(row.master_baseline_json),
      businessDateYmd: asNullableStr(row.business_date_ymd),
      parentGroupJobId: asNullableStr(row.parent_group_job_id),
    };
  }

  listChildBatchesByGroupJob(accountScope: string, groupJobId: string): WriteBatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_write_batches
         WHERE account_scope = ? AND parent_group_job_id = ? AND status != 'previewed'
         ORDER BY created_at_ms DESC, id DESC`,
      )
      .all(accountScope, groupJobId);
    return rows.map((r) => this.mapBatchRow(r));
  }

  tryConsumePreviewBatch(accountScope: string, previewBatchId: string, nowMs: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE library_write_batches
         SET preview_consumed_at_ms = ?, updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'previewed' AND preview_consumed_at_ms IS NULL`,
      )
      .run(nowMs, nowMs, accountScope, previewBatchId);
    return Number(res.changes ?? 0) === 1;
  }

  getBatch(accountScope: string, batchId: string): WriteBatchRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_write_batches WHERE account_scope = ? AND id = ?')
      .get(accountScope, batchId);
    return row ? this.mapBatchRow(row) : null;
  }

  getBatchBindingGuardJson(accountScope: string, batchId: string): string | null {
    const row = this.db
      .prepare(
        'SELECT binding_guard_json FROM library_write_batches WHERE account_scope = ? AND id = ?',
      )
      .get(accountScope, batchId);
    return row ? asNullableStr(row.binding_guard_json) : null;
  }

  listBatches(
    accountScope: string,
    directoryId?: string,
    options?: { readonly includeDismissed?: boolean; readonly limit?: number },
  ): WriteBatchRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 40));
    const whereParts = ['account_scope = ?'];
    const params: unknown[] = [accountScope];
    if (directoryId) {
      whereParts.push('directory_id = ?');
      params.push(directoryId);
    }
    if (!options?.includeDismissed) {
      // Never hide unsettled/running/paused/pending_review/partial batches even if dismissed flag were set.
      // Zero-write `failed` batches may be explicitly acknowledged via `acknowledgeZeroWriteFailedBatchHelper`.
      whereParts.push(
        "(summary_dismissed = 0 OR status IN ('running', 'paused', 'pending_review', 'partial'))",
      );
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM library_write_batches
         WHERE ${whereParts.join(' AND ')}
         ORDER BY updated_at_ms DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map((r) => this.mapBatchRow(r));
  }

  /**
   * Dismisses ONLY completed/stopped/previewed summary cards from default view.
   * NEVER deletes posts, bookmarks, quarantine full texts, or unsettled write intents!
   */
  dismissCompletedSummaries(accountScope: string, directoryId: string): number {
    const res = this.db
      .prepare(
        `UPDATE library_write_batches
         SET summary_dismissed = 1, updated_at_ms = ?
         WHERE account_scope = ?
           AND directory_id = ?
           AND status IN ('completed', 'stopped', 'previewed')
           AND id NOT IN (
             SELECT DISTINCT batch_id FROM library_write_intents
             WHERE account_scope = ? AND status IN ('planned', 'submitting', 'submitted_unknown', 'pending_review')
           )`,
      )
      .run(Date.now(), accountScope, directoryId, accountScope);
    return Number(res.changes ?? 0);
  }

  createIntent(input: {
    readonly id?: string;
    readonly batchId: string;
    readonly accountScope: string;
    readonly targetKind: WriteIntentTargetKind;
    readonly chunkIndex: number;
    readonly spreadsheetId: string;
    readonly sheetGid: number;
    readonly sheetTitle: string;
    readonly payloadJson: string;
    readonly expectedFingerprint: string;
    readonly status?: WriteIntentStatus;
    readonly nowMs?: number;
  }): WriteIntentRecord {
    const now = input.nowMs ?? Date.now();
    const id = input.id ?? `wint_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO library_write_intents (
          id, batch_id, account_scope, target_kind, chunk_index,
          spreadsheet_id, sheet_gid, sheet_title,
          payload_json, expected_fingerprint, status,
          attempt_count, http_requests_used, last_error,
          created_at_ms, updated_at_ms, confirmed_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.batchId,
        input.accountScope,
        input.targetKind,
        input.chunkIndex,
        input.spreadsheetId,
        input.sheetGid,
        input.sheetTitle,
        input.payloadJson,
        input.expectedFingerprint,
        input.status ?? 'planned',
        now,
        now,
      );
    const saved = this.getIntent(input.accountScope, id);
    if (!saved) throw Error('WRITE_INTENT_INSERT_FAILED');
    return saved;
  }

  getIntent(accountScope: string, intentId: string): WriteIntentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_write_intents WHERE account_scope = ? AND id = ?')
      .get(accountScope, intentId);
    return row ? this.mapIntentRow(row) : null;
  }

  updateIntent(
    accountScope: string,
    intentId: string,
    patch: {
      readonly status?: WriteIntentStatus;
      readonly attemptCount?: number;
      readonly httpRequestsUsed?: number;
      readonly lastError?: string | null;
      readonly confirmedAtMs?: number | null;
      readonly payloadJson?: string;
      readonly nowMs?: number;
    },
  ): WriteIntentRecord | null {
    const existing = this.getIntent(accountScope, intentId);
    if (!existing) return null;
    const now = patch.nowMs ?? Date.now();
    this.db
      .prepare(
        `UPDATE library_write_intents
         SET status = ?,
             attempt_count = ?,
             http_requests_used = ?,
             last_error = ?,
             payload_json = ?,
             updated_at_ms = ?,
             confirmed_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.attemptCount ?? existing.attemptCount,
        patch.httpRequestsUsed ?? existing.httpRequestsUsed,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.payloadJson ?? existing.payloadJson,
        now,
        patch.confirmedAtMs !== undefined ? patch.confirmedAtMs : existing.confirmedAtMs,
        accountScope,
        intentId,
      );
    return this.getIntent(accountScope, intentId);
  }

  /**
   * Conditionally claims a `planned` intent into `submitting` in a single atomic SQL UPDATE.
   * Only the single caller receiving a non-null record may send the remote write request.
   */
  tryClaimPlannedIntent(
    accountScope: string,
    intentId: string,
    nowMs?: number,
  ): WriteIntentRecord | null {
    const now = nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `UPDATE library_write_intents
         SET status = 'submitting',
             attempt_count = attempt_count + 1,
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'planned'`,
      )
      .run(now, accountScope, intentId);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getIntent(accountScope, intentId);
  }

  listBatchIntents(accountScope: string, batchId: string): WriteIntentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_write_intents
         WHERE account_scope = ? AND batch_id = ?
         ORDER BY chunk_index ASC, created_at_ms ASC`,
      )
      .all(accountScope, batchId);
    return rows.map((r) => this.mapIntentRow(r));
  }

  listUnsettledIntents(accountScope: string, directoryId?: string): WriteIntentRecord[] {
    if (directoryId) {
      const rows = this.db
        .prepare(
          `SELECT i.* FROM library_write_intents i
           JOIN library_write_batches b ON b.id = i.batch_id AND b.account_scope = i.account_scope
           WHERE i.account_scope = ? AND b.directory_id = ?
             AND i.status IN ('planned', 'submitting', 'submitted_unknown', 'pending_review')
           ORDER BY i.updated_at_ms DESC`,
        )
        .all(accountScope, directoryId);
      return rows.map((r) => this.mapIntentRow(r));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM library_write_intents
         WHERE account_scope = ?
           AND status IN ('planned', 'submitting', 'submitted_unknown', 'pending_review')
         ORDER BY updated_at_ms DESC`,
      )
      .all(accountScope);
    return rows.map((r) => this.mapIntentRow(r));
  }

  /**
   * Persists full untruncated text BEFORE skipping an oversize cell and immediately reads back
   * to prove the full value was durably stored in SQLite.
   */
  insertQuarantineAndVerify(input: {
    readonly batchId: string;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly pageId: string;
    readonly pageName: string;
    readonly subSpreadsheetId: string;
    readonly subSheetGid: number;
    readonly subSheetTitle: string;
    readonly sheetRowNumber: number | null;
    readonly postId: string;
    readonly sourceRecordId: string;
    readonly columnKey: string;
    readonly columnHeader: string;
    readonly colIndex: number;
    readonly operationKind: 'update' | 'append';
    readonly fullValue: string;
    readonly baselineFormatted: string;
    readonly baselineFormula: string;
    readonly headerSignature?: string;
    readonly bindingGeneration?: number;
    readonly nowMs?: number;
  }): OversizeQuarantineRecord {
    const now = input.nowMs ?? Date.now();
    const id = `qcell_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO library_oversize_quarantine (
          id, batch_id, account_scope, directory_id, page_id, page_name,
          sub_spreadsheet_id, sub_sheet_gid, sub_sheet_title, sheet_row_number,
          post_id, source_record_id, column_key, column_header, col_index,
          operation_kind, full_value, char_length,
          baseline_formatted, baseline_formula, header_signature, binding_generation,
          status, truncated_preview, last_error, created_at_ms, updated_at_ms, resolved_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', '', NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.batchId,
        input.accountScope,
        input.directoryId,
        input.pageId,
        input.pageName,
        input.subSpreadsheetId,
        input.subSheetGid,
        input.subSheetTitle,
        input.sheetRowNumber,
        input.postId,
        input.sourceRecordId,
        input.columnKey,
        input.columnHeader,
        input.colIndex,
        input.operationKind,
        input.fullValue,
        input.fullValue.length,
        input.baselineFormatted,
        input.baselineFormula,
        input.headerSignature ?? '',
        input.bindingGeneration ?? 0,
        now,
        now,
      );

    const verified = this.getQuarantine(input.accountScope, id);
    if (!verified || verified.fullValue.length !== input.fullValue.length) {
      throw Error('OVERSIZE_QUARANTINE_PERSIST_VERIFY_FAILED');
    }
    return verified;
  }

  getQuarantine(accountScope: string, quarantineId: string): OversizeQuarantineRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_oversize_quarantine WHERE account_scope = ? AND id = ?')
      .get(accountScope, quarantineId);
    return row ? this.mapQuarantineRow(row) : null;
  }

  listQuarantine(
    accountScope: string,
    filter?: {
      readonly directoryId?: string;
      readonly batchId?: string;
      readonly status?: QuarantineStatus;
    },
  ): OversizeQuarantineRecord[] {
    const whereParts = ['account_scope = ?'];
    const params: unknown[] = [accountScope];
    if (filter?.directoryId) {
      whereParts.push('directory_id = ?');
      params.push(filter.directoryId);
    }
    if (filter?.batchId) {
      whereParts.push('batch_id = ?');
      params.push(filter.batchId);
    }
    if (filter?.status) {
      whereParts.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM library_oversize_quarantine
         WHERE ${whereParts.join(' AND ')}
         ORDER BY updated_at_ms DESC
         LIMIT 200`,
      )
      .all(...params);
    return rows.map((r) => this.mapQuarantineRow(r));
  }

  updateQuarantineRowNumber(
    accountScope: string,
    quarantineId: string,
    sheetRowNumber: number,
  ): void {
    this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET sheet_row_number = ?, updated_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(sheetRowNumber, Date.now(), accountScope, quarantineId);
  }

  /**
   * Atomically claims a `quarantined` record for truncated writeback (`quarantined -> submitting`).
   * Guarantees mutual exclusion against concurrent `keep-local` and duplicate `truncate-write`.
   */
  tryClaimQuarantineForTruncate(
    accountScope: string,
    quarantineId: string,
    nowMs = Date.now(),
  ): OversizeQuarantineRecord | null {
    const res = this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'submitting',
             decision_claimed_at_ms = ?,
             last_error = NULL,
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'quarantined'`,
      )
      .run(nowMs, nowMs, accountScope, quarantineId);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getQuarantine(accountScope, quarantineId);
  }

  /**
   * Atomically marks a `quarantined` record as `resolved_local_only`.
   * Fails cleanly if the record was already claimed (`submitting`), awaiting verify (`pending_review`),
   * or already written (`written_truncated`).
   */
  tryMarkQuarantineLocalOnly(
    accountScope: string,
    quarantineId: string,
    nowMs = Date.now(),
  ): OversizeQuarantineRecord | null {
    const res = this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'resolved_local_only',
             last_error = NULL,
             updated_at_ms = ?,
             resolved_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'quarantined'`,
      )
      .run(nowMs, nowMs, accountScope, quarantineId);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getQuarantine(accountScope, quarantineId);
  }

  attachQuarantineWriteIntent(
    accountScope: string,
    quarantineId: string,
    params: {
      readonly writeIntentId: string;
      readonly truncatedValueFingerprint: string;
      readonly truncatedPreview: string;
      readonly sheetRowNumber?: number | null;
      readonly nowMs?: number;
    },
  ): boolean {
    const now = params.nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET write_intent_id = ?,
             truncated_value_fingerprint = ?,
             truncated_preview = ?,
             sheet_row_number = COALESCE(?, sheet_row_number),
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'submitting'`,
      )
      .run(
        params.writeIntentId,
        params.truncatedValueFingerprint,
        params.truncatedPreview,
        params.sheetRowNumber ?? null,
        now,
        accountScope,
        quarantineId,
      );
    return Number(res.changes ?? 0) === 1;
  }

  /**
   * Reverts a `submitting` claim ONLY when NO write intent was created yet (guaranteed 0 remote send).
   */
  revertPreSendQuarantineClaim(
    accountScope: string,
    quarantineId: string,
    lastError: string | null,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'quarantined',
             decision_claimed_at_ms = NULL,
             last_error = ?,
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'submitting' AND write_intent_id IS NULL`,
      )
      .run(lastError, nowMs, accountScope, quarantineId);
  }

  /**
   * Reverts an aborted `submitting` intent when pre-send sandbox/quota/401 guard blocked network dispatch.
   */
  revertAbortedQuarantineIntent(
    accountScope: string,
    quarantineId: string,
    writeIntentId: string,
    lastError: string | null,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'quarantined',
             write_intent_id = NULL,
             truncated_value_fingerprint = NULL,
             decision_claimed_at_ms = NULL,
             last_error = ?,
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ? AND status = 'submitting' AND write_intent_id = ?`,
      )
      .run(lastError, nowMs, accountScope, quarantineId, writeIntentId);
  }

  markQuarantinePendingReview(
    accountScope: string,
    quarantineId: string,
    lastError: string | null,
    nowMs = Date.now(),
  ): OversizeQuarantineRecord | null {
    this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'pending_review',
             last_error = ?,
             updated_at_ms = ?,
             resolved_at_ms = NULL
         WHERE account_scope = ? AND id = ? AND status IN ('submitting', 'pending_review')`,
      )
      .run(lastError, nowMs, accountScope, quarantineId);
    return this.getQuarantine(accountScope, quarantineId);
  }

  markQuarantineStatus(
    accountScope: string,
    quarantineId: string,
    patch: {
      readonly status: QuarantineStatus;
      readonly sheetRowNumber?: number | null;
      readonly truncatedPreview?: string;
      readonly writeIntentId?: string | null;
      readonly truncatedValueFingerprint?: string | null;
      readonly lastError?: string | null;
    },
  ): OversizeQuarantineRecord | null {
    const existing = this.getQuarantine(accountScope, quarantineId);
    if (!existing) return null;
    const now = Date.now();
    const isTerminal =
      patch.status === 'written_truncated' || patch.status === 'resolved_local_only';
    this.db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = ?,
             sheet_row_number = ?,
             truncated_preview = ?,
             write_intent_id = ?,
             truncated_value_fingerprint = ?,
             last_error = ?,
             updated_at_ms = ?,
             resolved_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        patch.status,
        patch.sheetRowNumber !== undefined ? patch.sheetRowNumber : existing.sheetRowNumber,
        patch.truncatedPreview ?? existing.truncatedPreview,
        patch.writeIntentId !== undefined ? patch.writeIntentId : (existing.writeIntentId ?? null),
        patch.truncatedValueFingerprint !== undefined
          ? patch.truncatedValueFingerprint
          : (existing.truncatedValueFingerprint ?? null),
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        now,
        isTerminal ? now : null,
        accountScope,
        quarantineId,
      );
    return this.getQuarantine(accountScope, quarantineId);
  }

  /**
   * Updates crawl/master metadata on `library_pages` WITHOUT overwriting `latest_post_published_at_iso`.
   */
  updatePageCrawlMetadata(
    accountScope: string,
    pageId: string,
    patch: {
      readonly lastCrawlSucceededAtMs?: number;
      readonly masterLastExportDate?: string;
      readonly masterPostCount?: number;
    },
  ): void {
    const sets: string[] = ['updated_at_ms = ?'];
    const args: unknown[] = [Date.now()];
    if (patch.lastCrawlSucceededAtMs !== undefined) {
      sets.push('last_crawl_succeeded_at_ms = ?');
      args.push(patch.lastCrawlSucceededAtMs);
    }
    if (patch.masterLastExportDate !== undefined) {
      sets.push('master_last_export_date = ?');
      args.push(patch.masterLastExportDate);
    }
    if (patch.masterPostCount !== undefined) {
      sets.push('master_post_count = ?, master_post_count_raw = ?');
      args.push(patch.masterPostCount, String(patch.masterPostCount));
    }
    args.push(accountScope, pageId);
    this.db
      .prepare(`UPDATE library_pages SET ${sets.join(', ')} WHERE account_scope = ? AND id = ?`)
      .run(...args);
  }

  private mapBatchRow(r: Record<string, unknown>): WriteBatchRecord {
    const statusParsed = WriteBatchStatusSchema.safeParse(asStr(r.status));
    const stageParsed = WriteStageIdSchema.safeParse(asStr(r.current_stage));
    const subParsed = WriteTargetSettleStatusSchema.safeParse(asStr(r.subsheet_status));
    const masterParsed = WriteTargetSettleStatusSchema.safeParse(asStr(r.master_status));
    const modeRaw = asStr(r.mode);
    const createdAtMs = asInt(r.created_at_ms, 0);
    return {
      id: asStr(r.id),
      accountScope: asStr(r.account_scope),
      directoryId: asStr(r.directory_id),
      pageId: asStr(r.page_id),
      pageName: asStr(r.page_name),
      platform: asPlatform(r.platform),
      mode:
        modeRaw === 'targeted_cell_test'
          ? 'targeted_cell_test'
          : modeRaw === 'targeted_backfill'
            ? 'targeted_backfill'
            : 'single_page_update',
      status: statusParsed.success ? statusParsed.data : 'failed',
      currentStage: stageParsed.success ? stageParsed.data : 'check_sheet',
      subsheetStatus: subParsed.success ? subParsed.data : 'pending',
      masterStatus: masterParsed.success ? masterParsed.data : 'pending',
      target: safeJsonParse<WriteTargetDescriptor>(r.target_json, {
        directoryId: asStr(r.directory_id),
        directoryName: '',
        masterSpreadsheetId: '',
        masterSheetGid: 0,
        masterSheetName: '',
        masterRowNumber: 2,
        pageId: asStr(r.page_id),
        pageName: asStr(r.page_name),
        platform: asPlatform(r.platform),
        subSpreadsheetId: '',
        subSheetGid: 0,
        subSheetTitle: '',
        headerSignature: '',
        matchedColumns: [],
      }),
      filterScope: safeJsonParse<WriteFilterScope>(r.filter_scope_json, {
        recentDays: 7,
        maxCount: 50,
        minLikes: 0,
        onlyReels: false,
        duplicatePolicy: 'update_metrics',
        isPartialScope: true,
      }),
      preview: safeJsonParse<SinglePageWritePreviewSummary | null>(r.preview_json, null),
      telemetry: {
        ...createInitialWriteTelemetry(false, createdAtMs),
        ...safeJsonParse<Partial<WriteBatchTelemetry>>(r.telemetry_json, {}),
      },
      backfillSummary: safeJsonParse<BackfillBatchSummary | null>(r.backfill_summary_json, null),
      newlyAddedPostIds: safeJsonParse<string[]>(r.newly_added_post_ids_json, []),
      lastError: asNullableStr(r.last_error),
      summaryDismissed: asInt(r.summary_dismissed, 0) === 1,
      businessDateYmd: asNullableStr(r.business_date_ymd),
      previewExpiresAtMs: asNullableInt(r.preview_expires_at_ms),
      previewConsumedAtMs: asNullableInt(r.preview_consumed_at_ms),
      stopRequestedAtMs: asNullableInt(r.stop_requested_at_ms),
      parentGroupJobId: asNullableStr(r.parent_group_job_id),
      createdAtMs,
      updatedAtMs: asInt(r.updated_at_ms, 0),
      finishedAtMs: asNullableInt(r.finished_at_ms),
    };
  }

  private mapIntentRow(r: Record<string, unknown>): WriteIntentRecord {
    const kindParsed = WriteIntentTargetKindSchema.safeParse(asStr(r.target_kind));
    const statusParsed = WriteIntentStatusSchema.safeParse(asStr(r.status));
    return {
      id: asStr(r.id),
      batchId: asStr(r.batch_id),
      accountScope: asStr(r.account_scope),
      targetKind: kindParsed.success ? kindParsed.data : 'subsheet_update',
      chunkIndex: asInt(r.chunk_index, 0),
      spreadsheetId: asStr(r.spreadsheet_id),
      sheetGid: asInt(r.sheet_gid, 0),
      sheetTitle: asStr(r.sheet_title),
      payloadJson: asStr(r.payload_json),
      expectedFingerprint: asStr(r.expected_fingerprint),
      status: statusParsed.success ? statusParsed.data : 'failed',
      attemptCount: asInt(r.attempt_count, 0),
      httpRequestsUsed: asInt(r.http_requests_used, 0),
      lastError: asNullableStr(r.last_error),
      createdAtMs: asInt(r.created_at_ms, 0),
      updatedAtMs: asInt(r.updated_at_ms, 0),
      confirmedAtMs: asNullableInt(r.confirmed_at_ms),
    };
  }

  private mapQuarantineRow(r: Record<string, unknown>): OversizeQuarantineRecord {
    const statusParsed = QuarantineStatusSchema.safeParse(asStr(r.status));
    const opRaw = asStr(r.operation_kind);
    return {
      id: asStr(r.id),
      batchId: asStr(r.batch_id),
      accountScope: asStr(r.account_scope),
      directoryId: asStr(r.directory_id),
      pageId: asStr(r.page_id),
      pageName: asStr(r.page_name),
      subSpreadsheetId: asStr(r.sub_spreadsheet_id),
      subSheetGid: asInt(r.sub_sheet_gid, 0),
      subSheetTitle: asStr(r.sub_sheet_title),
      sheetRowNumber: asNullableInt(r.sheet_row_number),
      postId: asStr(r.post_id),
      sourceRecordId: asStr(r.source_record_id),
      columnKey: asStr(r.column_key),
      columnHeader: asStr(r.column_header),
      colIndex: asInt(r.col_index, 0),
      operationKind: opRaw === 'append' ? 'append' : 'update',
      fullValue: asStr(r.full_value),
      charLength: asInt(r.char_length, 0),
      baselineFormatted: asStr(r.baseline_formatted),
      baselineFormula: asStr(r.baseline_formula),
      headerSignature: asStr(r.header_signature),
      bindingGeneration: asInt(r.binding_generation, 0),
      status: statusParsed.success ? statusParsed.data : 'quarantined',
      truncatedPreview: asStr(r.truncated_preview),
      writeIntentId: asNullableStr(r.write_intent_id),
      truncatedValueFingerprint: asNullableStr(r.truncated_value_fingerprint),
      decisionClaimedAtMs: asNullableInt(r.decision_claimed_at_ms),
      lastError: asNullableStr(r.last_error),
      createdAtMs: asInt(r.created_at_ms, 0),
      updatedAtMs: asInt(r.updated_at_ms, 0),
      resolvedAtMs: asNullableInt(r.resolved_at_ms),
    };
  }
}
