import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PostPlatformSchema, type PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { DuplicateRowPolicySchema, ExportEnrichOptionsSchema } from './types.js';
import type { BackfillBatchSummary } from './library-backfill-schema.js';

export const MAX_SAFE_CELL_CHARS = 49_500;
export const DEFAULT_WRITE_CHUNK_MAX_CELLS = 100;
export const DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS = 50;
export const DEFAULT_WRITE_CHUNK_MAX_BYTES = 900_000;
export const PREVIEW_EXPIRY_MS = 30 * 60_000;

export const LIBRARY_WRITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_write_batches (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'facebook',
  mode TEXT NOT NULL DEFAULT 'single_page_update',
  status TEXT NOT NULL DEFAULT 'previewed',
  current_stage TEXT NOT NULL DEFAULT 'check_sheet',
  subsheet_status TEXT NOT NULL DEFAULT 'pending',
  master_status TEXT NOT NULL DEFAULT 'pending',
  target_json TEXT NOT NULL,
  binding_guard_json TEXT NOT NULL,
  filter_scope_json TEXT NOT NULL,
  preview_json TEXT,
  telemetry_json TEXT NOT NULL,
  newly_added_post_ids_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  summary_dismissed INTEGER NOT NULL DEFAULT 0,
  preview_options_fingerprint TEXT,
  preview_expires_at_ms INTEGER,
  preview_consumed_at_ms INTEGER,
  staged_plan_json TEXT,
  master_baseline_json TEXT,
  business_date_ymd TEXT,
  backfill_summary_json TEXT,
  stop_requested_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_library_write_batches_scope
  ON library_write_batches(account_scope, directory_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_write_intents (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  spreadsheet_id TEXT NOT NULL,
  sheet_gid INTEGER NOT NULL,
  sheet_title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expected_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  http_requests_used INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  confirmed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_library_write_intents_batch
  ON library_write_intents(batch_id, chunk_index ASC);
CREATE INDEX IF NOT EXISTS idx_library_write_intents_status
  ON library_write_intents(account_scope, status, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_oversize_quarantine (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  sub_spreadsheet_id TEXT NOT NULL,
  sub_sheet_gid INTEGER NOT NULL,
  sub_sheet_title TEXT NOT NULL DEFAULT '',
  sheet_row_number INTEGER,
  post_id TEXT NOT NULL DEFAULT '',
  source_record_id TEXT NOT NULL DEFAULT '',
  column_key TEXT NOT NULL,
  column_header TEXT NOT NULL,
  col_index INTEGER NOT NULL,
  operation_kind TEXT NOT NULL DEFAULT 'update',
  full_value TEXT NOT NULL,
  char_length INTEGER NOT NULL,
  baseline_formatted TEXT NOT NULL DEFAULT '',
  baseline_formula TEXT NOT NULL DEFAULT '',
  header_signature TEXT NOT NULL DEFAULT '',
  binding_generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'quarantined',
  truncated_preview TEXT NOT NULL DEFAULT '',
  write_intent_id TEXT,
  truncated_value_fingerprint TEXT,
  decision_claimed_at_ms INTEGER,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  resolved_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_library_oversize_scope
  ON library_oversize_quarantine(account_scope, directory_id, status, updated_at_ms DESC);
`;

export const WriteStageIdSchema = z.enum([
  'check_sheet',
  'read_posts',
  'enrich',
  'write_subsheet',
  'verify',
]);
export type WriteStageId = z.infer<typeof WriteStageIdSchema>;

export const WriteStageStatusSchema = z.enum(['pending', 'running', 'done', 'warn', 'error']);
export type WriteStageStatus = z.infer<typeof WriteStageStatusSchema>;

export const WriteBatchStatusSchema = z.enum([
  'previewed',
  'running',
  'paused',
  'stopped',
  'completed',
  'partial',
  'pending_review',
  'failed',
]);
export type WriteBatchStatus = z.infer<typeof WriteBatchStatusSchema>;

export const WriteTargetSettleStatusSchema = z.enum([
  'pending',
  'submitting',
  'confirmed',
  'pending_review',
  'failed',
  'skipped',
]);
export type WriteTargetSettleStatus = z.infer<typeof WriteTargetSettleStatusSchema>;

export const WriteIntentTargetKindSchema = z.enum([
  'subsheet_update',
  'subsheet_append',
  'master_update',
  'quarantine_truncate',
]);
export type WriteIntentTargetKind = z.infer<typeof WriteIntentTargetKindSchema>;

export const WriteIntentStatusSchema = z.enum([
  'planned',
  'submitting',
  'submitted_unknown',
  'confirmed',
  'conflict',
  'failed',
  'pending_review',
  'aborted',
]);
export type WriteIntentStatus = z.infer<typeof WriteIntentStatusSchema>;

export const QuarantineStatusSchema = z.enum([
  'quarantined',
  'submitting',
  'pending_review',
  'written_truncated',
  'resolved_local_only',
]);
export type QuarantineStatus = z.infer<typeof QuarantineStatusSchema>;

export const SandboxAllowedSubSheetSchema = z
  .object({
    spreadsheetId: z.string().trim().min(5).max(160),
    sheetGid: z.number().int().min(0),
    label: z.string().trim().max(120).optional(),
  })
  .strict();
export type SandboxAllowedSubSheet = z.infer<typeof SandboxAllowedSubSheetSchema>;

export const Stage2ASandboxConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    enabled: z.boolean().default(false),
    allowedAccountScope: z.string().trim().min(8).max(128),
    allowedAccountEmailMasked: z.string().trim().max(120).default(''),
    masterSpreadsheetId: z.string().trim().min(5).max(160),
    masterSheetGid: z.number().int().min(0),
    allowedSubSheets: z.array(SandboxAllowedSubSheetSchema).default([]),
    allowAutoCreateSubSheet: z.boolean().optional(),
    subSheetFolderId: z.string().trim().min(1).max(200).nullable().optional(),
    subSheetTemplateId: z.string().trim().min(1).max(200).nullable().optional(),
    label: z.string().trim().max(80).default('测试副本'),
    updatedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type Stage2ASandboxConfig = z.infer<typeof Stage2ASandboxConfigSchema>;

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
  readonly unsubmittedChunks: number;
  readonly unsubmittedRows: number;
  readonly unconfirmedChunks: number;
  readonly conflictChunks: number;
  readonly failedChunks: number;
  readonly crawlCompleted: boolean;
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
  readonly kind:
    | 'DUPLICATE_SHEET_ID'
    | 'URL_CANDIDATE_REVIEW'
    | 'UNRELIABLE_POST_IDENTITY'
    | 'PAGE_ATTRIBUTION_CONFLICT'
    | 'FORMULA_CELL_PROTECTED'
    | 'CELL_CHANGED_CONFLICT'
    | 'ROW_IDENTITY_CHANGED'
    | 'HEADER_CHANGED'
    | 'READBACK_FIELD_MISMATCH'
    | 'MASTER_ROW_CHANGED'
    | 'COLUMN_DRIFT_CONFLICT';
  readonly postId: string;
  readonly postUrl: string;
  readonly sheetRowNumber: number | null;
  readonly columnKey?: string;
  readonly columnHeader?: string;
  readonly message: string;
}

export interface ExpectedAppendCellCheck {
  readonly colIndex: number;
  readonly columnKey: string;
  readonly columnHeader: string;
  readonly expectedValue: string;
  readonly isFormula: boolean;
}

export interface MasterRowBaseline {
  readonly masterRowNumber: number;
  readonly pageUrl: string;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number;
  readonly headerSignature: string;
  readonly pageUrlCol: number;
  readonly subLinkCol: number;
  readonly lastExportDateCol: number;
  readonly lastExportDateHeader: string;
  readonly lastExportDateBaseline: string;
  readonly lastExportDateFormula: string;
  readonly postCountCol: number;
  readonly postCountHeader: string;
  readonly postCountBaseline: string;
  readonly postCountFormula: string;
}

export interface PlannedCellDiffItem {
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly sheetRowNumber: number;
  readonly columnKey: string;
  readonly columnHeader: string;
  readonly colIndex: number;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
  readonly nextValue: string;
  readonly valueInputOption: 'RAW' | 'USER_ENTERED';
}

export interface PlannedAppendRowItem {
  readonly postId: string;
  readonly postUrl: string;
  readonly authorId?: string;
  readonly attributionAuthorIds?: readonly string[];
  readonly attributionUrls?: readonly string[];
  readonly publishedAtIso: string | null;
  readonly values: readonly string[];
  readonly expectedCells: readonly ExpectedAppendCellCheck[];
  readonly formulaCells: ReadonlyArray<{ readonly colIndex: number; readonly value: string }>;
  readonly oversizeColumnKeys: readonly string[];
}

export interface PlannedOversizeCellItem {
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly sheetRowNumber: number | null;
  readonly columnKey: string;
  readonly columnHeader: string;
  readonly colIndex: number;
  readonly operationKind: 'update' | 'append';
  readonly fullValue: string;
  readonly charLength: number;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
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
  readonly platform: PostPlatform;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number;
  readonly subSheetTitle: string;
  readonly headerSignature: string;
  readonly matchedColumns: readonly string[];
}

export interface WriteFilterScope {
  readonly recentDays: number | null;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string | null;
  readonly historyBackfillMode?: boolean;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly duplicatePolicy: 'update_metrics' | 'skip' | 'overwrite_all';
  readonly isPartialScope: boolean;
}

export type PreviewPlanOperationKind = 'append' | 'update' | 'noop';

export interface PreviewPlanManifest {
  readonly version: 1;
  readonly operationKinds: readonly PreviewPlanOperationKind[];
  readonly appendPostIds: readonly string[];
  readonly updateKeys: readonly string[];
  readonly conflictKeys: readonly string[];
  readonly skippedUnchangedCount: number;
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
  readonly planManifest?: PreviewPlanManifest;
}

export interface WriteBatchRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PostPlatform;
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
  readonly businessDateYmd: string | null;
  readonly previewExpiresAtMs: number | null;
  readonly previewConsumedAtMs: number | null;
  readonly stopRequestedAtMs?: number | null;
  readonly parentGroupJobId?: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface WriteIntentRecord {
  readonly id: string;
  readonly batchId: string;
  readonly accountScope: string;
  readonly targetKind: WriteIntentTargetKind;
  readonly chunkIndex: number;
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly sheetTitle: string;
  readonly payloadJson: string;
  readonly expectedFingerprint: string;
  readonly status: WriteIntentStatus;
  readonly attemptCount: number;
  readonly httpRequestsUsed: number;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly confirmedAtMs: number | null;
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
  readonly headerSignature: string;
  readonly bindingGeneration: number;
  readonly status: QuarantineStatus;
  readonly truncatedPreview: string;
  readonly writeIntentId?: string | null;
  readonly truncatedValueFingerprint?: string | null;
  readonly decisionClaimedAtMs?: number | null;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly resolvedAtMs: number | null;
}

export const SinglePageUpdateOptionsSchema = z
  .object({
    recentDays: z.number().int().min(1).max(3650).nullable().default(7),
    dateFrom: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    dateTo: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    timeZone: z.string().trim().min(1).max(64).optional(),
    historyBackfillMode: z.boolean().optional(),
    maxCount: z.number().int().min(1).max(2000).default(50),
    minLikes: z.number().int().min(0).max(100_000_000).default(0),
    onlyReels: z.boolean().default(false),
    duplicatePolicy: DuplicateRowPolicySchema.default('update_metrics'),
    enrich: ExportEnrichOptionsSchema.optional(),
    profileIds: z.array(z.string().trim().min(1)).max(20).default([]),
    autoTriggerBackfill: z.boolean().optional(),
    backfillFieldGroup: z.enum(['audio', 'zh', 'both', 'ocr', 'all']).optional(),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).optional(),
  })
  .strict();
export type SinglePageUpdateOptions = z.infer<typeof SinglePageUpdateOptionsSchema>;

export const PreviewSinglePageUpdateRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    options: SinglePageUpdateOptionsSchema.optional(),
    preparePlan: z.boolean().optional(),
  })
  .strict();

export const StartSinglePageUpdateRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    previewBatchId: z.string().trim().min(1).max(160),
    confirmSandboxTarget: z.boolean().default(false),
    options: SinglePageUpdateOptionsSchema.optional(),
  })
  .strict();

export const ResumeBatchRequestSchema = z
  .object({
    batchId: z.string().trim().min(1).max(160),
    confirmResume: z.boolean().default(false),
  })
  .strict();

export const BatchControlRequestSchema = z
  .object({
    batchId: z.string().trim().min(1).max(160),
  })
  .strict();

export const DismissWriteSummariesRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
  })
  .strict();

export const QuarantineTruncateRequestSchema = z
  .object({
    quarantineId: z.string().trim().min(1).max(160),
    confirmed: z.boolean(),
  })
  .strict();

export const QuarantineKeepLocalRequestSchema = z
  .object({
    quarantineId: z.string().trim().min(1).max(160),
  })
  .strict();

export interface SafeTruncationResult {
  readonly truncatedValue: string;
  readonly wasTruncated: boolean;
  readonly originalLength: number;
  readonly finalLength: number;
  readonly notice: string;
}

/**
 * Exact platform + postId identity key. Strictly preserves case, leading zeros, and `#` prefix.
 * NEVER strips `#` or lowercases `postId`.
 */
export function exactPostIdentityKey(platform: PostPlatform, rawPostId: string): string {
  const trimmed = rawPostId.trim();
  if (!trimmed) return '';
  return `pid:${platform}:${trimmed}`;
}

/**
 * Deterministic header signature to detect column/header drift between Preview, Pre-Commit, and Readback.
 */
export function normalizeHeaderSignature(headers: readonly string[]): string {
  const normalized = headers.map((h, i) => `${i}:${h.trim()}`).join('\u0001');
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Truncates an oversize string cleanly to `<= maxChars` UTF-16 code units including the notice suffix,
 * without splitting a UTF-16 surrogate pair (e.g. emoji or supplementary CJK/Myanmar characters).
 */
export function truncateCellSafelyWithNotice(
  fullText: string,
  maxChars = MAX_SAFE_CELL_CHARS,
): SafeTruncationResult {
  const limit = Math.max(64, Math.floor(maxChars));
  if (fullText.length <= limit) {
    return {
      truncatedValue: fullText,
      wasTruncated: false,
      originalLength: fullText.length,
      finalLength: fullText.length,
      notice: '',
    };
  }
  const notice = `\n…[已截断：原文 ${fullText.length} 字完整保留于本地]`;
  let budget = Math.max(1, limit - notice.length);
  if (budget > 0 && budget < fullText.length) {
    const lastCode = fullText.charCodeAt(budget - 1);
    // Avoid splitting a UTF-16 high surrogate (0xD800..0xDBFF) from its low surrogate
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      budget -= 1;
    }
  }
  const prefix = fullText.slice(0, budget);
  const truncatedValue = `${prefix}${notice}`;
  return {
    truncatedValue,
    wasTruncated: true,
    originalLength: fullText.length,
    finalLength: truncatedValue.length,
    notice,
  };
}

export function createInitialWriteTelemetry(
  isPartialFilterScope: boolean,
  nowMs = Date.now(),
): WriteBatchTelemetry {
  return {
    stages: [
      {
        stage: 'check_sheet',
        label: '检查表格',
        status: 'pending',
        detail: '等待校验目标表与列',
        updatedAtMs: nowMs,
      },
      {
        stage: 'read_posts',
        label: '读取贴文',
        status: 'pending',
        detail: '尚未开始读取',
        updatedAtMs: nowMs,
      },
      {
        stage: 'enrich',
        label: '补齐内容',
        status: 'pending',
        detail: '待检查正文、OCR 与音频缺口',
        updatedAtMs: nowMs,
      },
      {
        stage: 'write_subsheet',
        label: '写回子表',
        status: 'pending',
        detail: '尚未写入',
        updatedAtMs: nowMs,
      },
      {
        stage: 'verify',
        label: '核对结果',
        status: 'pending',
        detail: '等待子表与母表分别结算',
        updatedAtMs: nowMs,
      },
    ],
    totalSteps: 5,
    currentStepNumber: 1,
    foundPostsCount: null,
    newestFoundPublishedAtIso: null,
    skippedDuplicateCount: 0,
    enrich: {
      translateDone: 0,
      translateTotal: 0,
      ocrDone: 0,
      ocrTotal: 0,
      audioDone: 0,
      audioTotal: 0,
      waitingService: null,
      waitingSinceMs: null,
    },
    plannedUpdateCells: 0,
    plannedAppendRows: 0,
    submittedChunks: 0,
    confirmedChunks: 0,
    totalChunks: 0,
    submittedRows: 0,
    confirmedRows: 0,
    unsubmittedChunks: 0,
    unsubmittedRows: 0,
    unconfirmedChunks: 0,
    conflictChunks: 0,
    failedChunks: 0,
    crawlCompleted: false,
    conflictCount: 0,
    quarantineCount: 0,
    sheetsReadCount: 0,
    sheetsWriteCount: 0,
    metricsSource: 'unavailable',
    previewSheetsReadCount: 0,
    previewSheetsWriteCount: 0,
    totalOperationReadCount: 0,
    totalOperationWriteCount: 0,
    httpRetryCount: 0,
    quotaWaitCount: 0,
    quotaWaitMs: 0,
    nextRetryAtMs: null,
    cacheHitCount: 0,
    exportReadCount: 0,
    externalVerifyReadCount: 0,
    stageReadCounts: {},
    stageWriteCounts: {},
    backoffRetryCount: 0,
    waitingReason: null,
    waitingSinceMs: null,
    pauseRequested: false,
    isPartialFilterScope,
  };
}

export function computeUpdateOptionsFingerprint(options: SinglePageUpdateOptions): string {
  const canonical = {
    recentDays: options.recentDays,
    ...(options.dateFrom !== undefined ? { dateFrom: options.dateFrom } : {}),
    ...(options.dateTo !== undefined ? { dateTo: options.dateTo } : {}),
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    ...(options.historyBackfillMode !== undefined
      ? { historyBackfillMode: options.historyBackfillMode }
      : {}),
    maxCount: options.maxCount,
    minLikes: options.minLikes,
    onlyReels: options.onlyReels,
    duplicatePolicy: options.duplicatePolicy,
    enrich: options.enrich ?? null,
    profileIds: [...options.profileIds].sort(),
    ...(options.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(options.backfillFieldGroup ? { backfillFieldGroup: options.backfillFieldGroup } : {}),
    ...(options.minLikesForAudio !== undefined && options.minLikesForAudio > 0
      ? { minLikesForAudio: Math.trunc(options.minLikesForAudio) }
      : {}),
  };
  return createHash('sha1').update(JSON.stringify(canonical)).digest('hex').slice(0, 20);
}

export interface IntentLedgerSummary {
  readonly subTotal: number;
  readonly subPlanned: number;
  readonly subPlannedRows: number;
  readonly subUnconfirmed: number;
  readonly subConfirmed: number;
  readonly subConflict: number;
  readonly subFailed: number;
  readonly subEverSubmitted: number;
  readonly masterTotal: number;
  readonly masterPlanned: number;
  readonly masterUnconfirmed: number;
  readonly masterConfirmed: number;
  readonly masterConflict: number;
  readonly masterFailed: number;
}

function estimateIntentRowCount(intent: WriteIntentRecord): number {
  try {
    const p = JSON.parse(intent.payloadJson) as {
      kind?: string;
      rows?: unknown[];
      cells?: Array<{ sheetRowNumber?: number }>;
    };
    if (p.kind === 'subsheet_append' && Array.isArray(p.rows)) return p.rows.length;
    if (p.kind === 'subsheet_update' && Array.isArray(p.cells)) {
      return new Set(p.cells.map((c) => c.sheetRowNumber)).size;
    }
  } catch {
    // ignore malformed json
  }
  return 0;
}

export function summarizeWriteIntents(intents: readonly WriteIntentRecord[]): IntentLedgerSummary {
  let subTotal = 0;
  let subPlanned = 0;
  let subPlannedRows = 0;
  let subUnconfirmed = 0;
  let subConfirmed = 0;
  let subConflict = 0;
  let subFailed = 0;
  let subEverSubmitted = 0;
  let masterTotal = 0;
  let masterPlanned = 0;
  let masterUnconfirmed = 0;
  let masterConfirmed = 0;
  let masterConflict = 0;
  let masterFailed = 0;

  for (const intent of intents) {
    if (intent.targetKind === 'subsheet_update' || intent.targetKind === 'subsheet_append') {
      subTotal += 1;
      if (intent.attemptCount > 0 || intent.status !== 'planned') {
        subEverSubmitted += 1;
      }
      if (intent.status === 'planned') {
        subPlanned += 1;
        subPlannedRows += estimateIntentRowCount(intent);
      } else if (
        intent.status === 'submitting' ||
        intent.status === 'submitted_unknown' ||
        intent.status === 'pending_review'
      ) {
        subUnconfirmed += 1;
      } else if (intent.status === 'confirmed') {
        subConfirmed += 1;
      } else if (intent.status === 'conflict') {
        subConflict += 1;
      } else if (intent.status === 'aborted') {
        // Explicitly stopped/aborted intents are neither resumable nor failed.
      } else {
        subFailed += 1;
      }
    } else if (intent.targetKind === 'quarantine_truncate') {
      // Truncated quarantine writes are NEVER treated as normal resumable `subPlanned` chunks,
      // so normal backfill resume never re-sends them as full-text writes.
      subTotal += 1;
      if (intent.attemptCount > 0 || intent.status !== 'planned') {
        subEverSubmitted += 1;
      }
      if (
        intent.status === 'submitting' ||
        intent.status === 'submitted_unknown' ||
        intent.status === 'pending_review'
      ) {
        subUnconfirmed += 1;
      } else if (intent.status === 'confirmed') {
        subConfirmed += 1;
      } else if (intent.status === 'conflict') {
        subConflict += 1;
      } else if (intent.status === 'aborted' || intent.status === 'planned') {
        // Aborted or un-sent quarantine intents are not resumable by normal chunk resume.
      } else {
        subFailed += 1;
      }
    } else if (intent.targetKind === 'master_update') {
      masterTotal += 1;
      if (intent.status === 'planned') {
        masterPlanned += 1;
      } else if (
        intent.status === 'submitting' ||
        intent.status === 'submitted_unknown' ||
        intent.status === 'pending_review'
      ) {
        masterUnconfirmed += 1;
      } else if (intent.status === 'confirmed') {
        masterConfirmed += 1;
      } else if (intent.status === 'conflict') {
        masterConflict += 1;
      } else {
        masterFailed += 1;
      }
    }
  }

  return {
    subTotal,
    subPlanned,
    subPlannedRows,
    subUnconfirmed,
    subConfirmed,
    subConflict,
    subFailed,
    subEverSubmitted,
    masterTotal,
    masterPlanned,
    masterUnconfirmed,
    masterConfirmed,
    masterConflict,
    masterFailed,
  };
}

export function computeContentFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

export function maskSpreadsheetId(id: string): string {
  const clean = id.trim();
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

export const StagePlatformSchema = PostPlatformSchema;
