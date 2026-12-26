import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { asInt, asNullableInt, asNullableStr, asStr } from './library-store-schema.js';
import {
  BackfillFieldKeySchema,
  BackfillResultStatusSchema,
  BackfillTargetColumnKeySchema,
  LIBRARY_BACKFILL_SCHEMA_SQL,
  formatBackfillFieldLabel,
  type BackfillBatchSummary,
  type BackfillFieldGroup,
  type BackfillFieldItemDetail,
  type BackfillPlannedFieldSpec,
  type BackfillPreviewRowItem,
  type BackfillResultRecord,
  type BackfillResultStatus,
  type BackfillRowOutcomeDetail,
  type BackfillServiceCallCounts,
  type BackfillServiceOptions,
  type BackfillTargetColumnKey,
  type BackfillTargetRecord,
} from './library-backfill-schema.js';

function classifyMirrorAudioState(params: {
  readonly audioText: string;
  readonly audioTextZh: string;
  readonly postType: string;
  readonly postUrl: string;
}): 'ready' | 'missing' | 'not_applicable' | 'unknown' {
  const hasAudio =
    (params.audioText.trim().length > 0 && params.audioText.trim() !== '/') ||
    (params.audioTextZh.trim().length > 0 && params.audioTextZh.trim() !== '/');
  if (hasAudio) return 'ready';
  const pt = params.postType.trim().toLowerCase();
  const url = params.postUrl.trim().toLowerCase();
  if (
    pt.includes('视频') ||
    pt.includes('video') ||
    pt.includes('reel') ||
    pt.includes('shorts') ||
    pt.includes('直播') ||
    /\/(?:reel|reels|shorts|videos?|watch)\b/i.test(url) ||
    url.includes('youtu.be/') ||
    url.includes('tiktok.com/')
  ) {
    return 'missing';
  }
  if (
    pt.includes('图文') ||
    pt.includes('图片') ||
    pt.includes('纯文本') ||
    pt.includes('文本') ||
    pt.includes('链接') ||
    pt.includes('photo') ||
    pt.includes('image') ||
    pt.includes('text')
  ) {
    return 'not_applicable';
  }
  return 'unknown';
}

export class PostLibraryBackfillStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(LIBRARY_BACKFILL_SCHEMA_SQL);
    this.ensureSchemaUpgrades();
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
    ensureColumns('library_backfill_targets', [['depends_on_target_id', 'TEXT']]);
    ensureColumns('library_backfill_results', [
      ['source_value_fingerprint', 'TEXT'],
      ['written_value', 'TEXT'],
    ]);
  }

  saveTargetPlanAndInitialResults(params: {
    readonly batchId: string;
    readonly accountScope: string;
    readonly pageId: string;
    readonly targets: readonly BackfillPlannedFieldSpec[];
    readonly nowMs?: number;
  }): void {
    const now = params.nowMs ?? Date.now();
    this.db.exec('BEGIN');
    try {
      const insTarget = this.db.prepare(
        `INSERT OR IGNORE INTO library_backfill_targets (
          id, batch_id, account_scope, page_id, sheet_row_number,
          post_id, source_record_id, post_url, post_type, short_copy,
          field_key, column_key, column_header, col_index,
          source_fingerprint, source_text_snapshot, depends_on_target_id,
          baseline_formatted, baseline_formula,
          created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insResult = this.db.prepare(
        `INSERT OR IGNORE INTO library_backfill_results (
          target_id, batch_id, account_scope, status,
          generated_value, source_value_fingerprint, service_provider, service_error,
          conflict_kind, conflict_message, write_intent_id, quarantine_id,
          generated_at_ms, confirmed_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'planned', NULL, NULL, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
      );
      for (const t of params.targets) {
        insTarget.run(
          t.targetId,
          params.batchId,
          params.accountScope,
          params.pageId,
          t.sheetRowNumber,
          t.postId,
          t.sourceRecordId,
          t.postUrl,
          t.postType,
          t.shortCopy,
          t.fieldKey,
          t.columnKey,
          t.columnHeader,
          t.colIndex,
          t.sourceFingerprint,
          t.sourceTextSnapshot,
          t.dependsOnTargetId ?? null,
          t.baselineFormatted,
          t.baselineFormula,
          now,
        );
        insResult.run(t.targetId, params.batchId, params.accountScope, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  listTargets(accountScope: string, batchId: string): BackfillTargetRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_backfill_targets
         WHERE account_scope = ? AND batch_id = ?
         ORDER BY sheet_row_number ASC, field_key ASC`,
      )
      .all(accountScope, batchId);
    return rows.map((r) => this.mapTargetRow(r));
  }

  listResults(accountScope: string, batchId: string): BackfillResultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_backfill_results
         WHERE account_scope = ? AND batch_id = ?`,
      )
      .all(accountScope, batchId);
    return rows.map((r) => this.mapResultRow(r));
  }

  listCombinedItems(accountScope: string, batchId: string): BackfillFieldItemDetail[] {
    const targets = this.listTargets(accountScope, batchId);
    const results = this.listResults(accountScope, batchId);
    const resMap = new Map(results.map((r) => [r.targetId, r]));
    return targets.map((target) => ({
      target,
      result: resMap.get(target.id) ?? {
        targetId: target.id,
        batchId: target.batchId,
        accountScope: target.accountScope,
        status: 'planned',
        generatedValue: null,
        writtenValue: null,
        sourceValueFingerprint: null,
        serviceProvider: '',
        serviceError: null,
        conflictKind: null,
        conflictMessage: null,
        writeIntentId: null,
        quarantineId: null,
        generatedAtMs: null,
        confirmedAtMs: null,
        updatedAtMs: target.createdAtMs,
      },
    }));
  }

  getResult(accountScope: string, targetId: string): BackfillResultRecord | null {
    const row = this.db
      .prepare('SELECT * FROM library_backfill_results WHERE account_scope = ? AND target_id = ?')
      .get(accountScope, targetId);
    return row ? this.mapResultRow(row) : null;
  }

  updateResult(
    accountScope: string,
    targetId: string,
    patch: {
      readonly status?: BackfillResultStatus;
      readonly generatedValue?: string | null;
      readonly writtenValue?: string | null;
      readonly sourceValueFingerprint?: string | null;
      readonly serviceProvider?: string;
      readonly serviceError?: string | null;
      readonly conflictKind?: string | null;
      readonly conflictMessage?: string | null;
      readonly writeIntentId?: string | null;
      readonly quarantineId?: string | null;
      readonly generatedAtMs?: number | null;
      readonly confirmedAtMs?: number | null;
      readonly nowMs?: number;
    },
  ): BackfillResultRecord | null {
    const existing = this.getResult(accountScope, targetId);
    if (!existing) return null;
    const now = patch.nowMs ?? Date.now();
    this.db
      .prepare(
        `UPDATE library_backfill_results
         SET status = ?,
             generated_value = ?,
             written_value = ?,
             source_value_fingerprint = ?,
             service_provider = ?,
             service_error = ?,
             conflict_kind = ?,
             conflict_message = ?,
             write_intent_id = ?,
             quarantine_id = ?,
             generated_at_ms = ?,
             confirmed_at_ms = ?,
             updated_at_ms = ?
         WHERE account_scope = ? AND target_id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.generatedValue !== undefined ? patch.generatedValue : existing.generatedValue,
        patch.writtenValue !== undefined ? patch.writtenValue : (existing.writtenValue ?? null),
        patch.sourceValueFingerprint !== undefined
          ? patch.sourceValueFingerprint
          : existing.sourceValueFingerprint,
        patch.serviceProvider !== undefined ? patch.serviceProvider : existing.serviceProvider,
        patch.serviceError !== undefined ? patch.serviceError : existing.serviceError,
        patch.conflictKind !== undefined ? patch.conflictKind : existing.conflictKind,
        patch.conflictMessage !== undefined ? patch.conflictMessage : existing.conflictMessage,
        patch.writeIntentId !== undefined ? patch.writeIntentId : existing.writeIntentId,
        patch.quarantineId !== undefined ? patch.quarantineId : existing.quarantineId,
        patch.generatedAtMs !== undefined ? patch.generatedAtMs : existing.generatedAtMs,
        patch.confirmedAtMs !== undefined ? patch.confirmedAtMs : existing.confirmedAtMs,
        now,
        accountScope,
        targetId,
      );
    return this.getResult(accountScope, targetId);
  }

  /**
   * Surgically updates ONLY the confirmed backfill columns on `library_posts` (+ FTS & missing counts)
   * without touching engagement metrics, post counts, crawl dates, or master sheet metadata!
   */
  applyConfirmedBackfillCellsToLocalMirror(params: {
    readonly accountScope: string;
    readonly pageId: string;
    readonly cells: ReadonlyArray<{
      readonly sourceRecordId: string;
      readonly postId: string;
      readonly sheetRowNumber: number;
      readonly columnKey: BackfillTargetColumnKey;
      readonly value: string;
    }>;
    readonly nowMs?: number;
  }): number {
    if (params.cells.length === 0) return 0;
    const now = params.nowMs ?? Date.now();
    const byPostKey = new Map<
      string,
      {
        readonly sourceRecordId: string;
        readonly postId: string;
        readonly sheetRowNumber: number;
        contentTextZh?: string;
        ocrText?: string;
        ocrTextZh?: string;
        audioText?: string;
        audioTextZh?: string;
      }
    >();
    for (const c of params.cells) {
      const k = c.sourceRecordId || `${c.postId}:${c.sheetRowNumber}`;
      const entry = byPostKey.get(k) ?? {
        sourceRecordId: c.sourceRecordId,
        postId: c.postId,
        sheetRowNumber: c.sheetRowNumber,
      };
      if (c.columnKey === 'contentTextTranslated') entry.contentTextZh = c.value;
      if (c.columnKey === 'ocrText') entry.ocrText = c.value;
      if (c.columnKey === 'ocrTextTranslated') entry.ocrTextZh = c.value;
      if (c.columnKey === 'audioText') entry.audioText = c.value;
      if (c.columnKey === 'audioTextTranslated') entry.audioTextZh = c.value;
      byPostKey.set(k, entry);
    }

    let updatedCount = 0;
    this.db.exec('BEGIN');
    try {
      for (const entry of byPostKey.values()) {
        const existing =
          this.db
            .prepare(
              `SELECT p.id, p.directory_id, p.post_id, p.post_url, p.post_type,
                      p.content_text, p.content_text_zh, p.ocr_text, p.ocr_text_zh,
                      p.audio_text, p.audio_text_zh, p.topic_category,
                      pg.page_name, pg.page_name_zh
               FROM library_posts p
               JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
               WHERE p.account_scope = ? AND p.page_id = ? AND (p.id = ? OR (p.post_id = ? AND p.sheet_row_number = ?))
               LIMIT 1`,
            )
            .get(
              params.accountScope,
              params.pageId,
              entry.sourceRecordId,
              entry.postId,
              entry.sheetRowNumber,
            ) ?? null;
        if (!existing) continue;

        const rowId = asStr(existing.id);
        const nextZh =
          entry.contentTextZh !== undefined ? entry.contentTextZh : asStr(existing.content_text_zh);
        const nextOcr = entry.ocrText !== undefined ? entry.ocrText : asStr(existing.ocr_text);
        const nextOcrZh =
          entry.ocrTextZh !== undefined ? entry.ocrTextZh : asStr(existing.ocr_text_zh);
        const nextAudio =
          entry.audioText !== undefined ? entry.audioText : asStr(existing.audio_text);
        const nextAudioZh =
          entry.audioTextZh !== undefined ? entry.audioTextZh : asStr(existing.audio_text_zh);
        const hasZhCopy =
          nextZh.trim().length > 0 || nextOcrZh.trim().length > 0 || nextAudioZh.trim().length > 0;
        const audioState = classifyMirrorAudioState({
          audioText: nextAudio,
          audioTextZh: nextAudioZh,
          postType: asStr(existing.post_type),
          postUrl: asStr(existing.post_url),
        });

        this.db
          .prepare(
            `UPDATE library_posts
             SET content_text_zh = ?,
                 ocr_text = ?,
                 ocr_text_zh = ?,
                 audio_text = ?,
                 audio_text_zh = ?,
                 has_zh_copy = ?,
                 audio_state = ?,
                 updated_at_ms = ?
             WHERE account_scope = ? AND id = ?`,
          )
          .run(
            nextZh,
            nextOcr,
            nextOcrZh,
            nextAudio,
            nextAudioZh,
            hasZhCopy ? 1 : 0,
            audioState,
            now,
            params.accountScope,
            rowId,
          );

        this.db
          .prepare('DELETE FROM library_posts_fts WHERE account_scope = ? AND row_id = ?')
          .run(params.accountScope, rowId);
        this.db
          .prepare(
            `INSERT INTO library_posts_fts (
              row_id, account_scope, directory_id, page_id, page_name,
              post_id, content_text, content_text_zh, ocr_text_zh, audio_text_zh, topic_category
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            rowId,
            params.accountScope,
            asStr(existing.directory_id),
            params.pageId,
            `${asStr(existing.page_name)} ${asStr(existing.page_name_zh)}`.trim(),
            asStr(existing.post_id),
            asStr(existing.content_text),
            nextZh,
            nextOcrZh,
            nextAudioZh,
            asStr(existing.topic_category),
          );
        updatedCount += 1;
      }

      if (updatedCount > 0) {
        const counts = this.db
          .prepare(
            `SELECT
              SUM(CASE WHEN audio_state = 'missing' THEN 1 ELSE 0 END) AS missing_audio,
              SUM(CASE WHEN has_zh_copy = 0 THEN 1 ELSE 0 END) AS missing_zh
             FROM library_posts
             WHERE account_scope = ? AND page_id = ?`,
          )
          .get(params.accountScope, params.pageId);
        this.db
          .prepare(
            `UPDATE library_pages
             SET missing_audio_count = ?,
                 missing_zh_count = ?,
                 updated_at_ms = ?
             WHERE account_scope = ? AND id = ?`,
          )
          .run(
            asInt(counts?.missing_audio, 0),
            asInt(counts?.missing_zh, 0),
            now,
            params.accountScope,
            params.pageId,
          );
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    return updatedCount;
  }

  computeBatchBackfillSummary(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly mode: 'selected' | 'spec';
    readonly fieldGroup: BackfillFieldGroup;
    readonly serviceOptions: BackfillServiceOptions;
    readonly selectedCount: number;
    readonly matchedCount: number;
    readonly actionablePostCount: number;
    readonly audioProcessCount: number;
    readonly audioTranscribeCount: number;
    readonly audioTranslateCount: number;
    readonly zhTranslateCount: number;
    readonly ocrProcessCount?: number;
    readonly ocrExtractCount?: number;
    readonly ocrTranslateCount?: number;
    readonly skippedBelowMinLikesCount?: number;
    readonly plannedCellCount: number;
    readonly confirmationSummaryText: string;
    readonly serviceCalls: BackfillServiceCallCounts;
  }): BackfillBatchSummary {
    const items = this.listCombinedItems(params.accountScope, params.batchId);
    let confirmedCellCount = 0;
    let failedFieldCount = 0;
    let conflictFieldCount = 0;
    let quarantinedFieldCount = 0;
    let skippedFieldCount = 0;
    let pendingFieldCount = 0;
    let unconfirmedFieldCount = 0;
    const confirmedPostIds = new Set<string>();

    for (const item of items) {
      const st = item.result.status;
      if (st === 'confirmed') {
        confirmedCellCount += 1;
        if (item.target.postId) confirmedPostIds.add(item.target.postId);
      } else if (st === 'service_failed') {
        failedFieldCount += 1;
      } else if (st === 'conflict') {
        conflictFieldCount += 1;
      } else if (st === 'quarantined') {
        quarantinedFieldCount += 1;
      } else if (st === 'skipped') {
        skippedFieldCount += 1;
      } else if (st === 'submitting' || st === 'submitted_unknown') {
        unconfirmedFieldCount += 1;
      } else {
        pendingFieldCount += 1;
      }
    }

    return {
      mode: params.mode,
      fieldGroup: params.fieldGroup,
      serviceOptions: params.serviceOptions,
      selectedCount: params.selectedCount,
      matchedCount: params.matchedCount,
      actionablePostCount: params.actionablePostCount,
      audioProcessCount: params.audioProcessCount,
      audioTranscribeCount: params.audioTranscribeCount,
      audioTranslateCount: params.audioTranslateCount,
      zhTranslateCount: params.zhTranslateCount,
      ...(params.ocrProcessCount !== undefined ? { ocrProcessCount: params.ocrProcessCount } : {}),
      ...(params.ocrExtractCount !== undefined ? { ocrExtractCount: params.ocrExtractCount } : {}),
      ...(params.ocrTranslateCount !== undefined
        ? { ocrTranslateCount: params.ocrTranslateCount }
        : {}),
      ...(params.skippedBelowMinLikesCount !== undefined
        ? { skippedBelowMinLikesCount: params.skippedBelowMinLikesCount }
        : {}),
      plannedCellCount: params.plannedCellCount,
      confirmedCellCount,
      confirmedPostCount: confirmedPostIds.size,
      failedFieldCount,
      conflictFieldCount,
      quarantinedFieldCount,
      skippedFieldCount,
      pendingFieldCount,
      unconfirmedFieldCount,
      backfilledPostIds: [...confirmedPostIds],
      serviceCalls: params.serviceCalls,
      confirmationSummaryText: params.confirmationSummaryText,
    };
  }

  buildPerRowOutcomeDetails(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly previewRows: readonly BackfillPreviewRowItem[];
  }): BackfillRowOutcomeDetail[] {
    const combined = this.listCombinedItems(params.accountScope, params.batchId);
    const itemsByRowKey = new Map<string, BackfillFieldItemDetail[]>();
    for (const it of combined) {
      const key = `${it.target.sheetRowNumber}:${it.target.postId}`;
      const list = itemsByRowKey.get(key) ?? [];
      list.push(it);
      itemsByRowKey.set(key, list);
    }

    const out: BackfillRowOutcomeDetail[] = [];
    const seenRowKeys = new Set<string>();

    for (const pr of params.previewRows) {
      const key = pr.rowNumber !== null ? `${pr.rowNumber}:${pr.postId}` : '';
      const matchedItems = key ? itemsByRowKey.get(key) : undefined;
      if (matchedItems && matchedItems.length > 0) {
        seenRowKeys.add(key);
        out.push(this.summarizeRowItems(matchedItems));
      } else {
        const isSkipped =
          pr.status === 'skipped_complete' || pr.status === 'skipped_not_applicable';
        out.push({
          rowNumber: pr.rowNumber,
          postId: pr.postId,
          sourceRecordId: pr.sourceRecordId,
          shortCopy: pr.shortCopy,
          overallStatus: isSkipped ? 'skipped' : 'rejected',
          summaryText: pr.skipReason || (isSkipped ? '已完整或不适用，跳过' : '未通过校验，未入队'),
          fields: [],
        });
      }
    }

    for (const [key, items] of itemsByRowKey.entries()) {
      if (seenRowKeys.has(key)) continue;
      out.push(this.summarizeRowItems(items));
    }

    return out;
  }

  private summarizeRowItems(items: readonly BackfillFieldItemDetail[]): BackfillRowOutcomeDetail {
    const first = items[0];
    if (!first) {
      return {
        rowNumber: null,
        postId: '',
        sourceRecordId: '',
        shortCopy: '',
        overallStatus: 'skipped',
        summaryText: '',
        fields: [],
      };
    }
    const statuses = items.map((i) => i.result.status);
    const confirmedCount = statuses.filter((s) => s === 'confirmed').length;
    const skippedCount = statuses.filter((s) => s === 'skipped').length;
    const unconfirmedCount = statuses.filter(
      (s) => s === 'submitting' || s === 'submitted_unknown',
    ).length;
    const conflictCount = statuses.filter((s) => s === 'conflict').length;
    const failedCount = statuses.filter((s) => s === 'service_failed').length;
    const quarantineCount = statuses.filter((s) => s === 'quarantined').length;
    const pendingCount = statuses.filter(
      (s) => s === 'planned' || s === 'generating' || s === 'generated',
    ).length;

    let overallStatus: BackfillRowOutcomeDetail['overallStatus'];
    if (unconfirmedCount > 0) {
      overallStatus = 'pending_review';
    } else if (confirmedCount === items.length) {
      overallStatus = 'confirmed';
    } else if (skippedCount === items.length) {
      overallStatus = 'skipped';
    } else if (confirmedCount > 0) {
      overallStatus = 'partial';
    } else if (conflictCount > 0) {
      overallStatus = 'conflict';
    } else if (quarantineCount > 0) {
      overallStatus = 'quarantined';
    } else if (failedCount > 0) {
      overallStatus = 'service_failed';
    } else if (pendingCount > 0) {
      overallStatus = 'pending';
    } else {
      overallStatus = 'skipped';
    }

    const parts: string[] = [];
    if (confirmedCount > 0) parts.push(`已回填 ${confirmedCount} 格`);
    if (unconfirmedCount > 0) parts.push(`待核对 ${unconfirmedCount} 格`);
    if (pendingCount > 0) parts.push(`待处理 ${pendingCount} 格`);
    if (conflictCount > 0) parts.push(`冲突保留原值 ${conflictCount} 格`);
    if (quarantineCount > 0) parts.push(`超长隔离 ${quarantineCount} 格`);
    if (failedCount > 0) parts.push(`服务失败 ${failedCount} 格`);
    if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 格`);

    return {
      rowNumber: first.target.sheetRowNumber,
      postId: first.target.postId,
      sourceRecordId: first.target.sourceRecordId,
      shortCopy: first.target.shortCopy,
      overallStatus,
      summaryText: parts.join(' · ') || '待处理',
      fields: items.map((it) => ({
        targetId: it.target.id,
        fieldKey: it.target.fieldKey,
        columnKey: it.target.columnKey,
        columnHeader: it.target.columnHeader || formatBackfillFieldLabel(it.target.fieldKey),
        colIndex: it.target.colIndex,
        status: it.result.status,
        generatedPreview: it.result.generatedValue ? it.result.generatedValue.slice(0, 120) : null,
        errorOrReason: it.result.conflictMessage ?? it.result.serviceError ?? null,
        quarantineId: it.result.quarantineId,
      })),
    };
  }

  private mapTargetRow(r: Record<string, unknown>): BackfillTargetRecord {
    const fk = BackfillFieldKeySchema.safeParse(asStr(r.field_key));
    const ck = BackfillTargetColumnKeySchema.safeParse(asStr(r.column_key));
    return {
      id: asStr(r.id),
      batchId: asStr(r.batch_id),
      accountScope: asStr(r.account_scope),
      pageId: asStr(r.page_id),
      sheetRowNumber: asInt(r.sheet_row_number, 2),
      postId: asStr(r.post_id),
      sourceRecordId: asStr(r.source_record_id),
      postUrl: asStr(r.post_url),
      postType: asStr(r.post_type),
      shortCopy: asStr(r.short_copy),
      fieldKey: fk.success ? fk.data : 'zh',
      columnKey: ck.success ? ck.data : 'contentTextTranslated',
      columnHeader: asStr(r.column_header),
      colIndex: asInt(r.col_index, 0),
      sourceFingerprint: asStr(r.source_fingerprint),
      sourceTextSnapshot: asStr(r.source_text_snapshot),
      dependsOnTargetId: asNullableStr(r.depends_on_target_id),
      baselineFormatted: asStr(r.baseline_formatted),
      baselineFormula: asStr(r.baseline_formula),
      createdAtMs: asInt(r.created_at_ms, 0),
    };
  }

  private mapResultRow(r: Record<string, unknown>): BackfillResultRecord {
    const st = BackfillResultStatusSchema.safeParse(asStr(r.status));
    return {
      targetId: asStr(r.target_id),
      batchId: asStr(r.batch_id),
      accountScope: asStr(r.account_scope),
      status: st.success ? st.data : 'planned',
      generatedValue: asNullableStr(r.generated_value),
      writtenValue: asNullableStr(r.written_value),
      sourceValueFingerprint: asNullableStr(r.source_value_fingerprint),
      serviceProvider: asStr(r.service_provider),
      serviceError: asNullableStr(r.service_error),
      conflictKind: asNullableStr(r.conflict_kind),
      conflictMessage: asNullableStr(r.conflict_message),
      writeIntentId: asNullableStr(r.write_intent_id),
      quarantineId: asNullableStr(r.quarantine_id),
      generatedAtMs: asNullableInt(r.generated_at_ms),
      confirmedAtMs: asNullableInt(r.confirmed_at_ms),
      updatedAtMs: asInt(r.updated_at_ms, 0),
    };
  }
}
