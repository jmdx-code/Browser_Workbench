import { PLUGIN_ID, getClient, type PlatformId } from './types.js';
import type { BackfillBatchSummary } from './library-backfill-api.js';

export type WriteStageId = 'check_sheet' | 'read_posts' | 'enrich' | 'write_subsheet' | 'verify';
export type WriteStageStatus = 'pending' | 'running' | 'done' | 'warn' | 'error';
export type WriteBatchStatus =
  | 'previewed'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'partial'
  | 'pending_review'
  | 'failed';
export type WriteTargetSettleStatus =
  'pending' | 'submitting' | 'confirmed' | 'pending_review' | 'failed' | 'skipped';

export interface Stage2ASandboxStatus {
  readonly enabled: boolean;
  readonly activeDirectoryWritable: boolean;
  readonly badgeLabel: string;
  readonly reason: string | null;
  readonly allowedSubSheetsCount: number;
  readonly masterSpreadsheetIdMasked: string | null;
  readonly masterSheetGid: number | null;
}

export interface WriteStageStepTelemetry {
  readonly stage: WriteStageId;
  readonly label: string;
  readonly status: WriteStageStatus;
  readonly detail: string;
  readonly updatedAtMs: number;
}

export interface WriteEnrichCounters {
  readonly translateDone: number;
  readonly translateTotal: number;
  readonly ocrDone: number;
  readonly ocrTotal: number;
  readonly audioDone: number;
  readonly audioTotal: number;
  readonly waitingService: string | null;
  readonly waitingSinceMs: number | null;
}

export interface WriteBatchTelemetry {
  readonly stages: readonly WriteStageStepTelemetry[];
  readonly totalSteps: 5;
  readonly currentStepNumber: number;
  readonly foundPostsCount: number | null;
  readonly newestFoundPublishedAtIso: string | null;
  readonly skippedDuplicateCount: number;
  readonly enrich: WriteEnrichCounters;
  readonly plannedUpdateCells: number;
  readonly plannedAppendRows: number;
  readonly submittedChunks: number;
  readonly confirmedChunks: number;
  readonly totalChunks: number;
  readonly submittedRows: number;
  readonly confirmedRows: number;
  readonly unsubmittedChunks?: number;
  readonly unsubmittedRows?: number;
  readonly unconfirmedChunks?: number;
  readonly conflictChunks?: number;
  readonly failedChunks?: number;
  readonly crawlCompleted?: boolean;
  readonly conflictCount: number;
  readonly quarantineCount: number;
  readonly sheetsReadCount: number;
  readonly sheetsWriteCount: number;
  readonly metricsSource?: 'http_actual' | 'estimated' | 'unavailable';
  readonly previewSheetsReadCount?: number;
  readonly previewSheetsWriteCount?: number;
  readonly totalOperationReadCount?: number;
  readonly totalOperationWriteCount?: number;
  readonly httpRetryCount?: number;
  readonly quotaWaitCount?: number;
  readonly quotaWaitMs?: number;
  readonly nextRetryAtMs?: number | null;
  readonly cacheHitCount?: number;
  readonly exportReadCount?: number;
  readonly externalVerifyReadCount?: number;
  readonly stageReadCounts?: Readonly<Partial<Record<WriteStageId, number>>>;
  readonly stageWriteCounts?: Readonly<Partial<Record<WriteStageId, number>>>;
  readonly backoffRetryCount: number;
  readonly waitingReason: string | null;
  readonly waitingSinceMs: number | null;
  readonly pauseRequested: boolean;
  readonly isPartialFilterScope: boolean;
}

export interface WriteConflictItem {
  readonly kind: string;
  readonly postId: string;
  readonly postUrl: string;
  readonly sheetRowNumber: number | null;
  readonly columnKey?: string;
  readonly columnHeader?: string;
  readonly message: string;
}

export interface WriteTargetDescriptor {
  readonly directoryId: string;
  readonly directoryName: string;
  readonly masterSpreadsheetId: string;
  readonly masterSheetGid: number;
  readonly masterSheetName: string;
  readonly masterRowNumber: number;
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PlatformId;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number;
  readonly subSheetTitle: string;
  readonly headerSignature: string;
  readonly matchedColumns: readonly string[];
}

export interface WriteFilterScope {
  readonly recentDays: number | null;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly duplicatePolicy: 'update_metrics' | 'skip' | 'overwrite_all';
  readonly isPartialScope: boolean;
}

export interface SinglePageWritePreviewSummary {
  readonly target: WriteTargetDescriptor;
  readonly filterScope: WriteFilterScope;
  readonly incomingCount: number;
  readonly newAppendCount: number;
  readonly updateRowCount: number;
  readonly updateCellCount: number;
  readonly skippedUnchangedCount: number;
  readonly conflictCount: number;
  readonly oversizeCount: number;
  readonly conflicts: readonly WriteConflictItem[];
  readonly oversizePreview: ReadonlyArray<{
    readonly postId: string;
    readonly sheetRowNumber: number | null;
    readonly columnHeader: string;
    readonly charLength: number;
    readonly operationKind: 'update' | 'append';
  }>;
  readonly hasCandidatePayload: boolean;
  readonly previewedAtMs: number;
}

export interface WriteBatchRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PlatformId;
  readonly mode: 'single_page_update' | 'targeted_cell_test' | 'targeted_backfill';
  readonly status: WriteBatchStatus;
  readonly currentStage: WriteStageId;
  readonly subsheetStatus: WriteTargetSettleStatus;
  readonly masterStatus: WriteTargetSettleStatus;
  readonly target: WriteTargetDescriptor;
  readonly filterScope: WriteFilterScope;
  readonly preview: SinglePageWritePreviewSummary | null;
  readonly telemetry: WriteBatchTelemetry;
  readonly backfillSummary?: BackfillBatchSummary | null;
  readonly newlyAddedPostIds: readonly string[];
  readonly lastError: string | null;
  readonly summaryDismissed: boolean;
  readonly stopRequestedAtMs?: number | null;
  readonly parentGroupJobId?: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface OversizeQuarantineRecord {
  readonly id: string;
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
  readonly charLength: number;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
  readonly status:
    'quarantined' | 'submitting' | 'pending_review' | 'written_truncated' | 'resolved_local_only';
  readonly truncatedPreview: string;
  readonly writeIntentId?: string | null;
  readonly truncatedValueFingerprint?: string | null;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly resolvedAtMs: number | null;
}

export interface SinglePageUpdateEnrichInput {
  readonly translateText: boolean;
  readonly ocrImages: boolean;
  readonly translateOcr: boolean;
  readonly transcribeAudio: boolean;
  readonly textTranslationEngine?: 'google' | 'ai-studio';
  readonly audioTranslationEngine?: 'google' | 'ai-studio' | 'notebooklm';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly disallowGoogleFallbackForAudio?: boolean;
}

export interface SinglePageUpdateOptionsInput {
  readonly recentDays: number | null;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly duplicatePolicy: 'update_metrics' | 'skip' | 'overwrite_all';
  readonly enrich?: SinglePageUpdateEnrichInput;
}

export function formatWriteStageLabel(stage: WriteStageId): string {
  switch (stage) {
    case 'check_sheet':
      return '检查表格';
    case 'read_posts':
      return '读取贴文';
    case 'enrich':
      return '补齐内容';
    case 'write_subsheet':
      return '写回子表';
    case 'verify':
      return '核对结果';
  }
}

export function formatColLetter(colIndex: number): string {
  let col = '';
  let cur = Math.max(0, Math.floor(colIndex));
  while (true) {
    col = String.fromCharCode(65 + (cur % 26)) + col;
    cur = Math.floor(cur / 26) - 1;
    if (cur < 0) break;
  }
  return col;
}

export function formatBatchStatusLabel(status: WriteBatchStatus): string {
  switch (status) {
    case 'previewed':
      return '待确认';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'stopped':
      return '已停止';
    case 'completed':
      return '已完成';
    case 'partial':
      return '部分完成';
    case 'pending_review':
      return '待核对';
    case 'failed':
      return '异常';
  }
}

export function previewSinglePageUpdateApi(params: {
  readonly pageId: string;
  readonly options: SinglePageUpdateOptionsInput;
  readonly preparePlan?: boolean;
}): Promise<{
  readonly ok: boolean;
  readonly batch: WriteBatchRecord;
  readonly preview: SinglePageWritePreviewSummary;
}> {
  return getClient().post(PLUGIN_ID, '/library/write/preview', params);
}

export function startSinglePageUpdateApi(params: {
  readonly pageId: string;
  readonly previewBatchId: string;
  readonly confirmSandboxTarget: boolean;
  readonly options: SinglePageUpdateOptionsInput;
}): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/start', params);
}

export function resumeRemainingWriteBatchApi(
  batchId: string,
  confirmResume: boolean,
): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/resume', { batchId, confirmResume });
}

export function pauseWriteBatchApi(
  batchId: string,
): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/pause', { batchId });
}

export function stopWriteBatchApi(
  batchId: string,
): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/stop', { batchId });
}

export function reconcileWriteBatchApi(batchId: string): Promise<{
  readonly ok: boolean;
  readonly batch: WriteBatchRecord;
  readonly settledCount: number;
  readonly remainingPendingCount: number;
  readonly unsubmittedChunks?: number;
  readonly unsubmittedRows?: number;
  readonly conflictCount?: number;
}> {
  return getClient().post(PLUGIN_ID, '/library/write/reconcile', { batchId });
}

export function retryMasterWriteBatchApi(
  batchId: string,
): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/retry-master', { batchId });
}

export function canAcknowledgeFailedBatch(
  batch: WriteBatchRecord,
  quarantineRecords: readonly OversizeQuarantineRecord[],
): boolean {
  if (batch.status !== 'failed' || batch.summaryDismissed) return false;
  if (batch.telemetry.sheetsWriteCount > 0) return false;
  if (batch.subsheetStatus === 'pending_review' || batch.masterStatus === 'pending_review') {
    return false;
  }
  if (
    (batch.telemetry.unconfirmedChunks ?? 0) > 0 ||
    (batch.telemetry.conflictChunks ?? 0) > 0 ||
    (batch.telemetry.unsubmittedChunks ?? 0) > 0
  ) {
    return false;
  }
  const hasOpenQ = quarantineRecords.some(
    (q) => q.batchId === batch.id && q.status === 'quarantined',
  );
  return !hasOpenQ;
}

export interface ClassifiedWriteAttention {
  readonly activeBatch: WriteBatchRecord | null;
  readonly pendingBatches: readonly WriteBatchRecord[];
  readonly completedBatches: readonly WriteBatchRecord[];
  readonly groupChildBatches?: readonly WriteBatchRecord[];
  readonly openQuarantine: readonly OversizeQuarantineRecord[];
  readonly resolvedQuarantine: readonly OversizeQuarantineRecord[];
  readonly pendingAttentionCount: number;
}

/**
 * Single shared classification rule for topbar indicator, sidebar badge, bottom bar, and Task Center drawer.
 * Guarantees 100% consistent pending/attention counts and archived history separation across the entire UI.
 * Group-owned child batches (`parentGroupJobId`) are managed by their parent group job card and never
 * surfaced as standalone single-page retry/resume cards.
 */
export function classifyWriteBatchesAndAttention(
  writeBatches: readonly WriteBatchRecord[],
  quarantineRecords: readonly OversizeQuarantineRecord[],
): ClassifiedWriteAttention {
  const visibleBatches = writeBatches.filter((b) => !b.summaryDismissed);
  const standaloneBatches = visibleBatches.filter((b) => !b.parentGroupJobId);
  const groupChildBatches = visibleBatches.filter((b) => Boolean(b.parentGroupJobId));
  const activeBatch =
    standaloneBatches.find(
      (b) =>
        b.status === 'running' ||
        b.status === 'paused' ||
        (b.status === 'previewed' && b.telemetry.stages.some((s) => s.status === 'running')),
    ) ?? null;
  const openQuarantine = quarantineRecords.filter(
    (q) => q.status === 'quarantined' || q.status === 'submitting' || q.status === 'pending_review',
  );
  const resolvedQuarantine = quarantineRecords.filter(
    (q) => q.status === 'written_truncated' || q.status === 'resolved_local_only',
  );
  const pendingBatches = standaloneBatches.filter(
    (b) => b.status === 'pending_review' || b.status === 'partial' || b.status === 'failed',
  );
  const completedBatches = standaloneBatches.filter(
    (b) => b.status === 'completed' || b.status === 'stopped',
  );

  // Avoid double-counting a `partial` batch that is pending solely because of its open quarantine items,
  // while still counting any standalone failed/pending_review/conflict/master-issue batch!
  const openQBatchIds = new Set(openQuarantine.map((q) => q.batchId));
  const nonQuarantineOnlyPendingCount = pendingBatches.filter(
    (b) =>
      !(
        b.status === 'partial' &&
        openQBatchIds.has(b.id) &&
        b.subsheetStatus === 'confirmed' &&
        (b.masterStatus === 'confirmed' || b.masterStatus === 'skipped') &&
        (b.backfillSummary?.failedFieldCount ?? 0) === 0 &&
        (b.backfillSummary?.conflictFieldCount ?? 0) === 0 &&
        (b.backfillSummary?.pendingFieldCount ?? 0) === 0
      ),
  ).length;
  const pendingAttentionCount = nonQuarantineOnlyPendingCount + openQuarantine.length;

  return {
    activeBatch,
    pendingBatches,
    completedBatches,
    groupChildBatches,
    openQuarantine,
    resolvedQuarantine,
    pendingAttentionCount,
  };
}

export function acknowledgeFailedWriteBatchApi(
  batchId: string,
): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/acknowledge-failed', { batchId });
}

export function dismissCompletedWriteSummariesApi(
  directoryId: string,
): Promise<{ readonly ok: boolean; readonly dismissedCount: number }> {
  return getClient().post(PLUGIN_ID, '/library/write/dismiss-summaries', { directoryId });
}

export function truncateQuarantineCellApi(
  quarantineId: string,
  confirmed: boolean,
): Promise<{
  readonly ok: boolean;
  readonly record: OversizeQuarantineRecord;
  readonly resolvedRowNumber: number;
}> {
  return getClient().post(PLUGIN_ID, '/library/write/quarantine/truncate-write', {
    quarantineId,
    confirmed,
  });
}

export function keepQuarantineLocalOnlyApi(
  quarantineId: string,
): Promise<{ readonly ok: boolean; readonly record: OversizeQuarantineRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/quarantine/keep-local', {
    quarantineId,
  });
}
