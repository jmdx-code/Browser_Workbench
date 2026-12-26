import { createHash } from 'node:crypto';
import {
  isAbortedBeforeSendError,
  type PluginHostSdk,
  type UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import { readSparseColumns } from '../../_shared/sheets-kit.js';
import type { AdapterExtractResult } from './adapters/adapter.js';
import type { PostExporterJobRunner } from './job-runner.js';
import { computeAccountScopeHash } from './library-store.js';
import {
  prepareWriteWithQuotaRevalidation,
  runWithManagedSheetsQuotaCall,
  runWithPreAcquiredWritePermit,
  SheetsQuotaAbortedError,
  type AccountSheetsQuotaScheduler,
  type BatchSheetsMetricsCollector,
  type SheetsQuotaPriority,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  isCellFormulaProtected,
  loadStrictSubSheetFullSnapshot,
  planTargetedCellsWrite,
  verifyLiveMasterRowForWrite,
  verifyPreCommitSnapshot,
  type StrictSubSheetSnapshot,
  type TargetedCellWriteRequestItem,
} from './library-write-planner.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  createInitialWriteTelemetry,
  exactPostIdentityKey,
  summarizeWriteIntents,
  type IntentLedgerSummary,
  type MasterRowBaseline,
  type OversizeQuarantineRecord,
  type PlannedAppendRowItem,
  type SinglePageUpdateOptions,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteConflictItem,
  type WriteFilterScope,
  type WriteStageId,
  type WriteTargetDescriptor,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { DEFAULT_BUSINESS_TIMEZONE, resolveCrawlLimitPlan } from './types.js';
import {
  createRiskLedgerExtractionTracker,
  extractViaTabWorkerOrMockAdapter,
  filterEligibleCandidatesWithRiskLedger,
  prepareWorkerProfiles,
  runHybridProfileWorker,
} from './worker-routing.js';

export interface SubSheetUpdateIntentPayload {
  readonly kind: 'subsheet_update';
  readonly valueInputOption: 'RAW' | 'USER_ENTERED';
  readonly cells: ReadonlyArray<{
    readonly postId: string;
    readonly sheetRowNumber: number;
    readonly colIndex: number;
    readonly columnKey: string;
    readonly columnHeader: string;
    readonly baselineFormatted: string;
    readonly baselineFormula: string;
    readonly nextValue: string;
  }>;
}

export interface SubSheetAppendIntentPayload {
  readonly kind: 'subsheet_append';
  readonly anchorRow: number;
  readonly rows: readonly PlannedAppendRowItem[];
}

export interface MasterUpdateIntentPayload {
  readonly kind: 'master_update';
  readonly masterRowNumber: number;
  readonly lastExportDateCol: number;
  readonly lastExportDateValue: string;
  readonly postCountCol: number;
  readonly postCountValue: string;
  readonly confirmedUniquePostCount: number;
}

export function formatTodayYmd(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function fingerprintPayload(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

export function isRateLimitOrTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate.?limit|quota|too many requests|503|502|504/i.test(msg);
}

/**
 * Matches an explicit HTTP 429 rate-limit error returned BEFORE Google Sheets executed the write.
 * Uses structured HTTP status first, falling back only to explicit host error code when status is absent.
 * Error message text may ONLY extract `retry-after` hints and MUST NEVER authorize a retry on its own.
 */
export function parseConfirmedRateLimitError(
  err: unknown,
): { readonly retryAfterSec: number | null } | null {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const rawStatus =
    err && typeof err === 'object' && 'status' in err
      ? (err as { status?: unknown }).status
      : undefined;
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : NaN;
  if (Number.isFinite(status) ? status === 429 : code === 'GOOGLE_SHEETS_RATE_LIMITED') {
    const msg = err instanceof Error ? err.message : String(err);
    const m = /retry-after=(\d+)s/i.exec(msg);
    const retryAfterSec = m?.[1] ? Number.parseInt(m[1], 10) : null;
    return { retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : null };
  }
  return null;
}

/**
 * Matches an explicit HTTP 401 unauthorized error returned BEFORE execution.
 * Uses structured HTTP status first, falling back only to explicit host error code when status is absent.
 */
export function isConfirmedUnauthorizedError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const rawStatus =
    err && typeof err === 'object' && 'status' in err
      ? (err as { status?: unknown }).status
      : undefined;
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : NaN;
  return Number.isFinite(status) ? status === 401 : code === 'GOOGLE_SHEETS_UNAUTHORIZED';
}

export function sleepAbortableMs(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? Error('ABORTED'));
    return Promise.resolve();
  }
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? Error('ABORTED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Error('ABORTED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildFilterScope(options: SinglePageUpdateOptions): WriteFilterScope {
  const hasExplicitRange = Boolean(options.dateFrom || options.dateTo);
  const isPartialScope =
    options.recentDays !== null ||
    hasExplicitRange ||
    options.minLikes > 0 ||
    options.onlyReels ||
    options.maxCount < 500;
  return {
    recentDays: options.recentDays,
    ...(options.dateFrom ? { dateFrom: options.dateFrom } : {}),
    ...(options.dateTo ? { dateTo: options.dateTo } : {}),
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    ...(options.historyBackfillMode ? { historyBackfillMode: true } : {}),
    maxCount: options.maxCount,
    minLikes: options.minLikes,
    onlyReels: options.onlyReels,
    duplicatePolicy: options.duplicatePolicy,
    isPartialScope,
  };
}

export function stageNumberFor(stage: WriteStageId): number {
  switch (stage) {
    case 'check_sheet':
      return 1;
    case 'read_posts':
      return 2;
    case 'enrich':
      return 3;
    case 'write_subsheet':
      return 4;
    case 'verify':
      return 5;
  }
}

export interface MeteredReadRuntimeOptions {
  readonly accountScope?: string;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly priority?: SheetsQuotaPriority;
  readonly signal?: AbortSignal | null;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
}

export function createMeteredReadHostForWrite(
  rawHost: PluginHostSdk,
  metrics: LibraryRequestMetricsTracker,
  runtime?: MeteredReadRuntimeOptions,
): PluginHostSdk {
  const wrapRead = async <T>(
    target: string,
    estimatedCalls: number,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const execute = () => {
      const run = () => metrics.track('sheets_read', target, fn);
      return runtime?.collector
        ? runtime.collector.trackHostCall('read', estimatedCalls, run)
        : run();
    };
    return runWithManagedSheetsQuotaCall({
      ...(runtime?.accountScope ? { accountScope: runtime.accountScope } : {}),
      kind: 'read',
      priority: runtime?.priority ?? 'high',
      ...(runtime?.quota ? { quota: runtime.quota } : {}),
      ...(runtime?.collector ? { collector: runtime.collector } : {}),
      ...(runtime?.signal !== undefined ? { signal: runtime.signal } : {}),
      ...(runtime?.onQuotaWait ? { onQuotaWait: runtime.onQuotaWait } : {}),
      fn: execute,
    });
  };

  return {
    ...rawHost,
    googleSheets: {
      ...rawHost.googleSheets,
      getSpreadsheetMeta: (id) =>
        wrapRead(`meta:${id}`, 1, () => rawHost.googleSheets.getSpreadsheetMeta(id)),
      readSheetValues: (id, name) =>
        wrapRead(`values:${id}/${name}`, 2, () => rawHost.googleSheets.readSheetValues(id, name)),
      ...(rawHost.googleSheets.readHeaderRow
        ? {
            readHeaderRow: (id: string, name: string) =>
              wrapRead(`header:${id}/${name}`, 1, () =>
                rawHost.googleSheets.readHeaderRow
                  ? rawHost.googleSheets.readHeaderRow(id, name)
                  : Promise.resolve([]),
              ),
          }
        : {}),
      ...(rawHost.googleSheets.readRanges
        ? {
            readRanges: (id, ranges, opts) => {
              if (ranges.length === 0) return Promise.resolve([]);
              return wrapRead(`batchGet:${id}(${ranges.length})`, 1, () =>
                rawHost.googleSheets.readRanges
                  ? rawHost.googleSheets.readRanges(id, ranges, opts)
                  : Promise.resolve([]),
              );
            },
          }
        : {}),
    },
  };
}

export async function assertLiveAuthorizedAccountMatches(
  rawHost: PluginHostSdk,
  expectedAccountScope: string,
): Promise<void> {
  let status: { readonly authorized: boolean; readonly authorizedEmail: string | null } | null =
    null;
  try {
    status = await rawHost.googleSheets.status();
  } catch (err) {
    throw new SandboxWriteDeniedError(
      'SANDBOX_ACCOUNT_MISMATCH',
      `无法核实当前 Google 授权身份，已停止后续写入：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const email = status?.authorizedEmail?.trim() ?? '';
  if (!status?.authorized || !email) {
    throw new SandboxWriteDeniedError(
      'SANDBOX_ACCOUNT_MISMATCH',
      '检测到 Google 授权已失效或撤权，已停止后续写入并保留原批次等待原账号核对',
    );
  }
  const liveScope = computeAccountScopeHash(email);
  if (liveScope !== expectedAccountScope) {
    throw new SandboxWriteDeniedError(
      'SANDBOX_ACCOUNT_MISMATCH',
      '检测到实时 Google 授权账号已切换，已立即停止后续写入并保留原批次等待原账号核对',
    );
  }
}

export function verifySubSheetIntentsAgainstSnapshot(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly platform: WriteBatchRecord['platform'];
  readonly snapshot: StrictSubSheetSnapshot;
  readonly quarantinedRecords: readonly OversizeQuarantineRecord[];
  readonly nowMs: number;
}): {
  readonly ledger: IntentLedgerSummary;
  readonly confirmedChunks: number;
  readonly unconfirmedCount: number;
  readonly conflictCount: number;
  readonly plannedChunks: number;
  readonly plannedRows: number;
  readonly confirmedRows: number;
  readonly confirmedAddedPostIds: readonly string[];
  readonly conflicts: readonly WriteConflictItem[];
} {
  const { writeStore, accountScope, batchId, platform, snapshot, quarantinedRecords, nowMs } =
    params;
  const intents = writeStore
    .listBatchIntents(accountScope, batchId)
    .filter((i) => i.targetKind === 'subsheet_update' || i.targetKind === 'subsheet_append');

  let confirmedRows = 0;
  const confirmedAddedPostIds: string[] = [];
  const conflicts: WriteConflictItem[] = [];

  for (const intent of intents) {
    if (intent.status === 'planned') {
      continue;
    }
    if (intent.status === 'confirmed') {
      try {
        const p = JSON.parse(intent.payloadJson) as
          SubSheetUpdateIntentPayload | SubSheetAppendIntentPayload;
        if (p.kind === 'subsheet_append') {
          confirmedRows += p.rows.length;
          for (const r of p.rows) confirmedAddedPostIds.push(r.postId);
        } else {
          confirmedRows += new Set(p.cells.map((c) => c.sheetRowNumber)).size;
        }
      } catch {
        // ignore
      }
      continue;
    }
    if (intent.status === 'conflict' || intent.status === 'failed' || intent.status === 'aborted') {
      continue;
    }

    const payload = JSON.parse(intent.payloadJson) as
      SubSheetUpdateIntentPayload | SubSheetAppendIntentPayload;

    if (payload.kind === 'subsheet_update') {
      let allMatched = true;
      for (const cell of payload.cells) {
        const key = exactPostIdentityKey(platform, cell.postId);
        const dupCount = key ? (snapshot.exactIdCounts.get(key) ?? 0) : 0;
        if (dupCount > 1) {
          allMatched = false;
          const dupRows: number[] = [];
          for (const [rNum, rSnap] of snapshot.rowsByNumber.entries()) {
            if (exactPostIdentityKey(platform, rSnap.postId) === key) {
              dupRows.push(rNum);
            }
          }
          dupRows.sort((a, b) => a - b);
          conflicts.push({
            kind: 'DUPLICATE_SHEET_ID',
            postId: cell.postId,
            postUrl: snapshot.rowsByNumber.get(cell.sheetRowNumber)?.postUrl ?? '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `更新回读发现精确 ID「${cell.postId}」在全表存在 ${dupCount} 行重复（第 ${dupRows.join(', ')} 行），已发送更新但存在重复冲突，不自动删行或回滚，禁止结算母表`,
          });
          continue;
        }
        const row = snapshot.rowsByNumber.get(cell.sheetRowNumber);
        if (!row || row.postId !== cell.postId) {
          allMatched = false;
          conflicts.push({
            kind: 'READBACK_FIELD_MISMATCH',
            postId: cell.postId,
            postUrl: row?.postUrl ?? '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `更新回读发现第 ${cell.sheetRowNumber} 行贴文 ID 不匹配（预期「${cell.postId}」，实际「${row?.postId ?? '空'}」）`,
          });
          continue;
        }
        const live = row.cellsByCol.get(cell.colIndex) ?? { formatted: '', formula: '' };
        const matched =
          payload.valueInputOption === 'USER_ENTERED'
            ? live.formula === cell.nextValue
            : live.formatted === cell.nextValue &&
              (live.formula === cell.nextValue || !isCellFormulaProtected(live));
        if (!matched) {
          allMatched = false;
          conflicts.push({
            kind: 'READBACK_FIELD_MISMATCH',
            postId: cell.postId,
            postUrl: row.postUrl,
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `更新回读发现第 ${cell.sheetRowNumber} 行「${cell.columnHeader}」内容与预期不一致，已标记冲突`,
          });
        }
      }
      if (allMatched) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'confirmed',
          confirmedAtMs: nowMs,
          lastError: null,
          nowMs,
        });
        confirmedRows += new Set(payload.cells.map((c) => c.sheetRowNumber)).size;
      } else {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'conflict',
          lastError:
            conflicts[0]?.message ??
            '更新回读发现部分目标格值、行身份或全表 ID 唯一性异常，已标记冲突待人工复核',
          nowMs,
        });
      }
    } else {
      const matchedRowNumbers = new Map<string, number>();
      let missingCount = 0;
      let fieldMismatchCount = 0;
      const chunkVerifiedPostIds: string[] = [];

      for (const appRow of payload.rows) {
        const key = exactPostIdentityKey(platform, appRow.postId);
        const dupCount = snapshot.exactIdCounts.get(key) ?? 0;
        const found = dupCount === 1 ? snapshot.uniqueRowByExactId.get(key) : undefined;
        if (!found) {
          missingCount += 1;
          if (dupCount > 1) {
            fieldMismatchCount += 1;
            conflicts.push({
              kind: 'DUPLICATE_SHEET_ID',
              postId: appRow.postId,
              postUrl: appRow.postUrl,
              sheetRowNumber: null,
              message: `追加回读发现精确 ID「${appRow.postId}」存在 ${dupCount} 条重复行，无法确认为新增`,
            });
          }
          continue;
        }
        matchedRowNumbers.set(appRow.postId, found.rowNumber);

        // Field-by-field verification of every expected written column (excluding quarantined oversize slots!)
        const oversizeSet = new Set(appRow.oversizeColumnKeys);
        const checks =
          appRow.expectedCells && appRow.expectedCells.length > 0
            ? appRow.expectedCells
            : snapshot.orderedColumns
                .filter((col) => !oversizeSet.has(col.key))
                .map((col) => ({
                  colIndex: col.colIndex,
                  columnKey: col.key,
                  columnHeader: col.header,
                  expectedValue: appRow.values[col.colIndex] ?? '',
                  isFormula: false,
                }));

        let rowFieldsAllMatch = true;
        for (const check of checks) {
          if (oversizeSet.has(check.columnKey)) continue;
          const live = found.cellsByCol.get(check.colIndex) ?? { formatted: '', formula: '' };
          const ok = check.isFormula
            ? live.formula === check.expectedValue
            : live.formatted === check.expectedValue &&
              (live.formula === check.expectedValue || !isCellFormulaProtected(live));
          if (!ok) {
            rowFieldsAllMatch = false;
            fieldMismatchCount += 1;
            conflicts.push({
              kind: 'READBACK_FIELD_MISMATCH',
              postId: appRow.postId,
              postUrl: appRow.postUrl,
              sheetRowNumber: found.rowNumber,
              columnKey: check.columnKey,
              columnHeader: check.columnHeader,
              message: `追加回读发现第 ${found.rowNumber} 行「${check.columnHeader}」内容与预期不一致（不得确认为本次新增）`,
            });
          }
        }
        if (rowFieldsAllMatch) {
          chunkVerifiedPostIds.push(appRow.postId);
        }
      }

      for (const q of quarantinedRecords) {
        if (q.operationKind === 'append' && q.sheetRowNumber === null) {
          const assignedRow = matchedRowNumbers.get(q.postId);
          if (assignedRow !== undefined) {
            writeStore.updateQuarantineRowNumber(accountScope, q.id, assignedRow);
          }
        }
      }

      if (missingCount === 0 && fieldMismatchCount === 0) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'confirmed',
          confirmedAtMs: nowMs,
          lastError: null,
          nowMs,
        });
        confirmedRows += payload.rows.length;
        for (const pid of chunkVerifiedPostIds) {
          confirmedAddedPostIds.push(pid);
        }
      } else if (fieldMismatchCount > 0) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'conflict',
          lastError: `追加回读检测到 ${fieldMismatchCount} 处字段/身份冲突，未计入已确认新增（禁止自动补写）`,
          nowMs,
        });
      } else {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'pending_review',
          lastError: `追加回读仅定位 ${matchedRowNumbers.size}/${payload.rows.length} 条，已停留在待核对（禁止盲目重发追加）`,
          nowMs,
        });
      }
    }
  }

  const allUpdatedIntents = writeStore.listBatchIntents(accountScope, batchId);
  const ledger = summarizeWriteIntents(allUpdatedIntents);

  return {
    ledger,
    confirmedChunks: ledger.subConfirmed,
    unconfirmedCount: ledger.subUnconfirmed + ledger.subConflict,
    conflictCount: ledger.subConflict,
    plannedChunks: ledger.subPlanned,
    plannedRows: ledger.subPlannedRows,
    confirmedRows,
    confirmedAddedPostIds,
    conflicts,
  };
}

export async function executeMasterSheetWriteback(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly signal?: AbortSignal | null;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
  readonly readHost?: PluginHostSdk;
  readonly accountScope: string;
  readonly batchId: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly masterBaseline: MasterRowBaseline;
  readonly confirmedUniquePostCount: number;
  readonly businessDateYmd: string;
  readonly skipExportDateUpdate?: boolean;
  readonly assertBindingStillCurrent?: () => void;
  readonly isControlAborted?: () => boolean;
  readonly readOnlyVerifyOnly?: boolean;
  readonly now?: () => number;
  readonly nowMs?: number;
}): Promise<{
  readonly ok: boolean;
  readonly outcome: 'confirmed' | 'conflict' | 'unknown' | 'pending_write' | 'failed';
  readonly writeCalls: number;
  readonly error: string | null;
}> {
  const {
    rawHost,
    writeStore,
    sandbox,
    metrics,
    collector,
    quota,
    signal,
    onQuotaWait,
    accountScope,
    batchId,
    directory,
    page,
    masterSheetGid,
    masterBaseline,
    confirmedUniquePostCount,
    businessDateYmd,
    assertBindingStillCurrent,
    isControlAborted,
    readOnlyVerifyOnly,
  } = params;
  const getNowMs = (): number => params.now?.() ?? params.nowMs ?? Date.now();
  const readHost =
    params.readHost ??
    createMeteredReadHostForWrite(rawHost, metrics, {
      accountScope,
      ...(collector ? { collector } : {}),
      ...(quota ? { quota } : {}),
      priority: 'high',
      ...(signal !== undefined ? { signal } : {}),
      ...(onQuotaWait ? { onQuotaWait } : {}),
    });
  const verifyReadHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    ...(collector ? { collector } : {}),
    ...(quota ? { quota } : {}),
    priority: 'high',
    signal: null,
    ...(onQuotaWait ? { onQuotaWait } : {}),
  });
  let writeCalls = 0;

  try {
    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
    assertBindingStillCurrent?.();

    const effectiveSkipExportDate =
      Boolean(params.skipExportDateUpdate) || sandbox.getActiveScopedGrant() !== null;
    const expectedCountStr = String(confirmedUniquePostCount);
    const verifyMasterNow = () =>
      verifyLiveMasterRowForWrite({
        host: readHost,
        directory,
        page,
        masterSheetGid,
        baseline: masterBaseline,
        expectedDateValue: businessDateYmd,
        expectedCountValue: expectedCountStr,
        ...(effectiveSkipExportDate ? { skipExportDateUpdate: true } : {}),
      });
    const initWaitSeq = quota?.getAccountWaitSeq(accountScope) ?? 0;
    const initialDecision = await verifyMasterNow();
    const initialCrossedWait = (quota?.getAccountWaitSeq(accountScope) ?? 0) > initWaitSeq;

    const existingMasterIntents = writeStore
      .listBatchIntents(accountScope, batchId)
      .filter((i) => i.targetKind === 'master_update');

    const settleDecision = (decision: typeof initialDecision) => {
      if (decision.decision === 'conflict') {
        const existing = existingMasterIntents.at(-1);
        if (existing) {
          writeStore.updateIntent(accountScope, existing.id, {
            status: 'conflict',
            lastError: decision.reason,
            nowMs: getNowMs(),
          });
        }
        return { ok: false, outcome: 'conflict' as const, writeCalls: 0, error: decision.reason };
      }
      if (decision.decision === 'already_applied') {
        const existing = existingMasterIntents.at(-1);
        if (existing) {
          const settledAtMs = getNowMs();
          writeStore.updateIntent(accountScope, existing.id, {
            status: 'confirmed',
            confirmedAtMs: settledAtMs,
            lastError: null,
            nowMs: settledAtMs,
          });
        }
        writeStore.updatePageCrawlMetadata(accountScope, page.id, {
          ...(!effectiveSkipExportDate ? { masterLastExportDate: businessDateYmd } : {}),
          masterPostCount: confirmedUniquePostCount,
        });
        return { ok: true, outcome: 'confirmed' as const, writeCalls: 0, error: null };
      }
      return null;
    };

    const earlySettled = settleDecision(initialDecision);
    if (earlySettled) return earlySettled;

    // Decision is 'ready_to_write': if caller requested strictly read-only verification, DO NOT write!
    if (readOnlyVerifyOnly) {
      return {
        ok: false,
        outcome: 'pending_write',
        writeCalls: 0,
        error: '母表尚未写入，请点击「写回母表统计 / 仅重试母表」执行',
      };
    }

    const assertMasterAllowAndAuth = async () => {
      sandbox.assertWriteTargetAllowed({
        accountScope,
        directoryId: directory.id,
        masterSpreadsheetId: directory.spreadsheetId,
        masterSheetGid,
        targetKind: 'master',
        targetSpreadsheetId: directory.spreadsheetId,
        targetSheetGid: masterSheetGid,
        page,
        requiredAction: 'update_master_post_count',
      });
      assertBindingStillCurrent?.();
      await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
    };

    const prepared = await prepareWriteWithQuotaRevalidation({
      accountScope,
      ...(quota ? { quota } : {}),
      ...(collector ? { collector } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(onQuotaWait ? { onQuotaWait } : {}),
      isControlAborted: () => Boolean(isControlAborted?.() || signal?.aborted),
      beforeEachVerify: assertMasterAllowAndAuth,
      runVerify: async ({ waitedForWritePermit, attempt }) => {
        if (!waitedForWritePermit && !initialCrossedWait && attempt === 0) {
          return initialDecision;
        }
        return verifyMasterNow();
      },
      shouldStopVerify: (d) => d.decision !== 'ready_to_write',
    });

    if (prepared.aborted) {
      return {
        ok: false,
        outcome: 'pending_write',
        writeCalls: 0,
        error: '配额等待期间收到暂停/停止指令，尚未写入母表',
      };
    }
    const liveDecision = prepared.result;
    if (liveDecision.decision !== 'ready_to_write') {
      const settled = settleDecision(liveDecision);
      if (settled) return settled;
      return { ok: false, outcome: 'conflict', writeCalls: 0, error: '母表核对状态异常' };
    }

    const payload: MasterUpdateIntentPayload = {
      kind: 'master_update',
      masterRowNumber: masterBaseline.masterRowNumber,
      lastExportDateCol: masterBaseline.lastExportDateCol,
      lastExportDateValue: businessDateYmd,
      postCountCol: masterBaseline.postCountCol,
      postCountValue: expectedCountStr,
      confirmedUniquePostCount,
    };
    const intent =
      existingMasterIntents.at(-1) ??
      writeStore.createIntent({
        batchId,
        accountScope,
        targetKind: 'master_update',
        chunkIndex: 999,
        spreadsheetId: directory.spreadsheetId,
        sheetGid: masterSheetGid,
        sheetTitle: liveDecision.masterTitle,
        payloadJson: JSON.stringify(payload),
        expectedFingerprint: fingerprintPayload(payload),
        status: 'planned',
        nowMs: getNowMs(),
      });

    if (isControlAborted?.() || signal?.aborted) {
      return {
        ok: false,
        outcome: 'pending_write',
        writeCalls: 0,
        error: '收到停止/暂停指令，尚未写入母表',
      };
    }

    writeStore.updateIntent(accountScope, intent.id, {
      status: 'submitting',
      attemptCount: intent.attemptCount + 1,
      nowMs: getNowMs(),
    });

    const guardedMaster = sandbox.createGuardedSheetsFacade({
      rawSheets: rawHost.googleSheets,
      accountScope,
      directoryId: directory.id,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      expectedTargetKind: 'master',
      expectedSpreadsheetId: directory.spreadsheetId,
      expectedSheetGid: masterSheetGid,
      expectedSheetTitle: liveDecision.masterTitle,
      page,
      requiredAction: 'update_master_post_count',
      metrics,
      ...(collector ? { collector } : {}),
      ...(quota ? { quota } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(onQuotaWait ? { onQuotaWait } : {}),
      onWriteCall: () => {
        writeCalls += 1;
      },
      verifyBeforeWrite: assertMasterAllowAndAuth,
    });

    try {
      await runWithPreAcquiredWritePermit(prepared.writePermit, () =>
        guardedMaster.batchUpdateCells(
          directory.spreadsheetId,
          liveDecision.masterTitle,
          liveDecision.updates,
          { valueInputOption: 'RAW' },
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof SheetsQuotaAbortedError || isAbortedBeforeSendError(err)) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'planned',
          lastError: msg,
          nowMs: getNowMs(),
        });
        return { ok: false, outcome: 'pending_write', writeCalls: 0, error: msg };
      }
      if (err instanceof SandboxWriteDeniedError) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'planned',
          lastError: msg,
          nowMs: getNowMs(),
        });
        return { ok: false, outcome: 'failed', writeCalls, error: msg };
      }
      // Network/lost-ACK after sending master update -> mark submitted_unknown (reconcile BEFORE retry!)
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'submitted_unknown',
        httpRequestsUsed: intent.httpRequestsUsed + 1,
        lastError: `母表写回响应异常，重试前将先回读核对：${msg}`,
        nowMs: getNowMs(),
      });
      return { ok: false, outcome: 'unknown', writeCalls, error: msg };
    }

    const checkCols = liveDecision.updates.map((u) => u.colIndex);
    const readback = await readSparseColumns({
      host: verifyReadHost,
      spreadsheetId: directory.spreadsheetId,
      sheetTitle: liveDecision.masterTitle,
      columns: checkCols,
      startRow: masterBaseline.masterRowNumber,
      endRow: masterBaseline.masterRowNumber,
      maxSheetRowCount: liveDecision.rowCount,
      maxSheetColumnCount: liveDecision.columnCount,
    });
    const verified = liveDecision.updates.every(
      (u) => readback.getFormatted(masterBaseline.masterRowNumber, u.colIndex).trim() === u.value,
    );
    if (!verified) {
      const errMsg = '母表写回后回读值不一致，已标记待核对';
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'conflict',
        httpRequestsUsed: intent.httpRequestsUsed + 1,
        lastError: errMsg,
        nowMs: getNowMs(),
      });
      return { ok: false, outcome: 'conflict', writeCalls, error: errMsg };
    }

    const confirmedAtMs = getNowMs();
    writeStore.updateIntent(accountScope, intent.id, {
      status: 'confirmed',
      httpRequestsUsed: intent.httpRequestsUsed + 1,
      confirmedAtMs,
      lastError: null,
      nowMs: confirmedAtMs,
    });

    writeStore.updatePageCrawlMetadata(accountScope, page.id, {
      ...(!effectiveSkipExportDate ? { masterLastExportDate: businessDateYmd } : {}),
      masterPostCount: confirmedUniquePostCount,
    });

    return { ok: true, outcome: 'confirmed', writeCalls, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof SheetsQuotaAbortedError) {
      return { ok: false, outcome: 'pending_write', writeCalls, error: msg };
    }
    return { ok: false, outcome: 'failed', writeCalls, error: msg };
  }
}

export async function executeTargetedCellsTestWriteHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly targets: readonly TargetedCellWriteRequestItem[];
  readonly previewSnapshot?: StrictSubSheetSnapshot;
  readonly buildTargetDescriptor: (
    directory: LibraryDirectoryRecord,
    page: LibraryPageRecord,
    masterSheetGid: number,
    snapshot: StrictSubSheetSnapshot,
  ) => WriteTargetDescriptor;
  readonly nowMs: number;
}): Promise<{
  readonly committed: boolean;
  readonly requiresRePreview: boolean;
  readonly updatedCellsCount: number;
  readonly conflicts: readonly WriteConflictItem[];
  readonly quarantined: readonly OversizeQuarantineRecord[];
  readonly previewSnapshot: StrictSubSheetSnapshot;
}> {
  const {
    rawHost,
    writeStore,
    sandbox,
    metrics,
    accountScope,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    targets,
    buildTargetDescriptor,
    nowMs,
  } = params;
  const readHost = createMeteredReadHostForWrite(rawHost, metrics);
  const previewSnap =
    params.previewSnapshot ??
    (await loadStrictSubSheetFullSnapshot({
      host: readHost,
      spreadsheetId: page.subSheetSpreadsheetId,
      sheetGid: subSheetGid,
      platform: page.platform,
    }));

  const liveSnap = await loadStrictSubSheetFullSnapshot({
    host: readHost,
    spreadsheetId: page.subSheetSpreadsheetId,
    sheetGid: subSheetGid,
    platform: page.platform,
  });

  const plan = planTargetedCellsWrite({
    snapshot: previewSnap,
    targets,
    accountScope,
    pageId: page.id,
    subBindingSignature: page.subBindingSignature,
    platform: page.platform,
  });

  if (plan.requiresRePreview) {
    return {
      committed: false,
      requiresRePreview: true,
      updatedCellsCount: 0,
      conflicts: plan.conflicts,
      quarantined: [],
      previewSnapshot: previewSnap,
    };
  }

  const preCommit = verifyPreCommitSnapshot({
    previewHeaderSignature: previewSnap.headerSignature,
    liveSnapshot: liveSnap,
    platform: page.platform,
    plannedUpdates: plan.plannedUpdates,
    plannedAppends: [],
  });

  const allConflicts = [...plan.conflicts, ...preCommit.conflicts];
  if (preCommit.headerChanged || preCommit.rowIdentityChanged) {
    return {
      committed: false,
      requiresRePreview: true,
      updatedCellsCount: 0,
      conflicts: allConflicts,
      quarantined: [],
      previewSnapshot: previewSnap,
    };
  }

  const batch = writeStore.createBatch({
    accountScope,
    directoryId: directory.id,
    pageId: page.id,
    pageName: page.pageName || page.pageNameZh,
    platform: page.platform,
    mode: 'targeted_cell_test',
    status: 'running',
    currentStage: 'write_subsheet',
    target: buildTargetDescriptor(directory, page, masterSheetGid, liveSnap),
    bindingGuardJson: JSON.stringify(guard),
    filterScope: {
      recentDays: null,
      maxCount: targets.length,
      minLikes: 0,
      onlyReels: false,
      duplicatePolicy: 'overwrite_all',
      isPartialScope: true,
    },
    preview: null,
    telemetry: createInitialWriteTelemetry(true, nowMs),
    nowMs,
  });

  const quarantined: OversizeQuarantineRecord[] = [];
  for (const ov of plan.oversizeCells) {
    quarantined.push(
      writeStore.insertQuarantineAndVerify({
        batchId: batch.id,
        accountScope,
        directoryId: directory.id,
        pageId: page.id,
        pageName: page.pageName || page.pageNameZh,
        subSpreadsheetId: liveSnap.spreadsheetId,
        subSheetGid: liveSnap.sheetGid,
        subSheetTitle: liveSnap.sheetTitle,
        sheetRowNumber: ov.sheetRowNumber,
        postId: ov.postId,
        sourceRecordId: ov.sourceRecordId,
        columnKey: ov.columnKey,
        columnHeader: ov.columnHeader,
        colIndex: ov.colIndex,
        operationKind: 'update',
        fullValue: ov.fullValue,
        baselineFormatted: ov.baselineFormatted,
        baselineFormula: ov.baselineFormula,
        headerSignature: liveSnap.headerSignature,
        bindingGeneration: page.bindingGeneration,
        nowMs,
      }),
    );
  }

  await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
  const guardedSubSheets = sandbox.createGuardedSheetsFacade({
    rawSheets: rawHost.googleSheets,
    accountScope,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    expectedTargetKind: 'subsheet',
    expectedSpreadsheetId: liveSnap.spreadsheetId,
    expectedSheetGid: liveSnap.sheetGid,
    expectedSheetTitle: liveSnap.sheetTitle,
    metrics,
    verifyBeforeWrite: () => assertLiveAuthorizedAccountMatches(rawHost, accountScope),
  });

  const rawUpdates = preCommit.approvedUpdates.filter((u) => u.valueInputOption === 'RAW');
  const formulaUpdates = preCommit.approvedUpdates.filter(
    (u) => u.valueInputOption === 'USER_ENTERED',
  );

  if (rawUpdates.length > 0) {
    await guardedSubSheets.batchUpdateCells(
      liveSnap.spreadsheetId,
      liveSnap.sheetTitle,
      rawUpdates.map((u) => ({
        rowNumber: u.sheetRowNumber,
        colIndex: u.colIndex,
        value: u.nextValue,
      })),
      { valueInputOption: 'RAW' },
    );
  }
  if (formulaUpdates.length > 0) {
    await guardedSubSheets.batchUpdateCells(
      liveSnap.spreadsheetId,
      liveSnap.sheetTitle,
      formulaUpdates.map((u) => ({
        rowNumber: u.sheetRowNumber,
        colIndex: u.colIndex,
        value: u.nextValue,
      })),
      { valueInputOption: 'USER_ENTERED' },
    );
  }

  writeStore.updateBatch(accountScope, batch.id, {
    status: allConflicts.length > 0 || quarantined.length > 0 ? 'partial' : 'completed',
    currentStage: 'verify',
    subsheetStatus: 'confirmed',
    masterStatus: 'skipped',
    finishedAtMs: nowMs,
    nowMs,
  });

  return {
    committed: preCommit.approvedUpdates.length > 0,
    requiresRePreview: false,
    updatedCellsCount: preCommit.approvedUpdates.length,
    conflicts: allConflicts,
    quarantined,
    previewSnapshot: previewSnap,
  };
}

export async function extractSinglePagePostsLive(params: {
  readonly rawHost: PluginHostSdk;
  readonly jobRunner: PostExporterJobRunner | undefined;
  readonly page: LibraryPageRecord;
  readonly options: SinglePageUpdateOptions;
  readonly signal: AbortSignal;
  readonly nowMs: number;
  readonly knownPostIds?: ReadonlySet<string>;
  readonly onFound: (count: number, newestIso: string | null) => void;
  readonly onResolvedTargetOwnerId?: (ownerId: string | null) => void;
}): Promise<readonly UnifiedPostRecord[]> {
  const {
    rawHost,
    jobRunner,
    page,
    options,
    signal,
    nowMs,
    knownPostIds,
    onFound,
    onResolvedTargetOwnerId,
  } = params;
  if (!jobRunner) {
    throw Error('JOB_RUNNER_UNAVAILABLE: 未挂载平台采集执行器');
  }
  if (!page.pageUrl.trim()) {
    throw Error('PAGE_URL_EMPTY: 专页缺少有效主页链接');
  }
  const adapter = jobRunner.getAdapter(page.platform);
  if (!adapter.enabled) {
    throw Error(`PLATFORM_ADAPTER_DISABLED: ${page.platform} 采集适配器未启用`);
  }

  const { profiles: candidates, configuredButOffline } = await jobRunner.resolveProfilesForPlatform(
    page.platform,
    options.profileIds,
  );
  if (candidates.length === 0) {
    throw Error(
      configuredButOffline
        ? `NO_READY_BROWSER: ${page.platform} 已分配的浏览器载体当前均离线`
        : `NO_READY_BROWSER: 当前没有在线的 ${page.platform} 浏览器载体`,
    );
  }

  const riskLedger = jobRunner.getRiskLedger?.();
  const eligibleCandidates = filterEligibleCandidatesWithRiskLedger(
    riskLedger,
    candidates,
    page.platform,
  );
  const dispatch = await prepareWorkerProfiles(rawHost, eligibleCandidates);
  if (dispatch.workerProfiles.length === 0) {
    throw Error('NO_READY_BROWSER: 浏览器载体均被占用，请稍后重试');
  }
  const profileId = dispatch.workerProfiles[0];
  if (!profileId) {
    throw Error('NO_READY_BROWSER: 无法分配在线浏览器载体');
  }
  const riskTracker = createRiskLedgerExtractionTracker(riskLedger, profileId, page.platform);

  const hasExplicitRange = Boolean(options.dateFrom || options.dateTo);
  const limitPlan = resolveCrawlLimitPlan({
    limitMode: hasExplicitRange ? 'date_range' : options.recentDays ? 'recent_days' : 'max_count',
    ...(!hasExplicitRange && options.recentDays !== null ? { recentDays: options.recentDays } : {}),
    ...(options.dateFrom ? { dateFrom: options.dateFrom } : {}),
    ...(options.dateTo ? { dateTo: options.dateTo } : {}),
    timeZone: options.timeZone ?? DEFAULT_BUSINESS_TIMEZONE,
    maxCount: options.maxCount,
    nowMs,
  });
  const dateFromMs = limitPlan.dateFromMs;
  const dateToMs = limitPlan.dateToMs;

  let extracted: AdapterExtractResult | null = null;
  let failureError: string | null = null;
  let claimed = false;

  const singleItem = {
    itemId: `stage2a_${page.id}`,
    platform: page.platform,
    mode: 'profile' as const,
    targetUrl: page.pageUrl,
  };

  const checkpointStore =
    typeof (jobRunner as { getStore?: () => unknown }).getStore === 'function'
      ? jobRunner.getStore()
      : null;
  const checkpointItemId = `lib_cp_${page.id}`;
  const checkpointJobId = `lib_preview_${page.directoryId}`;
  const saveConvergedCheckpoint = (
    snapshot: import('./adapters/adapter.js').AdapterCheckpointSnapshot,
    status: 'in_progress' | 'recoverable' = 'in_progress',
    lastError: string | null = null,
  ): void => {
    checkpointStore?.saveItemCheckpoint({
      itemId: checkpointItemId,
      jobId: checkpointJobId,
      platform: page.platform,
      targetUrl: page.pageUrl,
      round: snapshot.round,
      status,
      resolvedTargetOwnerId: snapshot.resolvedTargetOwnerId ?? null,
      posts: snapshot.posts,
      attributionConflicts: snapshot.attributionConflicts ?? [],
      lastError,
      pageId: page.id,
      directoryId: page.directoryId,
      accountScope: page.accountScope,
      stopReason: snapshot.stopReason ?? snapshot.coverage?.stopReason ?? null,
      earliestPublishedAtIso: snapshot.coverage?.earliestFoundPublishedAtIso ?? null,
      requestedDateFromIso: snapshot.coverage?.requestedDateFromIso ?? null,
      pendingGapFromIso: snapshot.coverage?.pendingDateGapFromIso ?? null,
      pendingGapToIso: snapshot.coverage?.pendingDateGapToIso ?? null,
    });
  };

  try {
    await runHybridProfileWorker({
      host: rawHost,
      profileId,
      purpose: `stage2a-library-update:${page.platform}`,
      jobSignal: signal,
      isStopped: () => signal.aborted,
      claimNext: () => {
        if (claimed) return undefined;
        claimed = true;
        return singleItem;
      },
      getTimeoutMs: () => 180_000,
      getMaxTotalTimeoutMs: () => 900_000,
      getTargetSpec: (it) => ({
        platform: it.platform,
        mode: it.mode,
        targetUrl: it.targetUrl,
      }),
      onWorkerStart: () => {},
      onWorkerEnd: () => {},
      onItemStart: () => {},
      runWithTabWorker: async (it, handle, itemSignal, navigateToTarget, reportProgress) => {
        const handleProgress = (count: number, progressToken?: string): void => {
          reportProgress?.(progressToken ?? count);
          onFound(count, null);
        };
        const handleCheckpoint = (
          snapshot: import('./adapters/adapter.js').AdapterCheckpointSnapshot,
        ): void => {
          reportProgress?.(snapshot.posts.length);
          saveConvergedCheckpoint(snapshot, 'in_progress', null);
        };
        extracted = await extractViaTabWorkerOrMockAdapter({
          adapter,
          profileId,
          handle,
          mode: it.mode,
          targetUrl: it.targetUrl,
          dateFromMs: Number.isFinite(dateFromMs) ? dateFromMs : null,
          dateToMs: Number.isFinite(dateToMs) ? dateToMs : null,
          maxCount: options.maxCount,
          minLikes: options.minLikes,
          onlyReels: options.onlyReels,
          signal: itemSignal,
          ...(knownPostIds && knownPostIds.size > 0 ? { knownPostIds, knownStopThreshold: 5 } : {}),
          onPageOutcome: riskTracker.onPageOutcome,
          onProgress: handleProgress,
          onCheckpoint: handleCheckpoint,
          ...(navigateToTarget ? { navigateToTarget } : {}),
        });
        riskTracker.recordFinalResult(extracted);
      },
      runWithLegacySession: async (it, session, itemSignal, reportProgress) => {
        extracted = await adapter.extract({
          mode: it.mode,
          targetUrl: it.targetUrl,
          dateFromMs: Number.isFinite(dateFromMs) ? dateFromMs : null,
          dateToMs: Number.isFinite(dateToMs) ? dateToMs : null,
          maxCount: options.maxCount,
          onlyReels: options.onlyReels,
          session,
          signal: itemSignal,
          onProgress: (count, progressToken) => {
            reportProgress?.(progressToken ?? count);
            onFound(count, null);
          },
          onCheckpoint: (snapshot) => {
            reportProgress?.(snapshot.posts.length);
            saveConvergedCheckpoint(snapshot, 'in_progress', null);
          },
        });
        riskTracker.recordFinalResult(extracted);
      },
      onItemAbortedByJob: (_it, message) => {
        failureError = message;
      },
      onItemFailed: (_it, message) => {
        failureError = message;
      },
      onItemFinally: () => {},
    });
  } finally {
    if (dispatch.reservedLegacyProfiles.length > 0) {
      rawHost.workboard.releaseReservation(dispatch.reservedLegacyProfiles);
    }
  }

  const finalResult = extracted as AdapterExtractResult | null;
  if (finalResult?.partialRecoverable && finalResult.posts.length > 0) {
    checkpointStore?.saveItemCheckpoint({
      itemId: checkpointItemId,
      jobId: checkpointJobId,
      platform: page.platform,
      targetUrl: page.pageUrl,
      round: 0,
      status: 'recoverable',
      resolvedTargetOwnerId: finalResult.resolvedTargetOwnerId ?? null,
      posts: finalResult.posts,
      attributionConflicts: finalResult.attributionConflicts ?? [],
      lastError: finalResult.errorMessage ?? finalResult.errorCode ?? 'EXTRACTION_INTERRUPTED',
      pageId: page.id,
      directoryId: page.directoryId,
      accountScope: page.accountScope,
      stopReason: finalResult.stopReason ?? finalResult.coverage?.stopReason ?? 'timeout',
      earliestPublishedAtIso: finalResult.coverage?.earliestFoundPublishedAtIso ?? null,
      requestedDateFromIso: finalResult.coverage?.requestedDateFromIso ?? null,
      pendingGapFromIso: finalResult.coverage?.pendingDateGapFromIso ?? null,
      pendingGapToIso: finalResult.coverage?.pendingDateGapToIso ?? null,
    });
  }

  if (failureError) {
    throw Error(failureError);
  }
  if (signal.aborted) {
    throw Error('PREVIEW_ABORTED: 采集已取消或中止');
  }
  if (!finalResult) {
    throw Error('EXTRACTION_NO_RESULT: 平台采集未返回结果');
  }
  if (finalResult.status === 'VERIFICATION_REQUIRED' || finalResult.status === 'LOGIN_REQUIRED') {
    throw Error(
      finalResult.errorMessage ??
        (finalResult.status === 'VERIFICATION_REQUIRED'
          ? '触发平台安全验证，已立即停止（禁止绕过）'
          : '触发登录门禁，已立即停止'),
    );
  }
  if (finalResult.status !== 'OK') {
    throw Error(
      finalResult.errorMessage ??
        (finalResult.status === 'NOT_SUPPORTED'
          ? `PLATFORM_MODE_NOT_SUPPORTED: ${page.platform} 当前模式暂不支持采集`
          : `EXTRACTION_FAILED(${finalResult.status}): 页面采集异常，未确认为无新贴`),
    );
  }

  onResolvedTargetOwnerId?.(finalResult.resolvedTargetOwnerId ?? null);
  const combinedCandidates: UnifiedPostRecord[] =
    finalResult.attributionConflicts && finalResult.attributionConflicts.length > 0
      ? [...finalResult.posts, ...finalResult.attributionConflicts]
      : finalResult.posts;
  const newestIso = finalResult.posts.reduce<string | null>(
    (best, p) => (p.publishedAtIso && (!best || p.publishedAtIso > best) ? p.publishedAtIso : best),
    null,
  );
  onFound(combinedCandidates.length, newestIso);
  return combinedCandidates;
}

/**
 * Enforces persisted batch ownership (`library_write_batches.parent_group_job_id`) before any
 * write, retry, resume, pause, stop, or quarantine-truncate operation.
 * - Standalone single-page routes pass `expectedParentGroupJobId = null`, rejecting any batch
 *   owned by a watch-group/quick-import job even after parent stop, restart, deletion, or dismiss.
 * - Group orchestrator calls pass `expectedParentGroupJobId = job.id`, rejecting cross-job mismatch.
 */
export function assertBatchOwnershipForWriteAction(
  writeStore: PostLibraryWriteStore,
  accountScope: string,
  batchId: string,
  expectedParentGroupJobId: string | null,
): void {
  const meta = writeStore.getBatchInternalMeta(accountScope, batchId);
  if (!meta) {
    throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
  }
  const actualOwner = meta.parentGroupJobId ?? null;
  if (expectedParentGroupJobId === null) {
    if (actualOwner !== null) {
      throw Error(
        'GROUP_OWNED_BATCH_FORBIDDEN: 该批次归属常导组任务，禁止通过单页入口独立写回、续跑或控制，请返回所属组任务操作',
      );
    }
    return;
  }
  if (actualOwner !== expectedParentGroupJobId) {
    throw Error('GROUP_OWNED_BATCH_MISMATCH: 子批次归属与当前常导组任务不匹配，已拒绝操作');
  }
}

export function filterCandidatesByExplicitUpdateScope(
  posts: readonly UnifiedPostRecord[],
  options: Pick<SinglePageUpdateOptions, 'dateFrom' | 'dateTo' | 'timeZone' | 'minLikes'>,
): UnifiedPostRecord[] {
  const hasExplicitRange = Boolean(options.dateFrom || options.dateTo);
  const minLikes = Math.max(0, Math.trunc(options.minLikes ?? 0));
  if (!hasExplicitRange && minLikes <= 0) {
    return [...posts];
  }
  const timeZone = options.timeZone ?? DEFAULT_BUSINESS_TIMEZONE;
  const plan = hasExplicitRange
    ? resolveCrawlLimitPlan({
        limitMode: 'date_range',
        ...(options.dateFrom ? { dateFrom: options.dateFrom } : {}),
        ...(options.dateTo ? { dateTo: options.dateTo } : {}),
        timeZone,
      })
    : null;
  const dateFromMs = plan?.dateFromMs ?? null;
  const dateToMs = plan?.dateToMs ?? null;

  return posts.filter((post) => {
    if (
      minLikes > 0 &&
      (typeof post.likesCount !== 'number' ||
        !Number.isFinite(post.likesCount) ||
        post.likesCount < minLikes)
    ) {
      return false;
    }
    if (hasExplicitRange) {
      const ts =
        typeof post.publishedAtEpochMs === 'number' && Number.isFinite(post.publishedAtEpochMs)
          ? post.publishedAtEpochMs
          : post.publishedAtIso
            ? Date.parse(post.publishedAtIso)
            : NaN;
      if (!Number.isFinite(ts)) return false;
      if (dateFromMs !== null && ts < dateFromMs) return false;
      if (dateToMs !== null && ts > dateToMs) return false;
    }
    return true;
  });
}

export interface Stage2ACandidateFetchHook {
  (ctx: {
    readonly page: LibraryPageRecord;
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
    readonly reportProgress: (foundCount: number, newestIso: string | null) => void;
  }): Promise<readonly UnifiedPostRecord[]>;
}

export interface Stage2AEnrichHook {
  (ctx: {
    readonly posts: readonly UnifiedPostRecord[];
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
    readonly reportEnrich: (patch: Partial<WriteBatchTelemetry['enrich']>) => void;
  }): Promise<readonly UnifiedPostRecord[]>;
}
