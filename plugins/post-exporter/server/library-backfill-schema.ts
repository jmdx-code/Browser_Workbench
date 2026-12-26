import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { WriteTargetDescriptor } from './library-write-schema.js';
import type { ExportColumnKey } from './types.js';

export const LIBRARY_BACKFILL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_backfill_targets (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  sheet_row_number INTEGER NOT NULL,
  post_id TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  post_url TEXT NOT NULL DEFAULT '',
  post_type TEXT NOT NULL DEFAULT '',
  short_copy TEXT NOT NULL DEFAULT '',
  field_key TEXT NOT NULL,
  column_key TEXT NOT NULL,
  column_header TEXT NOT NULL,
  col_index INTEGER NOT NULL,
  source_fingerprint TEXT NOT NULL,
  source_text_snapshot TEXT NOT NULL DEFAULT '',
  depends_on_target_id TEXT,
  baseline_formatted TEXT NOT NULL DEFAULT '',
  baseline_formula TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_backfill_targets_batch
  ON library_backfill_targets(account_scope, batch_id, sheet_row_number ASC, field_key ASC);

CREATE TABLE IF NOT EXISTS library_backfill_results (
  target_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  generated_value TEXT,
  written_value TEXT,
  source_value_fingerprint TEXT,
  service_provider TEXT NOT NULL DEFAULT '',
  service_error TEXT,
  conflict_kind TEXT,
  conflict_message TEXT,
  write_intent_id TEXT,
  quarantine_id TEXT,
  generated_at_ms INTEGER,
  confirmed_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_backfill_results_batch
  ON library_backfill_results(account_scope, batch_id, status);
`;

export const BackfillFieldGroupSchema = z.enum(['audio', 'zh', 'both', 'ocr', 'all']);
export type BackfillFieldGroup = z.infer<typeof BackfillFieldGroupSchema>;

export const BackfillTargetColumnKeySchema = z.enum([
  'contentTextTranslated',
  'ocrText',
  'ocrTextTranslated',
  'audioText',
  'audioTextTranslated',
]);
export type BackfillTargetColumnKey = z.infer<typeof BackfillTargetColumnKeySchema>;

export const BACKFILL_WRITABLE_COLUMN_KEYS: ReadonlySet<ExportColumnKey> = new Set<ExportColumnKey>(
  ['contentTextTranslated', 'ocrText', 'ocrTextTranslated', 'audioText', 'audioTextTranslated'],
);

export const BackfillFieldKeySchema = z.enum([
  'zh',
  'ocr',
  'ocr_zh',
  'audio_transcript',
  'audio_zh',
]);
export type BackfillFieldKey = z.infer<typeof BackfillFieldKeySchema>;

export const BackfillResultStatusSchema = z.enum([
  'planned',
  'generating',
  'generated',
  'submitting',
  'submitted_unknown',
  'confirmed',
  'skipped',
  'conflict',
  'quarantined',
  'service_failed',
]);
export type BackfillResultStatus = z.infer<typeof BackfillResultStatusSchema>;

export const BackfillAudioProviderSchema = z.enum([
  'sim_notebooklm',
  'sim_colab_whisper',
  'prod_colab_notebooklm',
]);
export type BackfillAudioProvider = z.infer<typeof BackfillAudioProviderSchema>;

export const BackfillTranslationProviderSchema = z.enum([
  'sim_google',
  'sim_ai_studio',
  'prod_ai_studio',
]);
export type BackfillTranslationProvider = z.infer<typeof BackfillTranslationProviderSchema>;

export const BackfillOcrProviderSchema = z.enum(['sim_lens', 'prod_google_lens']);
export type BackfillOcrProvider = z.infer<typeof BackfillOcrProviderSchema>;

export const BackfillThinkingLevelSchema = z.preprocess(
  (val) => {
    if (typeof val !== 'string') return val;
    const lower = val.trim().toLowerCase();
    if (lower === 'minimal') return 'Minimal';
    if (lower === 'low') return 'Low';
    if (lower === 'medium') return 'Medium';
    if (lower === 'high') return 'High';
    return val;
  },
  z.enum(['Minimal', 'Low', 'Medium', 'High']),
);
export type BackfillThinkingLevel = z.infer<typeof BackfillThinkingLevelSchema>;

export const BackfillServiceOptionsSchema = z
  .object({
    audioProvider: BackfillAudioProviderSchema.default('sim_notebooklm'),
    translationProvider: BackfillTranslationProviderSchema.default('sim_google'),
    ocrProvider: BackfillOcrProviderSchema.optional(),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).optional(),
    aiStudioModelId: z.string().trim().min(1).max(120).optional(),
    aiStudioThinkingLevel: BackfillThinkingLevelSchema.optional(),
  })
  .strict();
export type BackfillServiceOptions = z.infer<typeof BackfillServiceOptionsSchema>;

export const DEFAULT_BACKFILL_SERVICE_OPTIONS: BackfillServiceOptions = {
  audioProvider: 'sim_notebooklm',
  translationProvider: 'sim_google',
};

export const BackfillPreviewRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    mode: z.enum(['selected', 'spec']),
    selectedPostRowIds: z.array(z.string().trim().min(1).max(200)).max(500).default([]),
    rowSpec: z.string().max(4000).default(''),
    fieldGroup: BackfillFieldGroupSchema.default('both'),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).optional(),
    serviceOptions: BackfillServiceOptionsSchema.optional(),
  })
  .strict();
export type BackfillPreviewRequest = z.infer<typeof BackfillPreviewRequestSchema>;

export const BackfillStartRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    previewBatchId: z.string().trim().min(1).max(160),
    confirmSandboxTarget: z.boolean(),
    optionsFingerprint: z.string().trim().min(1).max(80),
  })
  .strict();
export type BackfillStartRequest = z.infer<typeof BackfillStartRequestSchema>;

export type BackfillPreviewRowStatus =
  | 'actionable'
  | 'skipped_complete'
  | 'skipped_not_applicable'
  | 'conflict_duplicate'
  | 'conflict_unreliable_id'
  | 'conflict_missing_url'
  | 'conflict_formula'
  | 'conflict_column'
  | 'unloaded'
  | 'rejected_header';

export interface BackfillPreviewRowItem {
  readonly rowNumber: number | null;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly postUrl: string;
  readonly postType: string;
  readonly shortCopy: string;
  readonly status: BackfillPreviewRowStatus;
  readonly plannedFields: readonly BackfillFieldKey[];
  readonly skipReason: string | null;
  readonly needsAudioTranscribe: boolean;
  readonly needsAudioTranslate: boolean;
  readonly needsZhTranslate: boolean;
  readonly needsOcrExtract?: boolean;
  readonly needsOcrTranslate?: boolean;
  readonly likesCount?: number | null;
  readonly plannedCellCount: number;
}

export interface BackfillPreviewSummary {
  readonly batchId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly mode: 'selected' | 'spec';
  readonly fieldGroup: BackfillFieldGroup;
  readonly serviceOptions: BackfillServiceOptions;
  readonly optionsFingerprint: string;
  readonly target: WriteTargetDescriptor;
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
  readonly skippedCompleteCount: number;
  readonly skippedNotApplicableCount: number;
  readonly rejectedCount: number;
  readonly actionableRowNumbers: readonly number[];
  readonly rejectedHeaderRowNumbers: readonly number[];
  readonly invalidTokens: readonly string[];
  readonly unloadedRowNumbers: readonly number[];
  readonly missingOrStaleSelectedIds: readonly string[];
  readonly columnDriftReason: string | null;
  readonly confirmationSummaryText: string;
  readonly rows: readonly BackfillPreviewRowItem[];
  readonly previewSheetsReadCount: number;
  readonly metricsSource: 'http_actual' | 'estimated' | 'unavailable';
  readonly previewedAtMs: number;
  readonly previewExpiresAtMs: number;
}

export interface BackfillPlannedFieldSpec {
  readonly targetId: string;
  readonly sheetRowNumber: number;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly postUrl: string;
  readonly postType: string;
  readonly shortCopy: string;
  readonly fieldKey: BackfillFieldKey;
  readonly columnKey: BackfillTargetColumnKey;
  readonly columnHeader: string;
  readonly colIndex: number;
  readonly sourceFingerprint: string;
  readonly sourceTextSnapshot: string;
  readonly dependsOnTargetId?: string | null;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
}

export interface StagedBackfillPlanPayload {
  readonly kind: 'targeted_backfill_plan';
  readonly planVersion: 1;
  readonly mode: 'selected' | 'spec';
  readonly fieldGroup: BackfillFieldGroup;
  readonly serviceOptions: BackfillServiceOptions;
  readonly optionsFingerprint: string;
  readonly headerSignature: string;
  readonly dataStartRow: number;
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
  readonly previewRows: readonly BackfillPreviewRowItem[];
  readonly targets: readonly BackfillPlannedFieldSpec[];
  readonly previewSheetsReadCount: number;
}

export interface BackfillTargetRecord {
  readonly id: string;
  readonly batchId: string;
  readonly accountScope: string;
  readonly pageId: string;
  readonly sheetRowNumber: number;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly postUrl: string;
  readonly postType: string;
  readonly shortCopy: string;
  readonly fieldKey: BackfillFieldKey;
  readonly columnKey: BackfillTargetColumnKey;
  readonly columnHeader: string;
  readonly colIndex: number;
  readonly sourceFingerprint: string;
  readonly sourceTextSnapshot: string;
  readonly dependsOnTargetId: string | null;
  readonly baselineFormatted: string;
  readonly baselineFormula: string;
  readonly createdAtMs: number;
}

export interface BackfillResultRecord {
  readonly targetId: string;
  readonly batchId: string;
  readonly accountScope: string;
  readonly status: BackfillResultStatus;
  readonly generatedValue: string | null;
  readonly writtenValue?: string | null;
  readonly sourceValueFingerprint: string | null;
  readonly serviceProvider: string;
  readonly serviceError: string | null;
  readonly conflictKind: string | null;
  readonly conflictMessage: string | null;
  readonly writeIntentId: string | null;
  readonly quarantineId: string | null;
  readonly generatedAtMs: number | null;
  readonly confirmedAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface BackfillFieldItemDetail {
  readonly target: BackfillTargetRecord;
  readonly result: BackfillResultRecord;
}

export interface BackfillRowOutcomeDetail {
  readonly rowNumber: number | null;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly shortCopy: string;
  readonly overallStatus:
    | 'confirmed'
    | 'partial'
    | 'pending'
    | 'pending_review'
    | 'service_failed'
    | 'conflict'
    | 'quarantined'
    | 'skipped'
    | 'rejected';
  readonly summaryText: string;
  readonly fields: ReadonlyArray<{
    readonly targetId: string;
    readonly fieldKey: BackfillFieldKey;
    readonly columnKey: string;
    readonly columnHeader: string;
    readonly colIndex: number;
    readonly status: BackfillResultStatus;
    readonly generatedPreview: string | null;
    readonly errorOrReason: string | null;
    readonly quarantineId: string | null;
  }>;
}

export interface BackfillServiceCallBreakdown {
  readonly attempts: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly reused: number;
}

export interface BackfillServiceCallCounts {
  readonly audioTranscribe: number;
  readonly audioTranslate: number;
  readonly zhTranslate: number;
  readonly ocrExtract?: number;
  readonly ocrTranslate?: number;
  readonly simulated?: boolean;
  readonly breakdown?: {
    readonly audioTranscribe: BackfillServiceCallBreakdown;
    readonly audioTranslate: BackfillServiceCallBreakdown;
    readonly zhTranslate: BackfillServiceCallBreakdown;
    readonly ocrExtract?: BackfillServiceCallBreakdown;
    readonly ocrTranslate?: BackfillServiceCallBreakdown;
  };
}

export interface MutableBackfillServiceCalls {
  audioTranscribe: number;
  audioTranslate: number;
  zhTranslate: number;
  ocrExtract: number;
  ocrTranslate: number;
  simulated: boolean;
  breakdown: {
    audioTranscribe: { attempts: number; succeeded: number; failed: number; reused: number };
    audioTranslate: { attempts: number; succeeded: number; failed: number; reused: number };
    zhTranslate: { attempts: number; succeeded: number; failed: number; reused: number };
    ocrExtract: { attempts: number; succeeded: number; failed: number; reused: number };
    ocrTranslate: { attempts: number; succeeded: number; failed: number; reused: number };
  };
}

export function createMutableBackfillServiceCalls(
  initial?: BackfillServiceCallCounts | null,
): MutableBackfillServiceCalls {
  const mk = (
    count: number | undefined,
    part?: Partial<BackfillServiceCallBreakdown>,
  ): { attempts: number; succeeded: number; failed: number; reused: number } => {
    const attempts = Math.max(part?.attempts ?? 0, count ?? 0);
    return {
      attempts,
      succeeded: part?.succeeded ?? 0,
      failed: part?.failed ?? 0,
      reused: part?.reused ?? 0,
    };
  };
  const at = mk(initial?.audioTranscribe, initial?.breakdown?.audioTranscribe);
  const al = mk(initial?.audioTranslate, initial?.breakdown?.audioTranslate);
  const zt = mk(initial?.zhTranslate, initial?.breakdown?.zhTranslate);
  const oe = mk(initial?.ocrExtract, initial?.breakdown?.ocrExtract);
  const ot = mk(initial?.ocrTranslate, initial?.breakdown?.ocrTranslate);
  return {
    audioTranscribe: at.attempts,
    audioTranslate: al.attempts,
    zhTranslate: zt.attempts,
    ocrExtract: oe.attempts,
    ocrTranslate: ot.attempts,
    simulated: initial?.simulated ?? true,
    breakdown: {
      audioTranscribe: at,
      audioTranslate: al,
      zhTranslate: zt,
      ocrExtract: oe,
      ocrTranslate: ot,
    },
  };
}

export function snapshotBackfillServiceCalls(
  m: MutableBackfillServiceCalls,
): BackfillServiceCallCounts {
  return {
    audioTranscribe: m.breakdown.audioTranscribe.attempts,
    audioTranslate: m.breakdown.audioTranslate.attempts,
    zhTranslate: m.breakdown.zhTranslate.attempts,
    ocrExtract: m.breakdown.ocrExtract.attempts,
    ocrTranslate: m.breakdown.ocrTranslate.attempts,
    simulated: m.simulated,
    breakdown: {
      audioTranscribe: { ...m.breakdown.audioTranscribe },
      audioTranslate: { ...m.breakdown.audioTranslate },
      zhTranslate: { ...m.breakdown.zhTranslate },
      ocrExtract: { ...m.breakdown.ocrExtract },
      ocrTranslate: { ...m.breakdown.ocrTranslate },
    },
  };
}

export interface BackfillBatchSummary {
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
  readonly confirmedCellCount: number;
  readonly confirmedPostCount: number;
  readonly failedFieldCount: number;
  readonly conflictFieldCount: number;
  readonly quarantinedFieldCount: number;
  readonly skippedFieldCount: number;
  readonly pendingFieldCount: number;
  readonly unconfirmedFieldCount: number;
  readonly backfilledPostIds: readonly string[];
  readonly serviceCalls: BackfillServiceCallCounts;
  readonly confirmationSummaryText: string;
}

export const GENERATED_TRANSCRIPT_SOURCE_SENTINEL = '__from_generated_transcript__';
export const GENERATED_OCR_SOURCE_SENTINEL = '__from_generated_ocr__';

export function computeSourceTextFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 24);
}

export function computeAudioSourceFingerprint(postUrl: string, postType: string): string {
  return computeSourceTextFingerprint(`${postUrl}\0${postType}`);
}

export function computeBackfillOptionsFingerprint(params: {
  readonly pageId: string;
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly serviceOptions: BackfillServiceOptions;
}): string {
  const minLikes = Math.max(0, Math.trunc(params.serviceOptions.minLikesForAudio ?? 0));
  const modelId = params.serviceOptions.aiStudioModelId?.trim() || undefined;
  const canonical = {
    pageId: params.pageId,
    mode: params.mode,
    selectedPostRowIds:
      params.mode === 'selected' ? [...new Set(params.selectedPostRowIds)].sort() : [],
    rowSpec: params.mode === 'spec' ? params.rowSpec.trim() : '',
    fieldGroup: params.fieldGroup,
    audioProvider: params.serviceOptions.audioProvider,
    translationProvider: params.serviceOptions.translationProvider,
    ...(params.serviceOptions.ocrProvider
      ? { ocrProvider: params.serviceOptions.ocrProvider }
      : {}),
    ...(modelId ? { aiStudioModelId: modelId } : {}),
    ...(params.serviceOptions.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: params.serviceOptions.aiStudioThinkingLevel }
      : {}),
    ...(minLikes > 0 ? { minLikesForAudio: minLikes } : {}),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 24);
}

export function buildBackfillConfirmationSummary(counts: {
  readonly actionablePostCount: number;
  readonly audioTranscribeCount: number;
  readonly audioTranslateCount: number;
  readonly zhTranslateCount: number;
  readonly ocrExtractCount?: number;
  readonly ocrTranslateCount?: number;
  readonly skippedBelowMinLikesCount?: number;
  readonly plannedCellCount: number;
}): string {
  if (counts.actionablePostCount === 0 || counts.plannedCellCount === 0) {
    if ((counts.skippedBelowMinLikesCount ?? 0) > 0) {
      return `当前范围有 ${counts.skippedBelowMinLikesCount} 条贴文低于音频点赞阈值，无其余空白格可补齐（已有内容将全部保留）。`;
    }
    return '当前范围没有需要补齐的空白格（已有内容将全部保留）。';
  }
  const parts: string[] = [`将处理 ${counts.actionablePostCount} 条贴文`];
  if (counts.audioTranscribeCount > 0) {
    parts.push(`转写 ${counts.audioTranscribeCount} 条音频`);
  } else if (counts.audioTranslateCount > 0) {
    parts.push(`翻译 ${counts.audioTranslateCount} 条已有音频转写`);
  }
  if ((counts.ocrExtractCount ?? 0) > 0) {
    parts.push(`识别 ${counts.ocrExtractCount} 条图片 OCR`);
  } else if ((counts.ocrTranslateCount ?? 0) > 0) {
    parts.push(`翻译 ${counts.ocrTranslateCount} 条已有 OCR`);
  }
  if (counts.zhTranslateCount > 0 && parts.length === 1) {
    parts.push(`翻译 ${counts.zhTranslateCount} 条中文文案`);
  }
  parts.push(`最多填入 ${counts.plannedCellCount} 个空白格`);
  if ((counts.skippedBelowMinLikesCount ?? 0) > 0) {
    parts.push(`已跳过 ${counts.skippedBelowMinLikesCount} 条低赞音频`);
  }
  return `${parts.join('，')}。已有内容保留。`;
}

export function formatBackfillAudioProviderLabel(provider: BackfillAudioProvider): string {
  if (provider === 'prod_colab_notebooklm') return 'Colab + NotebookLM 音频转写';
  return provider === 'sim_colab_whisper' ? '模拟 Colab Whisper 转写' : '模拟 NotebookLM 音频转写';
}

export function formatBackfillTranslationProviderLabel(
  provider: BackfillTranslationProvider,
): string {
  if (provider === 'prod_ai_studio') return 'AI Studio 生产翻译';
  return provider === 'sim_ai_studio' ? '模拟 AI Studio 翻译' : '模拟 Google 翻译';
}

export function formatBackfillOcrProviderLabel(provider: BackfillOcrProvider): string {
  return provider === 'prod_google_lens' ? 'Google Lens 图片 OCR' : '模拟 Lens 图片 OCR';
}

export function formatBackfillFieldLabel(fieldKey: BackfillFieldKey): string {
  switch (fieldKey) {
    case 'zh':
      return '中文文案';
    case 'ocr':
      return '图片文字(OCR)';
    case 'ocr_zh':
      return 'OCR译文';
    case 'audio_transcript':
      return '音频转写';
    case 'audio_zh':
      return '音频译文';
  }
}
