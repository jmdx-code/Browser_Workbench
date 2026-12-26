import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import {
  verifyBackfillQuarantineCellSnapshot,
  verifyBackfillTargetAgainstLiveRow,
  type BackfillQuarantineGuardInput,
  type BackfillTargetDependencyCheckContext,
} from './library-backfill-planner.js';
import {
  isAudioApplicableForBackfill,
  isCellStrictlyBlank,
  loadSparseBackfillSnapshot,
  type SparseBackfillSheetSnapshot,
} from './library-backfill-reader.js';
import type {
  BackfillAudioProvider,
  BackfillFieldKey,
  BackfillOcrProvider,
  BackfillServiceCallCounts,
  BackfillTargetColumnKey,
  BackfillTargetRecord,
  BackfillTranslationProvider,
  StagedBackfillPlanPayload,
} from './library-backfill-schema.js';
import type { PostLibraryBackfillStore } from './library-backfill-store.js';
import type { BatchSheetsMetricsCollector } from './library-sheets-quota.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import type { SubSheetUpdateIntentPayload } from './library-write-helpers.js';
import { isCellFormulaProtected } from './library-write-planner.js';
import { updateStageInTelemetryHelper } from './library-write-preview.js';
import {
  createInitialWriteTelemetry,
  summarizeWriteIntents,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteIntentRecord,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export interface BackfillSimulatedProviders {
  readonly extractOcr?: (params: {
    readonly batchId: string;
    readonly target: BackfillTargetRecord;
    readonly provider: BackfillOcrProvider;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly status: 'ok'; readonly text: string }
    | { readonly status: 'no_text'; readonly reason: string }
  >;
  readonly transcribeAudio: (params: {
    readonly batchId: string;
    readonly target: BackfillTargetRecord;
    readonly provider: BackfillAudioProvider;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly status: 'ok'; readonly text: string }
    | { readonly status: 'no_audio_track'; readonly reason: string }
  >;
  readonly translateText: (params: {
    readonly batchId: string;
    readonly kind: 'zh' | 'ocr_zh' | 'audio_zh';
    readonly target: BackfillTargetRecord;
    readonly sourceText: string;
    readonly provider: BackfillTranslationProvider;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly text: string }>;
}

export interface RuntimeBackfillControl {
  readonly ownerId: string;
  readonly controller: AbortController;
  pauseRequested: boolean;
  stopRequested: boolean;
}

export interface BackfillIntentCellPayload {
  readonly targetId: string;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly sheetRowNumber: number;
  readonly colIndex: number;
  readonly columnKey: BackfillTargetColumnKey;
  readonly columnHeader: string;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
  readonly nextValue: string;
}

export interface BackfillSubSheetIntentPayload extends SubSheetUpdateIntentPayload {
  readonly cells: readonly BackfillIntentCellPayload[];
}

export function defaultSimulatedBackfillProviders(): BackfillSimulatedProviders {
  return {
    extractOcr: async ({ target, provider, signal }) => {
      if (signal.aborted) throw signal.reason ?? Error('ABORTED');
      if (!target.sourceTextSnapshot.trim()) {
        return { status: 'no_text', reason: '无图片或图片无文字，跳过 OCR' };
      }
      return {
        status: 'ok',
        text: `[模拟OCR:${provider}] ${target.postId} 图片文字`,
      };
    },
    transcribeAudio: async ({ target, provider, signal }) => {
      if (signal.aborted) throw signal.reason ?? Error('ABORTED');
      if (!isAudioApplicableForBackfill({ postType: target.postType, postUrl: target.postUrl })) {
        return { status: 'no_audio_track', reason: '无音轨 / 非视频贴文，跳过音频转写' };
      }
      return {
        status: 'ok',
        text: `[模拟转写:${provider}] ${target.postId} 音频原文`,
      };
    },
    translateText: async ({ kind, sourceText, provider, signal }) => {
      if (signal.aborted) throw signal.reason ?? Error('ABORTED');
      const tag =
        kind === 'audio_zh' ? '模拟音频译文' : kind === 'ocr_zh' ? '模拟OCR译文' : '模拟中文文案';
      return {
        text: `[${tag}:${provider}] ${sourceText.trim()}`,
      };
    },
  };
}

export function parseStagedBackfillPlan(raw: string | null): StagedBackfillPlanPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StagedBackfillPlanPayload>;
    if (
      parsed.kind !== 'targeted_backfill_plan' ||
      parsed.planVersion !== 1 ||
      !Array.isArray(parsed.targets)
    ) {
      return null;
    }
    return parsed as StagedBackfillPlanPayload;
  } catch {
    return null;
  }
}

export function parseBackfillIntentPayload(raw: string): BackfillSubSheetIntentPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<BackfillSubSheetIntentPayload>;
    if (parsed.kind !== 'subsheet_update' || !Array.isArray(parsed.cells)) return null;
    return parsed as BackfillSubSheetIntentPayload;
  } catch {
    return null;
  }
}

export function createInitialBackfillTelemetry(nowMs: number): WriteBatchTelemetry {
  const base = createInitialWriteTelemetry(true, nowMs);
  return {
    ...base,
    stages: [
      {
        stage: 'check_sheet',
        label: '核对目标行与表头',
        status: 'pending',
        detail: '等待校验目标子表与列映射',
        updatedAtMs: nowMs,
      },
      {
        stage: 'read_posts',
        label: '锁定回填计划',
        status: 'pending',
        detail: '等待锁定目标行与空白格基线',
        updatedAtMs: nowMs,
      },
      {
        stage: 'enrich',
        label: '补齐音频与文案',
        status: 'pending',
        detail: '等待调用本地模拟转写与翻译服务',
        updatedAtMs: nowMs,
      },
      {
        stage: 'write_subsheet',
        label: '安全补空写回',
        status: 'pending',
        detail: '等待逐片重验后写入空白格',
        updatedAtMs: nowMs,
      },
      {
        stage: 'verify',
        label: '逐格回读结算',
        status: 'pending',
        detail: '等待回读目标单元格并更新本地索引',
        updatedAtMs: nowMs,
      },
    ],
  };
}

function readbackFieldRank(fieldKey: BackfillFieldKey | undefined): number {
  if (fieldKey === 'zh') return 0;
  if (fieldKey === 'ocr' || fieldKey === 'audio_transcript') return 1;
  return 2;
}

export function settleBackfillIntentsFromLiveSnapshot(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly stagedPlan: StagedBackfillPlanPayload;
  readonly directory?: LibraryDirectoryRecord | null;
  readonly page?: LibraryPageRecord | null;
  readonly bindingGuard?: LibrarySyncBindingGuard | null;
  readonly intents: readonly WriteIntentRecord[];
  readonly liveSnapshot: SparseBackfillSheetSnapshot | null;
  readonly revertBlankToPlanned: boolean;
  readonly isStopped?: boolean;
  readonly now: () => number;
}): { readonly settledIntentCount: number; readonly confirmedCellCount: number } {
  const {
    writeStore,
    backfillStore,
    accountScope,
    batch,
    stagedPlan,
    directory,
    page,
    bindingGuard,
    intents,
    liveSnapshot,
    revertBlankToPlanned,
    isStopped = false,
    now,
  } = params;
  let settledIntentCount = 0;
  const confirmedMirrorCells: Array<{
    readonly sourceRecordId: string;
    readonly postId: string;
    readonly sheetRowNumber: number;
    readonly columnKey: BackfillTargetColumnKey;
    readonly value: string;
  }> = [];

  const targetsById = new Map(
    backfillStore.listTargets(accountScope, batch.id).map((t) => [t.id, t]),
  );
  const resultsByTargetId = new Map(
    backfillStore.listResults(accountScope, batch.id).map((r) => [r.targetId, r]),
  );

  // Batch-level binding / spreadsheet / gid / header checks shared across first-run, lost-ACK, manual reconcile, and resume!
  let globalBlockKind: 'SUBSHEET_BINDING_CHANGED' | 'HEADER_CHANGED' | null = null;
  let globalBlockMsg: string | null = null;

  const directoryDrifted = Boolean(
    bindingGuard &&
    directory !== undefined &&
    (!directory ||
      directory.accountScope !== bindingGuard.accountScope ||
      directory.id !== bindingGuard.directoryId ||
      directory.spreadsheetId !== batch.target.masterSpreadsheetId ||
      directory.sheetGid !== batch.target.masterSheetGid),
  );
  const pageDrifted = Boolean(
    bindingGuard &&
    (!page ||
      page.accountScope !== bindingGuard.accountScope ||
      page.directoryId !== bindingGuard.directoryId ||
      page.id !== bindingGuard.pageId ||
      page.bindingGeneration !== bindingGuard.bindingGeneration ||
      page.subBindingSignature !== bindingGuard.subBindingSignature ||
      page.subSheetSpreadsheetId !== bindingGuard.subSheetSpreadsheetId ||
      page.subSheetGid !== bindingGuard.subSheetGid ||
      page.subSheetSpreadsheetId !== batch.target.subSpreadsheetId ||
      page.subSheetGid !== batch.target.subSheetGid),
  );

  if (directoryDrifted || pageDrifted) {
    globalBlockKind = 'SUBSHEET_BINDING_CHANGED';
    globalBlockMsg =
      '专页子表或所属目录已改绑/代次变化，拒绝将旧未决意图确认到当前镜像（已保留远端现况，不自动重发）';
  } else if (
    !liveSnapshot ||
    liveSnapshot.spreadsheetId !== batch.target.subSpreadsheetId ||
    liveSnapshot.sheetGid !== batch.target.subSheetGid
  ) {
    globalBlockKind = 'SUBSHEET_BINDING_CHANGED';
    globalBlockMsg = '写后回读目标文件或页签 gid 与原计划不一致，拒绝确认并保留远端现况';
  } else if (liveSnapshot.headerSignature !== stagedPlan.headerSignature) {
    globalBlockKind = 'HEADER_CHANGED';
    globalBlockMsg =
      '写后回读检测到子表表头或列结构已变化，拒绝按旧坐标确认或投影本地镜像（已保留远端现况）';
  }

  if (globalBlockKind && globalBlockMsg) {
    for (const intent of intents) {
      const payload = parseBackfillIntentPayload(intent.payloadJson);
      if (payload) {
        for (const c of payload.cells) {
          backfillStore.updateResult(accountScope, c.targetId, {
            status: 'conflict',
            conflictKind: globalBlockKind,
            conflictMessage: globalBlockMsg,
            nowMs: now(),
          });
        }
      }
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'conflict',
        lastError: globalBlockMsg,
        nowMs: now(),
      });
      settledIntentCount += 1;
    }
    return { settledIntentCount, confirmedCellCount: 0 };
  }

  if (!liveSnapshot) {
    return { settledIntentCount: 0, confirmedCellCount: 0 };
  }

  for (const intent of intents) {
    const payload = parseBackfillIntentPayload(intent.payloadJson);
    if (!payload || payload.cells.length === 0) continue;

    const orderedCells = [...payload.cells].sort((a, b) => {
      if (a.sheetRowNumber !== b.sheetRowNumber) return a.sheetRowNumber - b.sheetRowNumber;
      return (
        readbackFieldRank(targetsById.get(a.targetId)?.fieldKey) -
        readbackFieldRank(targetsById.get(b.targetId)?.fieldKey)
      );
    });

    let allConfirmed = true;
    let allBlank = true;
    let anyConflict = false;
    let mismatchNote: string | null = null;
    const hardConflictTargetIdsInIntent = new Set<string>();
    const blankUnconfirmedTargetIdsInIntent = new Set<string>();
    const intentTargetIds = new Set(orderedCells.map((c) => c.targetId));

    for (const c of orderedCells) {
      const target = targetsById.get(c.targetId);
      const curResult = resultsByTargetId.get(c.targetId) ?? null;

      if (!target) {
        allConfirmed = false;
        allBlank = false;
        anyConflict = true;
        hardConflictTargetIdsInIntent.add(c.targetId);
        mismatchNote = `缺少目标计划元数据 (${c.targetId})，拒绝确认`;
        backfillStore.updateResult(accountScope, c.targetId, {
          status: 'conflict',
          conflictKind: 'READBACK_FIELD_MISMATCH',
          conflictMessage: mismatchNote,
          nowMs: now(),
        });
        continue;
      }

      if (target.dependsOnTargetId && hardConflictTargetIdsInIntent.has(target.dependsOnTargetId)) {
        allConfirmed = false;
        allBlank = false;
        anyConflict = true;
        hardConflictTargetIdsInIntent.add(c.targetId);
        mismatchNote = `第 ${c.sheetRowNumber} 行关联音频转写回读冲突，拒绝孤立确认音频译文`;
        backfillStore.updateResult(accountScope, c.targetId, {
          status: 'conflict',
          conflictKind: 'READBACK_FIELD_MISMATCH',
          conflictMessage: mismatchNote,
          nowMs: now(),
        });
        continue;
      }

      let depCtx: BackfillTargetDependencyCheckContext | null = null;
      if (
        (target.fieldKey === 'audio_zh' || target.fieldKey === 'ocr_zh') &&
        target.dependsOnTargetId
      ) {
        const depTarget = targetsById.get(target.dependsOnTargetId);
        const depResult = resultsByTargetId.get(target.dependsOnTargetId) ?? null;
        if (depTarget) {
          depCtx = {
            target: depTarget,
            result: depResult,
            inSameChunk: intentTargetIds.has(depTarget.id),
            depUnlandedBlankInSameChunk: blankUnconfirmedTargetIdsInIntent.has(depTarget.id),
          };
        }
      }

      const fullCheck = verifyBackfillTargetAgainstLiveRow({
        target,
        liveSnapshot,
        platform: batch.platform,
        mode: 'readback',
        sourceValueFingerprint: curResult?.sourceValueFingerprint ?? null,
        dependency: depCtx,
      });
      if (!fullCheck.ok) {
        allConfirmed = false;
        allBlank = false;
        anyConflict = true;
        hardConflictTargetIdsInIntent.add(c.targetId);
        mismatchNote = fullCheck.conflict.message;
        backfillStore.updateResult(accountScope, c.targetId, {
          status: 'conflict',
          conflictKind: fullCheck.conflict.kind,
          conflictMessage: fullCheck.conflict.message,
          nowMs: now(),
        });
        continue;
      }

      const liveRow = liveSnapshot.rowsByNumber.get(c.sheetRowNumber);
      const liveCell = liveRow?.cellsByCol.get(c.colIndex) ?? { formatted: '', formula: '' };
      if (liveCell.formatted === c.nextValue && !isCellFormulaProtected(liveCell)) {
        allBlank = false;
        backfillStore.updateResult(accountScope, c.targetId, {
          status: 'confirmed',
          confirmedAtMs: now(),
          conflictKind: null,
          conflictMessage: null,
          nowMs: now(),
        });
        confirmedMirrorCells.push({
          sourceRecordId: c.sourceRecordId,
          postId: c.postId,
          sheetRowNumber: c.sheetRowNumber,
          columnKey: c.columnKey,
          value: c.nextValue,
        });
      } else if (isCellStrictlyBlank(liveCell)) {
        allConfirmed = false;
        blankUnconfirmedTargetIdsInIntent.add(c.targetId);
        if (isStopped) {
          backfillStore.updateResult(accountScope, c.targetId, {
            status: curResult?.generatedValue !== null ? 'generated' : 'planned',
            writeIntentId: null,
            conflictMessage: '批次已手动停止；只读核对确认上次在途写入未落表，不会重发',
            nowMs: now(),
          });
          mismatchNote = `批次已停止：第 ${c.sheetRowNumber} 行「${c.columnHeader}」回读仍为空白（未落表，不会重发）`;
        } else {
          backfillStore.updateResult(accountScope, c.targetId, {
            status: revertBlankToPlanned ? 'generated' : 'submitted_unknown',
            ...(revertBlankToPlanned ? { writeIntentId: null } : {}),
            nowMs: now(),
          });
          mismatchNote = `第 ${c.sheetRowNumber} 行「${c.columnHeader}」回读仍为空白（未落表）`;
        }
      } else {
        allConfirmed = false;
        allBlank = false;
        anyConflict = true;
        hardConflictTargetIdsInIntent.add(c.targetId);
        mismatchNote = isCellFormulaProtected(liveCell)
          ? `第 ${c.sheetRowNumber} 行「${c.columnHeader}」含公式，保留原公式`
          : `第 ${c.sheetRowNumber} 行「${c.columnHeader}」回读值与预期不符，已保留当前表格值`;
        backfillStore.updateResult(accountScope, c.targetId, {
          status: 'conflict',
          conflictKind: isCellFormulaProtected(liveCell)
            ? 'FORMULA_CELL_PROTECTED'
            : 'READBACK_FIELD_MISMATCH',
          conflictMessage: mismatchNote,
          nowMs: now(),
        });
      }
    }

    if (allConfirmed) {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'confirmed',
        lastError: null,
        confirmedAtMs: now(),
        nowMs: now(),
      });
      settledIntentCount += 1;
    } else if (allBlank && isStopped) {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'aborted',
        lastError: '已手动停止：只读核对确认上次在途分片未落表，已永久放弃重发',
        nowMs: now(),
      });
      settledIntentCount += 1;
    } else if (allBlank && revertBlankToPlanned) {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'planned',
        lastError: '只读核对确认上次未落表，已恢复为待续跑分片（0 次远端写入）',
        nowMs: now(),
      });
      settledIntentCount += 1;
    } else if (anyConflict) {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'conflict',
        lastError: mismatchNote ?? '回读检测到冲突或人工改动，已保留原值',
        nowMs: now(),
      });
      settledIntentCount += 1;
    } else {
      writeStore.updateIntent(accountScope, intent.id, {
        status: 'pending_review',
        lastError: mismatchNote ?? '回读未完全确认，请人工复核后核对',
        nowMs: now(),
      });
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

  return { settledIntentCount, confirmedCellCount: confirmedMirrorCells.length };
}

export function recomputeAndPersistBackfillBatchState(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly stagedPlan: StagedBackfillPlanPayload;
  readonly collector: BatchSheetsMetricsCollector;
  readonly baseReadCount?: number;
  readonly baseWriteCount?: number;
  readonly serviceCalls: BackfillServiceCallCounts;
  readonly ctrl: RuntimeBackfillControl | null;
  readonly lastErrorOverride: string | null | undefined;
  readonly now: () => number;
}): WriteBatchRecord {
  const {
    writeStore,
    backfillStore,
    accountScope,
    batchId,
    stagedPlan,
    collector,
    baseReadCount = 0,
    baseWriteCount = 0,
    serviceCalls,
    ctrl,
    lastErrorOverride,
    now,
  } = params;
  const cur = writeStore.getBatch(accountScope, batchId);
  if (!cur) throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
  if (cur.status === 'previewed') {
    return cur;
  }

  const isStopped = Boolean(
    cur.stopRequestedAtMs !== null && cur.stopRequestedAtMs !== undefined
      ? true
      : cur.status === 'stopped' || ctrl?.stopRequested,
  );
  const stopRequestedAtMs = isStopped ? (cur.stopRequestedAtMs ?? now()) : null;

  const summary = backfillStore.computeBatchBackfillSummary({
    accountScope,
    batchId,
    mode: stagedPlan.mode,
    fieldGroup: stagedPlan.fieldGroup,
    serviceOptions: stagedPlan.serviceOptions,
    selectedCount: stagedPlan.selectedCount,
    matchedCount: stagedPlan.matchedCount,
    actionablePostCount: stagedPlan.actionablePostCount,
    audioProcessCount: stagedPlan.audioProcessCount,
    audioTranscribeCount: stagedPlan.audioTranscribeCount,
    audioTranslateCount: stagedPlan.audioTranslateCount,
    zhTranslateCount: stagedPlan.zhTranslateCount,
    ...(stagedPlan.ocrProcessCount !== undefined
      ? { ocrProcessCount: stagedPlan.ocrProcessCount }
      : {}),
    ...(stagedPlan.ocrExtractCount !== undefined
      ? { ocrExtractCount: stagedPlan.ocrExtractCount }
      : {}),
    ...(stagedPlan.ocrTranslateCount !== undefined
      ? { ocrTranslateCount: stagedPlan.ocrTranslateCount }
      : {}),
    ...(stagedPlan.skippedBelowMinLikesCount !== undefined
      ? { skippedBelowMinLikesCount: stagedPlan.skippedBelowMinLikesCount }
      : {}),
    plannedCellCount: stagedPlan.plannedCellCount,
    confirmationSummaryText: stagedPlan.confirmationSummaryText,
    serviceCalls,
  });

  const intents = writeStore.listBatchIntents(accountScope, batchId);
  const ledger = summarizeWriteIntents(intents);
  const openQuarantine = writeStore
    .listQuarantine(accountScope, { batchId })
    .filter(
      (q) =>
        q.status === 'quarantined' || q.status === 'submitting' || q.status === 'pending_review',
    ).length;

  const retryableFieldCount = isStopped ? 0 : summary.pendingFieldCount + summary.failedFieldCount;
  const unsubmittedChunks = isStopped
    ? 0
    : Math.max(ledger.subPlanned, retryableFieldCount > 0 ? 1 : 0);
  const unsubmittedRows = isStopped ? 0 : Math.max(ledger.subPlannedRows, retryableFieldCount);

  let nextStatus: WriteBatchRecord['status'];
  let nextSubStatus: WriteBatchRecord['subsheetStatus'];
  if (ledger.subUnconfirmed > 0 || summary.unconfirmedFieldCount > 0) {
    nextStatus = 'pending_review';
    nextSubStatus = 'pending_review';
  } else if (isStopped) {
    nextStatus = 'stopped';
    nextSubStatus = summary.confirmedCellCount > 0 ? 'confirmed' : 'skipped';
  } else if (ctrl?.pauseRequested) {
    nextStatus = 'paused';
    nextSubStatus = summary.confirmedCellCount > 0 ? 'confirmed' : 'pending';
  } else if (
    lastErrorOverride &&
    summary.confirmedCellCount === 0 &&
    summary.quarantinedFieldCount === 0 &&
    summary.conflictFieldCount === 0
  ) {
    nextStatus = 'failed';
    nextSubStatus = 'failed';
  } else if (
    summary.failedFieldCount > 0 ||
    summary.conflictFieldCount > 0 ||
    openQuarantine > 0 ||
    summary.pendingFieldCount > 0 ||
    Boolean(lastErrorOverride)
  ) {
    nextStatus = 'partial';
    nextSubStatus =
      summary.confirmedCellCount > 0 ||
      ledger.subConfirmed > 0 ||
      (openQuarantine > 0 &&
        summary.failedFieldCount === 0 &&
        summary.conflictFieldCount === 0 &&
        summary.pendingFieldCount === 0)
        ? 'confirmed'
        : ledger.subConflict > 0 || summary.conflictFieldCount > 0
          ? 'failed'
          : 'pending';
  } else {
    nextStatus = 'completed';
    nextSubStatus = 'confirmed';
  }

  const metricsPatch = collector.applyToTelemetry(cur.telemetry, {
    baseReadCount,
    baseWriteCount,
    previewReadCount: cur.telemetry.previewSheetsReadCount ?? stagedPlan.previewSheetsReadCount,
    previewWriteCount: cur.telemetry.previewSheetsWriteCount ?? 0,
  });
  let tel: WriteBatchTelemetry = {
    ...cur.telemetry,
    ...metricsPatch,
    submittedChunks: ledger.subEverSubmitted,
    confirmedChunks: ledger.subConfirmed,
    totalChunks: Math.max(ledger.subTotal, unsubmittedChunks + ledger.subConfirmed),
    submittedRows: summary.confirmedPostCount,
    confirmedRows: summary.confirmedPostCount,
    unsubmittedChunks,
    unsubmittedRows,
    unconfirmedChunks: ledger.subUnconfirmed,
    conflictChunks:
      ledger.subConflict + (summary.conflictFieldCount > 0 && ledger.subConflict === 0 ? 1 : 0),
    failedChunks: ledger.subFailed,
    conflictCount: summary.conflictFieldCount,
    quarantineCount: openQuarantine,
    waitingReason: null,
    waitingSinceMs: null,
    nextRetryAtMs: null,
    pauseRequested: nextStatus === 'paused',
  };

  const updStage = (
    t: WriteBatchTelemetry,
    st: WriteStageId,
    status: WriteStageStatus,
    detail: string,
  ) => updateStageInTelemetryHelper(t, st, status, detail, now());

  const writeDetail =
    nextStatus === 'paused'
      ? `已暂停：已确认 ${summary.confirmedCellCount} 格，剩余 ${retryableFieldCount} 格待续跑`
      : nextStatus === 'stopped'
        ? `已停止：已确认 ${summary.confirmedCellCount} 格，未继续派发`
        : `已确认写入 ${summary.confirmedCellCount} 格（冲突 ${summary.conflictFieldCount} · 隔离 ${summary.quarantinedFieldCount} · 失败 ${summary.failedFieldCount}）`;

  tel = updStage(
    tel,
    'write_subsheet',
    ledger.subUnconfirmed > 0 || summary.conflictFieldCount > 0 || summary.failedFieldCount > 0
      ? 'warn'
      : nextStatus === 'failed'
        ? 'error'
        : 'done',
    writeDetail,
  );
  tel = updStage(
    tel,
    'verify',
    nextStatus === 'completed'
      ? 'done'
      : nextStatus === 'pending_review' || nextStatus === 'partial' || nextStatus === 'paused'
        ? 'warn'
        : nextStatus === 'failed'
          ? 'error'
          : 'done',
    nextStatus === 'completed'
      ? `回读核对完成：已补齐 ${summary.confirmedPostCount} 条贴文 / ${summary.confirmedCellCount} 格（母表未动，本次新增集合未动）`
      : nextStatus === 'pending_review'
        ? `存在 ${ledger.subUnconfirmed} 个待核对分片，请先只读核对`
        : `已结算：确认 ${summary.confirmedCellCount} 格 · 跳过 ${summary.skippedFieldCount} · 冲突 ${summary.conflictFieldCount} · 失败 ${summary.failedFieldCount} · 隔离 ${summary.quarantinedFieldCount}`,
  );

  const terminal = nextStatus === 'completed' || nextStatus === 'stopped';
  return (
    writeStore.updateBatch(accountScope, batchId, {
      status: nextStatus,
      currentStage: 'verify',
      subsheetStatus: nextSubStatus,
      masterStatus: 'skipped',
      telemetry: tel,
      backfillSummary: summary,
      newlyAddedPostIds: [],
      stopRequestedAtMs,
      lastError:
        lastErrorOverride !== undefined
          ? lastErrorOverride
          : nextStatus === 'completed'
            ? null
            : cur.lastError,
      finishedAtMs: terminal ? now() : cur.finishedAtMs,
      nowMs: now(),
    }) ?? cur
  );
}

export async function loadAndVerifyBackfillQuarantineTarget(params: {
  readonly readHost: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly platform: PostPlatform;
  readonly expectedHeaderSignature: string;
  readonly guardInfo: BackfillQuarantineGuardInput;
}): Promise<{
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly sheetTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly rowNumber: number;
  readonly colIndex: number;
}> {
  const snap = await loadSparseBackfillSnapshot({
    host: params.readHost,
    spreadsheetId: params.spreadsheetId,
    sheetGid: params.sheetGid,
    platform: params.platform,
    candidateRowNumbers: [params.guardInfo.sheetRowNumber],
  });
  const verified = verifyBackfillQuarantineCellSnapshot({
    mode: 'pre_commit',
    expectedHeaderSignature: params.expectedHeaderSignature,
    liveSnapshot: snap,
    platform: params.platform,
    guardInfo: params.guardInfo,
  });
  return {
    spreadsheetId: snap.spreadsheetId,
    sheetGid: snap.sheetGid,
    sheetTitle: snap.sheetTitle,
    rowCount: snap.rowCount,
    columnCount: snap.columnCount,
    rowNumber: verified.rowNumber,
    colIndex: verified.colIndex,
  };
}
