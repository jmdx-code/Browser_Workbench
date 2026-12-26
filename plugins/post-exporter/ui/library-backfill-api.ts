import { PLUGIN_ID, getClient, type AiStudioThinkingLevel } from './types.js';
import type {
  OversizeQuarantineRecord,
  WriteBatchRecord,
  WriteTargetDescriptor,
} from './library-write-api.js';

export type BackfillFieldGroup = 'audio' | 'zh' | 'both' | 'ocr' | 'all';
export type BackfillFieldKey = 'zh' | 'ocr' | 'ocr_zh' | 'audio_transcript' | 'audio_zh';
export type BackfillAudioProvider =
  'sim_notebooklm' | 'sim_colab_whisper' | 'prod_colab_notebooklm';
export type BackfillTranslationProvider = 'sim_google' | 'sim_ai_studio' | 'prod_ai_studio';
export type BackfillOcrProvider = 'sim_lens' | 'prod_google_lens';

export interface BackfillServiceOptions {
  readonly audioProvider: BackfillAudioProvider;
  readonly translationProvider: BackfillTranslationProvider;
  readonly ocrProvider?: BackfillOcrProvider;
  readonly minLikesForAudio?: number;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
}

export const DEFAULT_UI_BACKFILL_SERVICE_OPTIONS: BackfillServiceOptions = {
  audioProvider: 'prod_colab_notebooklm',
  translationProvider: 'prod_ai_studio',
  ocrProvider: 'prod_google_lens',
  minLikesForAudio: 0,
  aiStudioThinkingLevel: 'Low',
};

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

export type BackfillResultStatus =
  | 'planned'
  | 'generating'
  | 'generated'
  | 'submitting'
  | 'submitted_unknown'
  | 'confirmed'
  | 'skipped'
  | 'conflict'
  | 'quarantined'
  | 'service_failed';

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
  readonly serviceCalls: {
    readonly audioTranscribe: number;
    readonly audioTranslate: number;
    readonly zhTranslate: number;
    readonly ocrExtract?: number;
    readonly ocrTranslate?: number;
    readonly simulated?: boolean;
    readonly breakdown?: {
      readonly audioTranscribe: {
        readonly attempts: number;
        readonly succeeded: number;
        readonly failed: number;
        readonly reused: number;
      };
      readonly audioTranslate: {
        readonly attempts: number;
        readonly succeeded: number;
        readonly failed: number;
        readonly reused: number;
      };
      readonly zhTranslate: {
        readonly attempts: number;
        readonly succeeded: number;
        readonly failed: number;
        readonly reused: number;
      };
      readonly ocrExtract?: {
        readonly attempts: number;
        readonly succeeded: number;
        readonly failed: number;
        readonly reused: number;
      };
      readonly ocrTranslate?: {
        readonly attempts: number;
        readonly succeeded: number;
        readonly failed: number;
        readonly reused: number;
      };
    };
  };
  readonly confirmationSummaryText: string;
}

export interface BackfillBatchDetailPayload {
  readonly ok: boolean;
  readonly batch: WriteBatchRecord;
  readonly rows: readonly BackfillRowOutcomeDetail[];
  readonly quarantine: readonly OversizeQuarantineRecord[];
}

export function formatBackfillFieldChip(fieldKey: BackfillFieldKey): string {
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

export function formatBackfillFieldGroupLabel(group: BackfillFieldGroup): string {
  switch (group) {
    case 'audio':
      return '补音频';
    case 'zh':
      return '补中文文案';
    case 'both':
      return '正文+音频';
    case 'ocr':
      return '补图片 OCR';
    case 'all':
      return '全量补齐';
  }
}

export function formatBackfillResultStatusLabel(status: BackfillResultStatus): string {
  switch (status) {
    case 'planned':
      return '待生成';
    case 'generating':
      return '生成中';
    case 'generated':
      return '待写入';
    case 'submitting':
      return '写入中';
    case 'submitted_unknown':
      return '待核对';
    case 'confirmed':
      return '已回填';
    case 'skipped':
      return '已跳过';
    case 'conflict':
      return '冲突保留';
    case 'quarantined':
      return '超长隔离';
    case 'service_failed':
      return '服务失败';
  }
}

export function previewTargetedBackfillApi(params: {
  readonly pageId: string;
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
  readonly serviceOptions: BackfillServiceOptions;
}): Promise<{
  readonly ok: boolean;
  readonly batch: WriteBatchRecord;
  readonly preview: BackfillPreviewSummary;
}> {
  return getClient().post(PLUGIN_ID, '/library/write/backfill/preview', params);
}

export function startTargetedBackfillApi(params: {
  readonly pageId: string;
  readonly previewBatchId: string;
  readonly confirmSandboxTarget: boolean;
  readonly optionsFingerprint: string;
}): Promise<{ readonly ok: boolean; readonly batch: WriteBatchRecord }> {
  return getClient().post(PLUGIN_ID, '/library/write/backfill/start', params);
}

export function fetchBackfillBatchDetailApi(batchId: string): Promise<BackfillBatchDetailPayload> {
  return getClient().get(
    PLUGIN_ID,
    `/library/write/backfill/detail?batchId=${encodeURIComponent(batchId)}`,
  );
}
