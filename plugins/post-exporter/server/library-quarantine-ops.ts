import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { verifyBackfillQuarantineCellSnapshot } from './library-backfill-planner.js';
import type { BackfillTargetColumnKey } from './library-backfill-schema.js';
import {
  isCellStrictlyBlank,
  loadSparseBackfillSnapshot,
  type SparseBackfillSheetSnapshot,
} from './library-backfill-reader.js';
import {
  loadAndVerifyBackfillQuarantineTarget,
  parseStagedBackfillPlan,
  recomputeAndPersistBackfillBatchState,
} from './library-backfill-settle.js';
import { PostLibraryBackfillStore } from './library-backfill-store.js';
import {
  BatchSheetsMetricsCollector,
  prepareWriteWithQuotaRevalidation,
  runWithPreAcquiredWritePermit,
  SheetsQuotaAbortedError,
  type AccountSheetsQuotaScheduler,
} from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
  isConfirmedUnauthorizedError,
} from './library-write-helpers.js';
import {
  isCellFormulaProtected,
  loadStrictSubSheetFullSnapshot,
  type StrictSubSheetSnapshot,
} from './library-write-planner.js';
import { resolveBatchAfterQuarantineHandledHelper } from './library-write-preview.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  computeContentFingerprint,
  exactPostIdentityKey,
  truncateCellSafelyWithNotice,
  type OversizeQuarantineRecord,
  type QuarantineStatus,
  type WriteBatchRecord,
  type WriteIntentRecord,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { normalizeHeaderText, readSparseColumns } from '../../_shared/sheets-kit.js';
import { asStr } from './library-store-schema.js';
import type { ExportColumnKey } from './types.js';

/**
 * Atomically commits intent + quarantine + optional backfill result in a SINGLE short SQLite
 * transaction (zero network I/O inside transaction; mirror & summary run afterwards idempotently).
 * Any SQLite failure rolls back ALL three tables cleanly so ledger state never splits!
 */
function commitQuarantineTruncateSettlementTx(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly intentId: string;
  readonly quarantineId: string;
  readonly sheetRowNumber: number;
  readonly truncatedValue: string;
  readonly truncatedValueFingerprint: string;
  readonly backfillTargetId?: string | null;
  readonly nowMs?: number;
}): OversizeQuarantineRecord {
  const db = params.writeStore.getDb();
  const now = params.nowMs ?? Date.now();
  const hasBackfillResultsTable = Boolean(
    params.backfillTargetId &&
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='library_backfill_results'",
      )
      .get(),
  );
  if (hasBackfillResultsTable) {
    const cols = new Set(
      db
        .prepare('PRAGMA table_info(library_backfill_results)')
        .all()
        .map((r) => asStr(r.name)),
    );
    if (!cols.has('written_value')) {
      db.exec('ALTER TABLE library_backfill_results ADD COLUMN written_value TEXT');
    }
  }
  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE library_write_intents
       SET status = 'confirmed',
           last_error = NULL,
           confirmed_at_ms = ?,
           updated_at_ms = ?
       WHERE account_scope = ? AND id = ?`,
    ).run(now, now, params.accountScope, params.intentId);
    const qRes = db
      .prepare(
        `UPDATE library_oversize_quarantine
         SET status = 'written_truncated',
             sheet_row_number = ?,
             truncated_preview = ?,
             write_intent_id = ?,
             truncated_value_fingerprint = ?,
             last_error = NULL,
             updated_at_ms = ?,
             resolved_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        params.sheetRowNumber,
        params.truncatedValue.slice(0, 240),
        params.intentId,
        params.truncatedValueFingerprint,
        now,
        now,
        params.accountScope,
        params.quarantineId,
      );
    if (Number(qRes.changes ?? 0) !== 1) {
      throw Error('QUARANTINE_UPDATE_FAILED');
    }
    if (hasBackfillResultsTable && params.backfillTargetId) {
      db.prepare(
        `UPDATE library_backfill_results
         SET status = 'confirmed',
             written_value = ?,
             conflict_kind = NULL,
             conflict_message = NULL,
             confirmed_at_ms = ?,
             updated_at_ms = ?
         WHERE account_scope = ? AND target_id = ?`,
      ).run(params.truncatedValue, now, now, params.accountScope, params.backfillTargetId);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
  const updated = params.writeStore.getQuarantine(params.accountScope, params.quarantineId);
  if (!updated) throw Error('QUARANTINE_UPDATE_FAILED');
  return updated;
}

export interface QuarantineTruncateIntentPayload {
  readonly kind: 'quarantine_truncate';
  readonly quarantineId: string;
  readonly batchMode: 'single_page_update' | 'targeted_cell_test' | 'targeted_backfill';
  readonly sheetRowNumber: number;
  readonly colIndex: number;
  readonly columnKey: string;
  readonly columnHeader: string;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly operationKind: 'update' | 'append';
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
  readonly headerSignature: string;
  readonly bindingGeneration: number;
  readonly truncatedValue: string;
  readonly truncatedValueFingerprint: string;
  readonly backfillTargetId?: string | null;
  readonly sourceValueFingerprint?: string | null;
}

export function parseQuarantineTruncateIntentPayload(
  raw: string,
): QuarantineTruncateIntentPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<QuarantineTruncateIntentPayload>;
    if (
      parsed.kind !== 'quarantine_truncate' ||
      typeof parsed.quarantineId !== 'string' ||
      typeof parsed.sheetRowNumber !== 'number' ||
      typeof parsed.colIndex !== 'number' ||
      typeof parsed.truncatedValue !== 'string' ||
      typeof parsed.truncatedValueFingerprint !== 'string'
    ) {
      return null;
    }
    return parsed as QuarantineTruncateIntentPayload;
  } catch {
    return null;
  }
}

export function isOpenQuarantineStatus(status: QuarantineStatus): boolean {
  return status === 'quarantined' || status === 'submitting' || status === 'pending_review';
}

/**
 * Inspects ONLY the given single batch's `confirmed` `quarantine_truncate` intents and returns
 * those whose local quarantine record, backfill result, local mirror cell, or batch summary is
 * inconsistent (e.g., after a crash or SQLite error mid-settlement). Returns `[]` for healthy
 * completed batches so normal historical batches are NEVER re-scanned or re-verified.
 */
export function findInconsistentQuarantineTruncateIntentsForBatch(params: {
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore?: PostLibraryBackfillStore;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
}): WriteIntentRecord[] {
  const { libraryStore, writeStore, backfillStore, accountScope, batch } = params;
  const confirmedQIntents = writeStore
    .listBatchIntents(accountScope, batch.id)
    .filter((it) => it.targetKind === 'quarantine_truncate' && it.status === 'confirmed');
  if (confirmedQIntents.length === 0) return [];

  const inconsistent: WriteIntentRecord[] = [];
  for (const intent of confirmedQIntents) {
    const payload = parseQuarantineTruncateIntentPayload(intent.payloadJson);
    if (!payload) continue;
    const q = writeStore.getQuarantine(accountScope, payload.quarantineId);
    if (!q || q.status !== 'written_truncated') {
      inconsistent.push(intent);
      continue;
    }
    if (batch.mode === 'targeted_backfill') {
      const targetId =
        payload.backfillTargetId ??
        writeStore.getBackfillQuarantineGuardInfo(accountScope, batch.id, payload.quarantineId)
          ?.targetId ??
        null;
      if (targetId && backfillStore) {
        const fieldRes = backfillStore.getResult(accountScope, targetId);
        if (!fieldRes || fieldRes.status !== 'confirmed' || !fieldRes.writtenValue) {
          inconsistent.push(intent);
          continue;
        }
      }
      const mirrorPosts = libraryStore.getAllPostsForPage(accountScope, batch.pageId);
      const mirrorPost = mirrorPosts.find(
        (p) =>
          (payload.sourceRecordId && p.id === payload.sourceRecordId) ||
          (p.postId === payload.postId && p.sheetRowNumber === payload.sheetRowNumber),
      );
      if (mirrorPost) {
        const mirroredVal =
          payload.columnKey === 'ocrText'
            ? mirrorPost.ocrText
            : payload.columnKey === 'ocrTextTranslated'
              ? mirrorPost.ocrTextZh
              : payload.columnKey === 'audioText'
                ? mirrorPost.audioText
                : payload.columnKey === 'audioTextTranslated'
                  ? mirrorPost.audioTextZh
                  : mirrorPost.contentTextZh;
        if (mirroredVal !== payload.truncatedValue) {
          inconsistent.push(intent);
          continue;
        }
      }
      const summaryIds = batch.backfillSummary?.backfilledPostIds ?? [];
      if (
        (batch.backfillSummary?.confirmedCellCount ?? 0) === 0 ||
        (payload.postId && !summaryIds.includes(payload.postId))
      ) {
        inconsistent.push(intent);
        continue;
      }
    }
  }
  return inconsistent;
}

function throwQuarantineConflictForStatus(
  status: QuarantineStatus,
  action: 'truncate' | 'keep_local',
): never {
  if (status === 'resolved_local_only') {
    throw Error(
      'QUARANTINE_ALREADY_RESOLVED_LOCAL: 该超长字段已确认为「仅保留本地全文」，禁止再执行截断回写',
    );
  }
  if (status === 'written_truncated') {
    throw Error(
      action === 'keep_local'
        ? 'QUARANTINE_ALREADY_WRITTEN: 该超长字段已完成截断回写，无法改为仅保留本地'
        : 'QUARANTINE_ALREADY_WRITTEN: 该超长字段已完成截断回写，禁止重复消费旧确认',
    );
  }
  if (status === 'submitting' || status === 'pending_review') {
    throw Error(
      action === 'keep_local'
        ? 'QUARANTINE_WRITE_IN_PROGRESS: 该超长字段已有截断回写正在提交或待核对，禁止切换为仅保留本地（请等待完成或先只读核对）'
        : 'QUARANTINE_WRITE_IN_PROGRESS: 该超长字段已有截断回写正在提交或待核对，请先只读核对结果，禁止重复发送',
    );
  }
  throw Error(`QUARANTINE_STATE_CONFLICT: 当前隔离状态「${status}」不允许执行该操作`);
}

function isPermanentReadbackConflictError(msg: string): boolean {
  return /CONFLICT|CHANGED|FORMULA|MISMATCH|DRIFT|IDENTITY|DUPLICATE|MISSING|INVALID/.test(msg);
}

function isBindingStillMatchingGuard(params: {
  readonly libraryStore: PostLibraryStore;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly storedGuard: LibrarySyncBindingGuard | null;
  readonly expectedBindingGeneration?: number;
}): boolean {
  const { libraryStore, accountScope, batch, storedGuard, expectedBindingGeneration } = params;
  const livePage = libraryStore.getPage(accountScope, batch.pageId);
  const liveDir = libraryStore.getDirectory(accountScope, batch.directoryId);
  if (!livePage || !liveDir) return false;
  if (
    liveDir.accountScope !== accountScope ||
    liveDir.spreadsheetId !== batch.target.masterSpreadsheetId ||
    liveDir.sheetGid !== batch.target.masterSheetGid
  ) {
    return false;
  }
  if (
    livePage.accountScope !== accountScope ||
    livePage.directoryId !== batch.directoryId ||
    livePage.subSheetSpreadsheetId !== batch.target.subSpreadsheetId ||
    livePage.subSheetGid !== batch.target.subSheetGid
  ) {
    return false;
  }
  if (
    expectedBindingGeneration !== undefined &&
    expectedBindingGeneration > 0 &&
    livePage.bindingGeneration !== expectedBindingGeneration
  ) {
    return false;
  }
  if (storedGuard) {
    if (
      livePage.bindingGeneration !== storedGuard.bindingGeneration ||
      livePage.subBindingSignature !== storedGuard.subBindingSignature ||
      livePage.subSheetSpreadsheetId !== storedGuard.subSheetSpreadsheetId ||
      livePage.subSheetGid !== storedGuard.subSheetGid ||
      livePage.directoryId !== storedGuard.directoryId
    ) {
      return false;
    }
  }
  return true;
}

export function syncBatchSummaryAfterQuarantineOp(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly baseReadCount?: number;
  readonly baseWriteCount?: number;
  readonly lastErrorOverride?: string | null;
  readonly forcePendingReview?: boolean;
  readonly nowMs: number;
}): WriteBatchRecord | null {
  const {
    writeStore,
    accountScope,
    batchId,
    collector,
    baseReadCount,
    baseWriteCount,
    lastErrorOverride,
    forcePendingReview = false,
    nowMs,
  } = params;
  const batch = writeStore.getBatch(accountScope, batchId);
  if (!batch) return null;

  if (batch.mode === 'targeted_backfill') {
    const meta = writeStore.getBatchInternalMeta(accountScope, batchId);
    const stagedPlan = parseStagedBackfillPlan(meta?.stagedPlanJson ?? null);
    if (stagedPlan) {
      const backfillStore = new PostLibraryBackfillStore(writeStore.getDb());
      const metricsCollector =
        collector ??
        new BatchSheetsMetricsCollector({
          accountScope,
          batchId,
          phase: 'reconcile',
          initialStage: 'verify',
        });
      return recomputeAndPersistBackfillBatchState({
        writeStore,
        backfillStore,
        accountScope,
        batchId,
        stagedPlan,
        collector: metricsCollector,
        baseReadCount: baseReadCount ?? batch.telemetry.sheetsReadCount,
        baseWriteCount: baseWriteCount ?? batch.telemetry.sheetsWriteCount,
        serviceCalls: batch.backfillSummary?.serviceCalls ?? {
          audioTranscribe: 0,
          audioTranslate: 0,
          zhTranslate: 0,
        },
        ctrl: null,
        lastErrorOverride,
        now: () => nowMs,
      });
    }
  }

  if (forcePendingReview) {
    return (
      writeStore.updateBatch(accountScope, batchId, {
        status: 'pending_review',
        subsheetStatus: 'pending_review',
        lastError: lastErrorOverride ?? batch.lastError,
        nowMs,
      }) ?? batch
    );
  }

  return resolveBatchAfterQuarantineHandledHelper({
    writeStore,
    accountScope,
    batchId,
    nowMs,
  });
}

export async function executeTruncatedQuarantineWriteOp(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly syncService: PostLibrarySyncService;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly signal?: AbortSignal | null;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly resolveValidatedBinding: (
    accountScope: string,
    pageId: string,
  ) => {
    readonly directory: LibraryDirectoryRecord;
    readonly page: LibraryPageRecord;
    readonly guard: LibrarySyncBindingGuard;
    readonly masterSheetGid: number;
    readonly subSheetGid: number;
  };
  readonly emitWriteUpdate: () => void;
  readonly emitLibraryUpdate: () => void;
  readonly now: () => number;
  readonly accountScope: string;
  readonly quarantineId: string;
  readonly confirmed: boolean;
}): Promise<{
  readonly record: OversizeQuarantineRecord;
  readonly writtenValue: string;
  readonly resolvedRowNumber: number;
}> {
  const {
    rawHost,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    quota,
    signal,
    assertBindingStillCurrent,
    resolveValidatedBinding,
    emitWriteUpdate,
    emitLibraryUpdate,
    now,
    accountScope,
    quarantineId,
    confirmed,
  } = params;

  if (!confirmed) {
    throw Error('TRUNCATE_CONFIRMATION_REQUIRED: 截断超长字段前必须经过单独确认');
  }

  const initialQ = writeStore.getQuarantine(accountScope, quarantineId);
  if (!initialQ) {
    throw Error('QUARANTINE_NOT_FOUND: 未找到指定的超长字段隔离记录');
  }
  if (initialQ.status !== 'quarantined') {
    throwQuarantineConflictForStatus(initialQ.status, 'truncate');
  }

  const { directory, page, guard, masterSheetGid, subSheetGid } = resolveValidatedBinding(
    accountScope,
    initialQ.pageId,
  );
  const batchRecord = writeStore.getBatch(accountScope, initialQ.batchId);
  const batchMeta = writeStore.getBatchInternalMeta(accountScope, initialQ.batchId);
  const storedGuard = batchMeta?.bindingGuardJson
    ? (JSON.parse(batchMeta.bindingGuardJson) as LibrarySyncBindingGuard)
    : guard;

  if (
    page.subSheetSpreadsheetId !== initialQ.subSpreadsheetId ||
    subSheetGid !== initialQ.subSheetGid
  ) {
    throw Error('SUBSHEET_BINDING_CHANGED: 专页子表已重新绑定，拒绝回写旧隔离记录');
  }
  if (initialQ.bindingGeneration > 0 && page.bindingGeneration !== initialQ.bindingGeneration) {
    throw Error(
      'SUBSHEET_BINDING_CHANGED: 专页子表绑定代次已变更（检测到 A→B→A 改绑），拒绝回写旧隔离记录',
    );
  }
  assertBindingStillCurrent(storedGuard);

  const isBackfillBatch = batchRecord?.mode === 'targeted_backfill';
  const backfillGuardInfo = isBackfillBatch
    ? writeStore.getBackfillQuarantineGuardInfo(accountScope, initialQ.batchId, initialQ.id)
    : null;
  if (isBackfillBatch && !backfillGuardInfo) {
    throw Error(
      'BACKFILL_QUARANTINE_TARGET_MISSING: 未找到精准回填隔离记录对应的来源与依赖元数据，已拒绝截断回写（完整原文仍保留在本地）',
    );
  }

  // SYNCHRONOUS ATOMIC CLAIM BEFORE FIRST `await`:
  // Guarantees concurrent `keep-local` or duplicate `truncate-write` sees `submitting` immediately!
  const q = writeStore.tryClaimQuarantineForTruncate(accountScope, initialQ.id, now());
  if (!q) {
    const latest = writeStore.getQuarantine(accountScope, initialQ.id);
    throwQuarantineConflictForStatus(latest?.status ?? 'submitting', 'truncate');
  }

  const baseReadCount = batchRecord?.telemetry.sheetsReadCount ?? 0;
  const baseWriteCount = batchRecord?.telemetry.sheetsWriteCount ?? 0;
  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId: q.batchId,
    phase: 'reconcile',
    initialStage: 'write_subsheet',
  });

  const assertStillClaimedAndBound = async (): Promise<void> => {
    const currentQ = writeStore.getQuarantine(accountScope, q.id);
    if (!currentQ || currentQ.status !== 'submitting') {
      throwQuarantineConflictForStatus(currentQ?.status ?? 'resolved_local_only', 'truncate');
    }
    sandbox.assertWriteTargetAllowed({
      accountScope,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      targetKind: 'subsheet',
      targetSpreadsheetId: q.subSpreadsheetId,
      targetSheetGid: q.subSheetGid,
    });
    assertBindingStillCurrent(storedGuard);
    const livePage = libraryStore.getPage(accountScope, q.pageId);
    if (
      !livePage ||
      livePage.subSheetSpreadsheetId !== q.subSpreadsheetId ||
      livePage.subSheetGid !== q.subSheetGid ||
      (q.bindingGeneration > 0 && livePage.bindingGeneration !== q.bindingGeneration)
    ) {
      throw Error('SUBSHEET_BINDING_CHANGED: 专页子表绑定已变更，拒绝继续截断回写');
    }
    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
  };

  const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    ...(quota ? { quota } : {}),
    priority: 'high',
    ...(signal !== undefined ? { signal } : {}),
  });
  const verifyReadHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    ...(quota ? { quota } : {}),
    priority: 'high',
    signal: null,
  });

  return collector.run(async () => {
    let prepared: Awaited<
      ReturnType<
        typeof prepareWriteWithQuotaRevalidation<{
          readonly spreadsheetId: string;
          readonly sheetGid: number;
          readonly sheetTitle: string;
          readonly rowCount: number;
          readonly columnCount: number;
          readonly rowNumber: number;
          readonly colIndex: number;
        }>
      >
    >;

    try {
      prepared = await prepareWriteWithQuotaRevalidation({
        accountScope,
        ...(quota ? { quota } : {}),
        collector,
        ...(signal !== undefined ? { signal } : {}),
        beforeEachVerify: assertStillClaimedAndBound,
        runVerify: async () => {
          if (isBackfillBatch && backfillGuardInfo) {
            return loadAndVerifyBackfillQuarantineTarget({
              readHost,
              spreadsheetId: q.subSpreadsheetId,
              sheetGid: q.subSheetGid,
              platform: page.platform,
              expectedHeaderSignature: q.headerSignature,
              guardInfo: backfillGuardInfo,
            });
          }
          const liveSnapshot = await loadStrictSubSheetFullSnapshot({
            host: readHost,
            spreadsheetId: q.subSpreadsheetId,
            sheetGid: q.subSheetGid,
            platform: page.platform,
          });
          if (q.headerSignature && liveSnapshot.headerSignature !== q.headerSignature) {
            throw Error(
              `COLUMN_DRIFT_CONFLICT: 子表表头或列顺序已发生变化（原第 ${q.colIndex + 1} 列「${q.columnHeader}」基线已漂移），禁止直接截断写入，请重新预览确认；完整原文永久保存在本地`,
            );
          }
          const colKey = q.columnKey as ExportColumnKey;
          if (liveSnapshot.ambiguousColumnKeys.has(colKey)) {
            throw Error(
              `COLUMN_DRIFT_CONFLICT: 子表中字段「${q.columnHeader}」存在重复或含糊表头，拒绝截断写入（完整原文仍保留在本地）`,
            );
          }
          const liveCol = liveSnapshot.columnsByKey.get(colKey);
          if (
            !liveCol ||
            liveCol.colIndex !== q.colIndex ||
            normalizeHeaderText(liveSnapshot.headers[q.colIndex]) !==
              normalizeHeaderText(q.columnHeader)
          ) {
            throw Error(
              `COLUMN_DRIFT_CONFLICT: 目标列位置或表头已改变（预期第 ${q.colIndex + 1} 列「${q.columnHeader}」，当前第 ${q.colIndex + 1} 列「${liveSnapshot.headers[q.colIndex] ?? '空'}」），禁止写入其他列，请重新预览确认`,
            );
          }
          const exactKey = exactPostIdentityKey(page.platform, q.postId);
          if (!exactKey || (liveSnapshot.exactIdCounts.get(exactKey) ?? 0) !== 1) {
            throw Error(
              `QUARANTINE_ROW_RELOCATE_FAILED: 无法按精确 ID「${q.postId}」唯一重定位目标行，已拒绝截断回写`,
            );
          }
          const liveRow = liveSnapshot.uniqueRowByExactId.get(exactKey);
          if (!liveRow) {
            throw Error(`QUARANTINE_ROW_NOT_FOUND: 子表中已找不到精确 ID「${q.postId}」`);
          }
          const liveCell = liveRow.cellsByCol.get(liveCol.colIndex) ?? {
            formatted: '',
            formula: '',
          };
          if (isCellFormulaProtected(liveCell)) {
            throw Error(
              `FORMULA_CELL_PROTECTED: 第 ${liveRow.rowNumber} 行「${q.columnHeader}」当前包含公式，已拒绝截断覆盖`,
            );
          }
          const expectedFormatted = q.operationKind === 'append' ? '' : q.baselineFormatted;
          const expectedFormula = q.operationKind === 'append' ? '' : q.baselineFormula;
          if (liveCell.formatted !== expectedFormatted || liveCell.formula !== expectedFormula) {
            throw Error(
              `CELL_CHANGED_CONFLICT: 第 ${liveRow.rowNumber} 行「${q.columnHeader}」最新原值已变更，拒绝覆盖（完整原文仍保留在本地）`,
            );
          }
          return {
            spreadsheetId: liveSnapshot.spreadsheetId,
            sheetGid: liveSnapshot.sheetGid,
            sheetTitle: liveSnapshot.sheetTitle,
            rowCount: liveSnapshot.rowCount,
            columnCount: liveSnapshot.columnCount,
            rowNumber: liveRow.rowNumber,
            colIndex: liveCol.colIndex,
          };
        },
      });
      if (prepared.aborted) {
        throw new SheetsQuotaAbortedError('截断回写配额等待期间被中止，未发送远程请求');
      }
    } catch (err) {
      // Guaranteed 0 remote write occurred before intent creation -> revert claim cleanly.
      const msg = err instanceof Error ? err.message : String(err);
      writeStore.revertPreSendQuarantineClaim(accountScope, q.id, msg, now());
      emitWriteUpdate();
      throw err;
    }

    const verifiedTarget = prepared.result;
    const trunc = truncateCellSafelyWithNotice(q.fullValue);
    const truncFp = computeContentFingerprint(trunc.truncatedValue);

    // Re-verify claim & binding right before persisting the durable pre-send write intent.
    try {
      await assertStillClaimedAndBound();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeStore.revertPreSendQuarantineClaim(accountScope, q.id, msg, now());
      emitWriteUpdate();
      throw err;
    }

    const existingIntents = writeStore.listBatchIntents(accountScope, q.batchId);
    const nextChunkIdx = existingIntents.reduce((m, it) => Math.max(m, it.chunkIndex + 1), 0);
    const intentPayload: QuarantineTruncateIntentPayload = {
      kind: 'quarantine_truncate',
      quarantineId: q.id,
      batchMode: batchRecord?.mode ?? 'single_page_update',
      sheetRowNumber: verifiedTarget.rowNumber,
      colIndex: verifiedTarget.colIndex,
      columnKey: q.columnKey,
      columnHeader: q.columnHeader,
      postId: q.postId,
      sourceRecordId: q.sourceRecordId,
      operationKind: q.operationKind,
      baselineFormatted: q.baselineFormatted,
      baselineFormula: q.baselineFormula,
      headerSignature: q.headerSignature,
      bindingGeneration: q.bindingGeneration || storedGuard.bindingGeneration,
      truncatedValue: trunc.truncatedValue,
      truncatedValueFingerprint: truncFp,
      backfillTargetId: backfillGuardInfo?.targetId ?? null,
      sourceValueFingerprint: backfillGuardInfo?.sourceValueFingerprint ?? null,
    };

    const createdIntent = writeStore.createIntent({
      batchId: q.batchId,
      accountScope,
      targetKind: 'quarantine_truncate',
      chunkIndex: nextChunkIdx,
      spreadsheetId: verifiedTarget.spreadsheetId,
      sheetGid: verifiedTarget.sheetGid,
      sheetTitle: verifiedTarget.sheetTitle,
      payloadJson: JSON.stringify(intentPayload),
      expectedFingerprint: truncFp,
      status: 'planned',
      nowMs: now(),
    });
    const claimedIntent = writeStore.tryClaimPlannedIntent(accountScope, createdIntent.id, now());
    if (!claimedIntent) {
      writeStore.revertPreSendQuarantineClaim(
        accountScope,
        q.id,
        '截断写入意图领取失败，未发起远程写入',
        now(),
      );
      throw Error('QUARANTINE_WRITE_IN_PROGRESS: 截断写入意图已被其他操作占用');
    }
    writeStore.attachQuarantineWriteIntent(accountScope, q.id, {
      writeIntentId: claimedIntent.id,
      truncatedValueFingerprint: truncFp,
      truncatedPreview: trunc.truncatedValue.slice(0, 240),
      sheetRowNumber: verifiedTarget.rowNumber,
      nowMs: now(),
    });
    if (isBackfillBatch && backfillGuardInfo) {
      writeStore.markBackfillQuarantineState(accountScope, backfillGuardInfo.targetId, {
        status: 'submitting',
        writeIntentId: claimedIntent.id,
        nowMs: now(),
      });
    }

    const guardedSubSheets = sandbox.createGuardedSheetsFacade({
      rawSheets: rawHost.googleSheets,
      accountScope,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      expectedTargetKind: 'subsheet',
      expectedSpreadsheetId: verifiedTarget.spreadsheetId,
      expectedSheetGid: verifiedTarget.sheetGid,
      expectedSheetTitle: verifiedTarget.sheetTitle,
      metrics,
      collector,
      ...(quota ? { quota } : {}),
      ...(signal !== undefined ? { signal } : {}),
      verifyBeforeWrite: assertStillClaimedAndBound,
    });

    try {
      await runWithPreAcquiredWritePermit(prepared.writePermit, () =>
        guardedSubSheets.batchUpdateCells(
          verifiedTarget.spreadsheetId,
          verifiedTarget.sheetTitle,
          [
            {
              rowNumber: verifiedTarget.rowNumber,
              colIndex: verifiedTarget.colIndex,
              value: trunc.truncatedValue,
            },
          ],
          { valueInputOption: 'RAW' },
        ),
      );
      writeStore.updateIntent(accountScope, claimedIntent.id, {
        httpRequestsUsed: claimedIntent.httpRequestsUsed + 1,
        lastError: null,
        nowMs: now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof SandboxWriteDeniedError ||
        err instanceof SheetsQuotaAbortedError ||
        isConfirmedUnauthorizedError(err)
      ) {
        // Blocked strictly before HTTP send -> abort intent and cleanly restore to `quarantined`.
        writeStore.updateIntent(accountScope, claimedIntent.id, {
          status: 'aborted',
          lastError: msg,
          nowMs: now(),
        });
        writeStore.revertAbortedQuarantineIntent(accountScope, q.id, claimedIntent.id, msg, now());
        if (isBackfillBatch && backfillGuardInfo) {
          writeStore.markBackfillQuarantineState(accountScope, backfillGuardInfo.targetId, {
            status: 'quarantined',
            writeIntentId: null,
            nowMs: now(),
          });
        }
        syncBatchSummaryAfterQuarantineOp({
          writeStore,
          accountScope,
          batchId: q.batchId,
          collector,
          baseReadCount,
          baseWriteCount,
          nowMs: now(),
        });
        emitWriteUpdate();
        throw err;
      }

      // Uncertain delivery (e.g. LOST_ACK / network error): persist recoverable pending_review state, 0 auto-resend!
      const unknownMsg = `截断回写响应未确认（已保留可核对证据，请先只读核对，禁止自动重发）：${msg}`;
      writeStore.updateIntent(accountScope, claimedIntent.id, {
        status: 'submitted_unknown',
        lastError: unknownMsg,
        nowMs: now(),
      });
      writeStore.markQuarantinePendingReview(accountScope, q.id, unknownMsg, now());
      if (isBackfillBatch && backfillGuardInfo) {
        writeStore.markBackfillQuarantineState(accountScope, backfillGuardInfo.targetId, {
          status: 'submitted_unknown',
          writeIntentId: claimedIntent.id,
          conflictKind: null,
          conflictMessage: unknownMsg,
          nowMs: now(),
        });
      }
      syncBatchSummaryAfterQuarantineOp({
        writeStore,
        accountScope,
        batchId: q.batchId,
        collector,
        baseReadCount,
        baseWriteCount,
        lastErrorOverride: unknownMsg,
        forcePendingReview: true,
        nowMs: now(),
      });
      emitWriteUpdate();
      throw err;
    }

    // Readback verification + POST-READ fresh binding check BEFORE confirming or projecting local mirror!
    collector.setStage('verify');
    try {
      if (isBackfillBatch && backfillGuardInfo) {
        const rbSnap = await loadSparseBackfillSnapshot({
          host: verifyReadHost,
          spreadsheetId: verifiedTarget.spreadsheetId,
          sheetGid: verifiedTarget.sheetGid,
          platform: page.platform,
          candidateRowNumbers: [backfillGuardInfo.sheetRowNumber],
        });
        assertBindingStillCurrent(storedGuard);
        const livePageAfterRead = libraryStore.getPage(accountScope, q.pageId);
        if (
          !livePageAfterRead ||
          livePageAfterRead.subSheetSpreadsheetId !== q.subSpreadsheetId ||
          livePageAfterRead.subSheetGid !== q.subSheetGid ||
          (q.bindingGeneration > 0 && livePageAfterRead.bindingGeneration !== q.bindingGeneration)
        ) {
          throw Error(
            'SUBSHEET_BINDING_CHANGED: 截断回读期间检测到专页子表绑定变化，拒绝确认或投影本地镜像',
          );
        }
        verifyBackfillQuarantineCellSnapshot({
          mode: 'readback',
          expectedHeaderSignature: q.headerSignature,
          liveSnapshot: rbSnap,
          platform: page.platform,
          guardInfo: backfillGuardInfo,
          expectedWrittenValue: trunc.truncatedValue,
        });
      } else {
        const readback = await readSparseColumns({
          host: verifyReadHost,
          spreadsheetId: verifiedTarget.spreadsheetId,
          sheetTitle: verifiedTarget.sheetTitle,
          columns: [verifiedTarget.colIndex],
          startRow: verifiedTarget.rowNumber,
          endRow: verifiedTarget.rowNumber,
          maxSheetRowCount: verifiedTarget.rowCount,
          maxSheetColumnCount: verifiedTarget.columnCount,
        });
        assertBindingStillCurrent(storedGuard);
        const livePageAfterRead = libraryStore.getPage(accountScope, q.pageId);
        if (
          !livePageAfterRead ||
          livePageAfterRead.subSheetSpreadsheetId !== q.subSpreadsheetId ||
          livePageAfterRead.subSheetGid !== q.subSheetGid ||
          (q.bindingGeneration > 0 && livePageAfterRead.bindingGeneration !== q.bindingGeneration)
        ) {
          throw Error(
            'SUBSHEET_BINDING_CHANGED: 截断回读期间检测到专页子表绑定变化，拒绝确认或投影本地镜像',
          );
        }
        const actualVal = readback.getFormatted(verifiedTarget.rowNumber, verifiedTarget.colIndex);
        if (actualVal !== trunc.truncatedValue) {
          throw Error('QUARANTINE_TRUNCATE_READBACK_MISMATCH: 截断回写后回读值不匹配');
        }
      }
    } catch (readbackErr) {
      const msg = readbackErr instanceof Error ? readbackErr.message : String(readbackErr);
      const isConflict = isPermanentReadbackConflictError(msg);
      writeStore.updateIntent(accountScope, claimedIntent.id, {
        status: isConflict ? 'conflict' : 'submitted_unknown',
        lastError: msg,
        nowMs: now(),
      });
      writeStore.markQuarantinePendingReview(accountScope, q.id, msg, now());
      if (isBackfillBatch && backfillGuardInfo) {
        writeStore.markBackfillQuarantineState(accountScope, backfillGuardInfo.targetId, {
          status: isConflict ? 'conflict' : 'submitted_unknown',
          writeIntentId: claimedIntent.id,
          conflictKind: isConflict ? 'READBACK_FIELD_MISMATCH' : null,
          conflictMessage: msg,
          nowMs: now(),
        });
      }
      syncBatchSummaryAfterQuarantineOp({
        writeStore,
        accountScope,
        batchId: q.batchId,
        collector,
        baseReadCount,
        baseWriteCount,
        lastErrorOverride: msg,
        forcePendingReview: !isConflict,
        nowMs: now(),
      });
      emitWriteUpdate();
      throw readbackErr;
    }

    // Verified! Commit intent + quarantine + backfill result in a SINGLE atomic SQLite transaction
    // (zero network I/O inside transaction; mirror & summary update idempotently afterwards).
    let updated: OversizeQuarantineRecord;
    try {
      updated = commitQuarantineTruncateSettlementTx({
        writeStore,
        accountScope,
        intentId: claimedIntent.id,
        quarantineId: q.id,
        sheetRowNumber: verifiedTarget.rowNumber,
        truncatedValue: trunc.truncatedValue,
        truncatedValueFingerprint: truncFp,
        backfillTargetId: isBackfillBatch && backfillGuardInfo ? backfillGuardInfo.targetId : null,
        nowMs: now(),
      });
    } catch (localErr) {
      // Transaction rolled back cleanly: preserve durable pre-send evidence and transition to
      // `pending_review` so read-only reconcile converges after restart with 0 duplicate writes!
      const msg = localErr instanceof Error ? localErr.message : String(localErr);
      const settleErrMsg = `远端截断回写已回读匹配，但本地结算落库失败（请只读核对以收敛，禁止重发）：${msg}`;
      try {
        writeStore.updateIntent(accountScope, claimedIntent.id, {
          status: 'submitted_unknown',
          lastError: settleErrMsg,
          nowMs: now(),
        });
        writeStore.markQuarantinePendingReview(accountScope, q.id, settleErrMsg, now());
        if (isBackfillBatch && backfillGuardInfo) {
          writeStore.markBackfillQuarantineState(accountScope, backfillGuardInfo.targetId, {
            status: 'submitted_unknown',
            writeIntentId: claimedIntent.id,
            conflictMessage: settleErrMsg,
            nowMs: now(),
          });
        }
        syncBatchSummaryAfterQuarantineOp({
          writeStore,
          accountScope,
          batchId: q.batchId,
          collector,
          baseReadCount,
          baseWriteCount,
          lastErrorOverride: settleErrMsg,
          forcePendingReview: true,
          nowMs: now(),
        });
        emitWriteUpdate();
      } catch {
        // Even if fallback update fails, rolled-back `submitting` state recovers on next restart!
      }
      throw localErr;
    }

    if (isBackfillBatch && backfillGuardInfo) {
      const backfillStore = new PostLibraryBackfillStore(writeStore.getDb());
      backfillStore.applyConfirmedBackfillCellsToLocalMirror({
        accountScope,
        pageId: page.id,
        cells: [
          {
            sourceRecordId: q.sourceRecordId,
            postId: q.postId,
            sheetRowNumber: verifiedTarget.rowNumber,
            columnKey: backfillGuardInfo.columnKey,
            value: trunc.truncatedValue,
          },
        ],
        nowMs: now(),
      });
      syncBatchSummaryAfterQuarantineOp({
        writeStore,
        accountScope,
        batchId: q.batchId,
        collector,
        baseReadCount,
        baseWriteCount,
        nowMs: now(),
      });
      emitLibraryUpdate();
    } else {
      await syncService.syncPageSubSheet(accountScope, page.id);
      syncBatchSummaryAfterQuarantineOp({
        writeStore,
        accountScope,
        batchId: q.batchId,
        nowMs: now(),
      });
    }

    emitWriteUpdate();
    return {
      record: updated,
      writtenValue: trunc.truncatedValue,
      resolvedRowNumber: verifiedTarget.rowNumber,
    };
  });
}

export function keepQuarantineLocalOnlyOp(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly emitWriteUpdate: () => void;
  readonly now: () => number;
  readonly accountScope: string;
  readonly quarantineId: string;
}): OversizeQuarantineRecord {
  const { writeStore, emitWriteUpdate, now, accountScope, quarantineId } = params;
  const existing = writeStore.getQuarantine(accountScope, quarantineId);
  if (!existing) {
    throw Error('QUARANTINE_NOT_FOUND: 未找到指定的超长字段隔离记录');
  }
  if (existing.status === 'resolved_local_only') {
    // Idempotent repeat confirmation of the same terminal decision (0 writes, never alters another decision).
    syncBatchSummaryAfterQuarantineOp({
      writeStore,
      accountScope,
      batchId: existing.batchId,
      nowMs: now(),
    });
    return existing;
  }
  if (existing.status !== 'quarantined') {
    throwQuarantineConflictForStatus(existing.status, 'keep_local');
  }

  const updated = writeStore.tryMarkQuarantineLocalOnly(accountScope, quarantineId, now());
  if (!updated) {
    const latest = writeStore.getQuarantine(accountScope, quarantineId);
    if (latest?.status === 'resolved_local_only') return latest;
    throwQuarantineConflictForStatus(latest?.status ?? 'submitting', 'keep_local');
  }

  const batchRecord = writeStore.getBatch(accountScope, updated.batchId);
  if (batchRecord?.mode === 'targeted_backfill') {
    const guardInfo = writeStore.getBackfillQuarantineGuardInfo(
      accountScope,
      updated.batchId,
      updated.id,
    );
    if (guardInfo) {
      // Explicitly mark `skipped` (NEVER `confirmed`), preserving full original `generated_value`
      // and NEVER hiding other `service_failed` / `conflict` items in the same batch!
      writeStore.markBackfillQuarantineState(accountScope, guardInfo.targetId, {
        status: 'skipped',
        conflictKind: 'RESOLVED_LOCAL_ONLY',
        conflictMessage: '已选择仅保留本地全文，云端单元格保持原状（未计入写格成功）',
        nowMs: now(),
      });
    }
  }

  syncBatchSummaryAfterQuarantineOp({
    writeStore,
    accountScope,
    batchId: updated.batchId,
    nowMs: now(),
  });
  emitWriteUpdate();
  return updated;
}

export function reconcileBackfillQuarantineIntentsFromSnapshot(params: {
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly storedGuard: LibrarySyncBindingGuard | null;
  readonly intents: readonly WriteIntentRecord[];
  readonly liveSnapshot: SparseBackfillSheetSnapshot | null;
  readonly isStopped: boolean;
  readonly now: () => number;
}): { readonly settledCount: number; readonly confirmedCellCount: number } {
  const {
    libraryStore,
    writeStore,
    backfillStore,
    accountScope,
    batch,
    storedGuard,
    intents,
    liveSnapshot,
    isStopped,
    now,
  } = params;

  let settledCount = 0;
  const confirmedMirrorCells: Array<{
    readonly sourceRecordId: string;
    readonly postId: string;
    readonly sheetRowNumber: number;
    readonly columnKey: BackfillTargetColumnKey;
    readonly value: string;
  }> = [];

  for (const intent of intents) {
    const payload = parseQuarantineTruncateIntentPayload(intent.payloadJson);
    if (!payload) continue;
    const q = writeStore.getQuarantine(accountScope, payload.quarantineId);
    const guardInfo = writeStore.getBackfillQuarantineGuardInfo(
      accountScope,
      batch.id,
      payload.quarantineId,
    );

    const markConflict = (kind: string, message: string) => {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'conflict',
        lastError: message,
        nowMs: now(),
      });
      if (q && q.status !== 'written_truncated' && q.status !== 'resolved_local_only') {
        writeStore.markQuarantinePendingReview(accountScope, q.id, message, now());
      }
      if (guardInfo) {
        writeStore.markBackfillQuarantineState(accountScope, guardInfo.targetId, {
          status: 'conflict',
          writeIntentId: intent.id,
          conflictKind: kind,
          conflictMessage: message,
          nowMs: now(),
        });
      }
      settledCount += 1;
    };

    // GROUP B: Fresh post-read check of page & directory against original stored guard & quarantine generation!
    const bindingOk = isBindingStillMatchingGuard({
      libraryStore,
      accountScope,
      batch,
      storedGuard,
      expectedBindingGeneration: payload.bindingGeneration,
    });
    if (!bindingOk) {
      markConflict(
        'SUBSHEET_BINDING_CHANGED',
        '核对截断意图期间检测到专页子表绑定或代次已变化，拒绝确认或投影本地镜像（0 新写）',
      );
      continue;
    }

    if (
      !liveSnapshot ||
      liveSnapshot.spreadsheetId !== batch.target.subSpreadsheetId ||
      liveSnapshot.sheetGid !== batch.target.subSheetGid
    ) {
      markConflict('SUBSHEET_BINDING_CHANGED', '核对目标文件或页签 gid 与截断意图不一致，拒绝确认');
      continue;
    }

    if (payload.headerSignature && liveSnapshot.headerSignature !== payload.headerSignature) {
      markConflict('HEADER_CHANGED', '核对检测到子表表头或列结构已变更，拒绝确认旧截断写入');
      continue;
    }

    if (!guardInfo) {
      markConflict('READBACK_FIELD_MISMATCH', '缺少精准回填隔离记录来源与依赖元数据，无法确认');
      continue;
    }

    const liveRow = liveSnapshot.rowsByNumber.get(payload.sheetRowNumber);
    const liveCell = liveRow?.cellsByCol.get(payload.colIndex) ?? { formatted: '', formula: '' };

    // Verify row identity, column integrity, source fingerprint, and dependency without throwing on target value first.
    try {
      verifyBackfillQuarantineCellSnapshot({
        mode: 'readback',
        expectedHeaderSignature: payload.headerSignature,
        liveSnapshot,
        platform: batch.platform,
        guardInfo,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      markConflict('READBACK_FIELD_MISMATCH', msg);
      continue;
    }

    if (
      !isCellFormulaProtected(liveCell) &&
      liveCell.formatted === payload.truncatedValue &&
      computeContentFingerprint(liveCell.formatted) === payload.truncatedValueFingerprint
    ) {
      // Exact match -> commit intent + quarantine + backfill result ATOMICALLY (0 writes)!
      commitQuarantineTruncateSettlementTx({
        writeStore,
        accountScope,
        intentId: intent.id,
        quarantineId: payload.quarantineId,
        sheetRowNumber: payload.sheetRowNumber,
        truncatedValue: payload.truncatedValue,
        truncatedValueFingerprint: payload.truncatedValueFingerprint,
        backfillTargetId: guardInfo.targetId,
        nowMs: now(),
      });
      confirmedMirrorCells.push({
        sourceRecordId: payload.sourceRecordId,
        postId: payload.postId,
        sheetRowNumber: payload.sheetRowNumber,
        columnKey: guardInfo.columnKey,
        value: payload.truncatedValue,
      });
      settledCount += 1;
    } else if (isCellStrictlyBlank(liveCell)) {
      const blankMsg = isStopped
        ? '批次已手动停止：只读核对确认截断内容未落表，已永久放弃重发'
        : '只读核对确认截断内容尚未落表，保持待核对（禁止自动重发）';
      writeStore.updateIntent(accountScope, intent.id, {
        status: isStopped ? 'aborted' : 'pending_review',
        lastError: blankMsg,
        nowMs: now(),
      });
      if (q && q.status !== 'written_truncated' && q.status !== 'resolved_local_only') {
        writeStore.markQuarantinePendingReview(accountScope, q.id, blankMsg, now());
      }
      writeStore.markBackfillQuarantineState(accountScope, guardInfo.targetId, {
        status: isStopped ? 'skipped' : 'submitted_unknown',
        writeIntentId: isStopped ? null : intent.id,
        conflictMessage: blankMsg,
        nowMs: now(),
      });
      if (isStopped) settledCount += 1;
    } else {
      const conflictMsg = isCellFormulaProtected(liveCell)
        ? `第 ${payload.sheetRowNumber} 行「${payload.columnHeader}」已被公式占用，截断核对冲突，已保留远端值`
        : `第 ${payload.sheetRowNumber} 行「${payload.columnHeader}」远端值与预期截断指纹不符（可能被人工修改），截断核对冲突，禁止覆盖`;
      markConflict(
        isCellFormulaProtected(liveCell) ? 'FORMULA_CELL_PROTECTED' : 'CELL_CHANGED_CONFLICT',
        conflictMsg,
      );
    }
  }

  if (confirmedMirrorCells.length > 0) {
    backfillStore.applyConfirmedBackfillCellsToLocalMirror({
      accountScope,
      pageId: batch.pageId,
      cells: confirmedMirrorCells,
      nowMs: now(),
    });
  }

  return { settledCount, confirmedCellCount: confirmedMirrorCells.length };
}

export function reconcileStage2AQuarantineIntentsFromSnapshot(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly platform: PostPlatform;
  readonly intents: readonly WriteIntentRecord[];
  readonly liveSnapshot: StrictSubSheetSnapshot;
  readonly isStopped: boolean;
  readonly now: () => number;
}): {
  readonly settledCount: number;
  readonly unconfirmedCount: number;
  readonly conflictCount: number;
  readonly lastConflictMessage: string | null;
} {
  const { writeStore, accountScope, platform, intents, liveSnapshot, isStopped, now } = params;
  let settledCount = 0;
  let unconfirmedCount = 0;
  let conflictCount = 0;
  let lastConflictMessage: string | null = null;

  for (const intent of intents) {
    const payload = parseQuarantineTruncateIntentPayload(intent.payloadJson);
    if (!payload) continue;
    const q = writeStore.getQuarantine(accountScope, payload.quarantineId);

    const markConflict = (msg: string) => {
      conflictCount += 1;
      lastConflictMessage = msg;
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'conflict',
        lastError: msg,
        nowMs: now(),
      });
      if (q && q.status !== 'written_truncated' && q.status !== 'resolved_local_only') {
        writeStore.markQuarantinePendingReview(accountScope, q.id, msg, now());
      }
    };

    if (payload.headerSignature && liveSnapshot.headerSignature !== payload.headerSignature) {
      markConflict('核对检测到子表表头变化，拒绝确认旧截断写入');
      continue;
    }
    const exactKey = exactPostIdentityKey(platform, payload.postId);
    const liveRow = exactKey ? liveSnapshot.uniqueRowByExactId.get(exactKey) : undefined;
    if (!liveRow) {
      markConflict(`核对时未找到精确 ID「${payload.postId}」，无法确认截断写入`);
      continue;
    }
    const liveCell = liveRow.cellsByCol.get(payload.colIndex) ?? { formatted: '', formula: '' };
    if (
      !isCellFormulaProtected(liveCell) &&
      liveCell.formatted === payload.truncatedValue &&
      computeContentFingerprint(liveCell.formatted) === payload.truncatedValueFingerprint
    ) {
      commitQuarantineTruncateSettlementTx({
        writeStore,
        accountScope,
        intentId: intent.id,
        quarantineId: payload.quarantineId,
        sheetRowNumber: liveRow.rowNumber,
        truncatedValue: payload.truncatedValue,
        truncatedValueFingerprint: payload.truncatedValueFingerprint,
        nowMs: now(),
      });
      settledCount += 1;
    } else if (
      liveCell.formatted ===
        (payload.operationKind === 'append' ? '' : payload.baselineFormatted) &&
      liveCell.formula === (payload.operationKind === 'append' ? '' : payload.baselineFormula)
    ) {
      const msg = isStopped
        ? '批次已手动停止：核对确认截断内容未落表，已放弃重发'
        : '只读核对确认截断内容尚未落表，保持待核对（禁止自动重发）';
      writeStore.updateIntent(accountScope, intent.id, {
        status: isStopped ? 'aborted' : 'pending_review',
        lastError: msg,
        nowMs: now(),
      });
      if (q && q.status !== 'written_truncated' && q.status !== 'resolved_local_only') {
        writeStore.markQuarantinePendingReview(accountScope, q.id, msg, now());
      }
      if (!isStopped) unconfirmedCount += 1;
    } else {
      markConflict(
        `第 ${liveRow.rowNumber} 行「${payload.columnHeader}」远端值与预期截断值不符（可能已被人工修改），拒绝覆盖`,
      );
    }
  }

  return { settledCount, unconfirmedCount, conflictCount, lastConflictMessage };
}
