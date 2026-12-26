import { z } from 'zod';
import {
  PostPlatformSchema,
  UnifiedPostRecordSchema,
  type PostPlatform,
  type UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';

export const ExportModeSchema = z.enum(['single', 'batch', 'profile', 'group']);
export type ExportMode = z.infer<typeof ExportModeSchema>;

export const TextTranslationEngineSchema = z.enum(['google', 'ai-studio']);
export type TextTranslationEngine = z.infer<typeof TextTranslationEngineSchema>;

export const AudioTranslationEngineSchema = z.enum(['google', 'ai-studio', 'notebooklm']);
export type AudioTranslationEngine = z.infer<typeof AudioTranslationEngineSchema>;

export const AiStudioThinkingLevelSchema = z.enum(['Minimal', 'Low', 'Medium', 'High']);
export type AiStudioThinkingLevel = z.infer<typeof AiStudioThinkingLevelSchema>;

export const DEFAULT_MAX_AUDIO_DURATION_SEC = 900;

export const ExportEnrichOptionsSchema = z
  .object({
    autoEnrich: z.boolean().optional(),
    rehostImages: z.boolean().default(false),
    translateText: z.boolean().default(false),
    ocrImages: z.boolean().default(false),
    translateOcr: z.boolean().default(false),
    transcribeAudio: z.boolean().default(false),
    targetLang: z.string().trim().min(2).max(20).default('zh-CN'),
    requireColabForAudio: z.boolean().optional(),
    maxAudioDurationSec: z.number().int().min(30).max(14_400).optional(),
    textTranslationEngine: TextTranslationEngineSchema.optional(),
    audioTranslationEngine: AudioTranslationEngineSchema.optional(),
    disallowGoogleFallback: z.boolean().optional(),
    disallowGoogleFallbackForAudio: z.boolean().optional(),
    aiStudioModelId: z.string().trim().min(1).max(120).optional(),
    aiStudioThinkingLevel: AiStudioThinkingLevelSchema.optional(),
    skipVideoCoverOcrWhenAudioEnabled: z.boolean().optional(),
  })
  .strict();
export type ExportEnrichOptions = z.infer<typeof ExportEnrichOptionsSchema>;

export interface ResolvedEnrichPolicy {
  readonly requireColabForAudio: boolean;
  readonly maxAudioDurationSec: number;
  readonly textTranslationEngine: TextTranslationEngine;
  readonly audioTranslationEngine: AudioTranslationEngine;
  readonly disallowGoogleFallback?: boolean;
  readonly disallowGoogleFallbackForAudio?: boolean;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
}

export function resolveEnrichPolicyDefaults(
  options?: Partial<ExportEnrichOptions> | null,
): ResolvedEnrichPolicy {
  const base: ResolvedEnrichPolicy = {
    requireColabForAudio: options?.requireColabForAudio ?? true,
    maxAudioDurationSec: options?.maxAudioDurationSec ?? DEFAULT_MAX_AUDIO_DURATION_SEC,
    textTranslationEngine: options?.textTranslationEngine ?? 'google',
    audioTranslationEngine: options?.audioTranslationEngine ?? 'notebooklm',
    ...(options?.disallowGoogleFallback === true ? { disallowGoogleFallback: true } : {}),
    ...(options?.disallowGoogleFallbackForAudio === true
      ? { disallowGoogleFallbackForAudio: true }
      : {}),
    ...(options?.aiStudioModelId?.trim()
      ? { aiStudioModelId: options.aiStudioModelId.trim() }
      : {}),
    ...(options?.aiStudioThinkingLevel !== undefined
      ? { aiStudioThinkingLevel: options.aiStudioThinkingLevel }
      : {}),
    ...(options?.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: options.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
  };
  return base;
}

export const ExportColumnKeySchema = z.enum([
  'postId',
  'postUrl',
  'publishedAt',
  'imageUrl',
  'likesCount',
  'commentsCount',
  'sharesCount',
  'contentText',
  'contentTextTranslated',
  'ocrText',
  'ocrTextTranslated',
  'audioText',
  'audioTextTranslated',
  'postType',
  'originType',
  'editedStatus',
  'authorId',
  'authorName',
  'viewsCount',
  'platform',
  'sourceUrl',
]);
export type ExportColumnKey = z.infer<typeof ExportColumnKeySchema>;

export const ExportPresetColumnSchema = z
  .object({
    key: ExportColumnKeySchema,
    header: z.string().trim().min(1).max(60),
    customKeywords: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  })
  .strict();
export type ExportPresetColumn = z.infer<typeof ExportPresetColumnSchema>;

export const ExportSheetsTargetSchema = z
  .object({
    spreadsheetUrlOrId: z.string().trim().min(1).max(500),
    sheetName: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ExportSheetsTarget = z.infer<typeof ExportSheetsTargetSchema>;

export const CrawlLimitModeSchema = z.enum(['recent_days', 'max_count', 'date_range']);
export type CrawlLimitMode = z.infer<typeof CrawlLimitModeSchema>;
export const UNLIMITED_BY_COUNT_CEILING = 5000;
export const DEFAULT_BUSINESS_TIMEZONE = 'Asia/Shanghai';

export const DuplicateRowPolicySchema = z.enum(['update_metrics', 'overwrite_all', 'skip']);
export type DuplicateRowPolicy = z.infer<typeof DuplicateRowPolicySchema>;
export const DYNAMIC_ENGAGEMENT_COLUMN_KEYS: ReadonlySet<ExportColumnKey> = new Set([
  'likesCount',
  'commentsCount',
  'sharesCount',
  'viewsCount',
]);

export function isReelPost(post: Pick<UnifiedPostRecord, 'postType' | 'postUrl'>): boolean {
  return post.postType === '短视频' || /\/(?:reel|reels|shorts)\b/i.test(post.postUrl);
}

function formatLocalYmd(epochMs: number): string {
  const d = new Date(epochMs);
  const y = String(d.getFullYear());
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}`;
}

export interface CrawlLimitPlan {
  readonly limitMode: CrawlLimitMode;
  readonly recentDays: number | null;
  readonly dateFrom: string | null;
  readonly dateTo: string | null;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly timeZone?: string;
}

export function resolveCrawlLimitPlan(input: {
  readonly limitMode?: CrawlLimitMode;
  readonly recentDays?: number | null;
  readonly maxCount?: number;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly nowMs?: number;
  readonly timeZone?: string;
}): CrawlLimitPlan {
  const dateFrom =
    typeof input.dateFrom === 'string' && input.dateFrom.trim() ? input.dateFrom.trim() : null;
  const dateTo =
    typeof input.dateTo === 'string' && input.dateTo.trim() ? input.dateTo.trim() : null;
  const effectiveMode: CrawlLimitMode | null =
    input.limitMode ??
    (input.recentDays !== undefined && input.recentDays !== null
      ? 'recent_days'
      : dateFrom || dateTo
        ? 'date_range'
        : null);
  if (effectiveMode === 'recent_days') {
    const days = Math.max(1, Math.min(365, Math.trunc(input.recentDays ?? 7)));
    const cutoffMs = (input.nowMs ?? Date.now()) - days * 86_400_000;
    const maxCount =
      typeof input.maxCount === 'number' &&
      Number.isFinite(input.maxCount) &&
      input.maxCount > 0 &&
      input.maxCount < UNLIMITED_BY_COUNT_CEILING
        ? UNLIMITED_BY_COUNT_CEILING
        : UNLIMITED_BY_COUNT_CEILING;
    return {
      limitMode: 'recent_days',
      recentDays: days,
      dateFrom: formatLocalYmd(cutoffMs),
      dateTo: null,
      dateFromMs: cutoffMs,
      dateToMs: null,
      maxCount,
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    };
  }
  if (effectiveMode === 'date_range') {
    return {
      limitMode: 'date_range',
      recentDays: null,
      dateFrom,
      dateTo,
      dateFromMs: parseDateStartMs(dateFrom, input.timeZone),
      dateToMs: parseDateEndMs(dateTo, input.timeZone),
      maxCount: Math.max(1, Math.min(5000, Math.trunc(input.maxCount ?? 30))),
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    };
  }
  if (effectiveMode === 'max_count') {
    const maxCount = Math.max(1, Math.min(5000, Math.trunc(input.maxCount ?? 30)));
    return {
      limitMode: 'max_count',
      recentDays: null,
      dateFrom: null,
      dateTo: null,
      dateFromMs: null,
      dateToMs: null,
      maxCount,
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    };
  }
  return {
    limitMode: 'max_count',
    recentDays: null,
    dateFrom: null,
    dateTo: null,
    dateFromMs: null,
    dateToMs: null,
    maxCount: Math.max(1, Math.min(5000, Math.trunc(input.maxCount ?? 30))),
    ...(input.timeZone ? { timeZone: input.timeZone } : {}),
  };
}

export const CreateExportJobRequestSchema = z
  .object({
    platform: PostPlatformSchema.default('facebook'),
    mode: ExportModeSchema.default('single'),
    urls: z.array(z.string().trim().min(1).max(2000)).min(1).max(500),
    limitMode: CrawlLimitModeSchema.optional(),
    recentDays: z.number().int().min(1).max(365).optional(),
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
    maxCount: z.number().int().min(1).max(5000).default(50),
    minLikes: z.number().int().min(0).max(100_000_000).optional(),
    onlyReels: z.boolean().optional(),
    duplicatePolicy: DuplicateRowPolicySchema.optional(),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    enrich: ExportEnrichOptionsSchema.default({
      autoEnrich: true,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: false,
      targetLang: 'zh-CN',
    }),
    presetId: z.string().trim().min(1).max(80).default('standard-17'),
    customColumns: z.array(ExportPresetColumnSchema).min(1).max(30).optional(),
    sheets: ExportSheetsTargetSchema.nullable().optional(),
  })
  .strict();
export type CreateExportJobRequest = z.infer<typeof CreateExportJobRequestSchema>;

export const SaveExportPresetRequestSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{1,63}$/)
      .optional(),
    name: z.string().trim().min(1).max(80),
    columns: z.array(ExportPresetColumnSchema).min(1).max(30),
  })
  .strict();
export type SaveExportPresetRequest = z.infer<typeof SaveExportPresetRequestSchema>;

export const ExportPresetSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    isBuiltin: z.boolean(),
    columns: z.array(ExportPresetColumnSchema).min(1),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ExportPreset = z.infer<typeof ExportPresetSchema>;

export const ExportJobStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'stopped',
  'verification_required',
  'login_required',
]);
export type ExportJobStatus = z.infer<typeof ExportJobStatusSchema>;

export const ExportJobItemStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'skipped',
  'verification_required',
  'login_required',
]);
export type ExportJobItemStatus = z.infer<typeof ExportJobItemStatusSchema>;

export const SKIPPED_TODAY_REASON = '今日已导出，已跳过';

export function isJobItemRetryable(
  item: { readonly status: ExportJobItemStatus; readonly errorMessage: string | null },
  jobStatus: ExportJobStatus,
): boolean {
  if (
    item.status === 'failed' ||
    item.status === 'verification_required' ||
    item.status === 'login_required'
  ) {
    return true;
  }
  if (
    (jobStatus === 'stopped' ||
      jobStatus === 'verification_required' ||
      jobStatus === 'login_required') &&
    item.status === 'skipped' &&
    item.errorMessage !== SKIPPED_TODAY_REASON
  ) {
    return true;
  }
  return false;
}

export interface ExportJobRecord {
  readonly id: string;
  readonly platform: PostPlatform;
  readonly mode: ExportMode;
  readonly urls: readonly string[];
  readonly dateFrom: string | null;
  readonly dateTo: string | null;
  readonly limitMode?: CrawlLimitMode;
  readonly recentDays?: number | null;
  readonly maxCount: number;
  readonly minLikes?: number;
  readonly onlyReels?: boolean;
  readonly duplicatePolicy?: DuplicateRowPolicy;
  readonly taskKind?: 'quick-export' | 'directory-batch' | 'post-backfill';
  readonly profileIds: readonly string[];
  readonly enrich: ExportEnrichOptions;
  readonly presetId: string;
  readonly customColumns?: readonly ExportPresetColumn[] | null;
  readonly sheets: ExportSheetsTarget | null;
  readonly status: ExportJobStatus;
  readonly totalTargets: number;
  readonly completedTargets: number;
  readonly writtenTargets?: number;
  readonly skippedTargets?: number;
  readonly failedTargets?: number;
  readonly extractedPosts: number;
  readonly enrichedPosts: number;
  readonly appendedPosts?: number;
  readonly updatedPosts?: number;
  readonly skippedPosts?: number;
  readonly warningCount: number;
  readonly stageSummary?: string | null;
  readonly canRetryFailed?: boolean;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface ExportJobItemRecord {
  readonly id: string;
  readonly jobId: string;
  readonly targetUrl: string;
  readonly status: ExportJobItemStatus;
  readonly assignedProfileId: string | null;
  readonly extractedCount: number;
  readonly errorMessage: string | null;
  readonly updatedAtMs: number;
}

export const StoredPostRecordSchema = UnifiedPostRecordSchema.extend({
  jobId: z.string().default(''),
  warnings: z.array(z.string()).default([]),
  updatedAtMs: z.number().int().nonnegative(),
});
export type StoredPostRecord = z.infer<typeof StoredPostRecordSchema>;

export const ExportQueryInputSchema = z
  .object({
    jobId: z.string().trim().optional(),
    platform: PostPlatformSchema.optional(),
    format: z.enum(['tsv', 'csv', 'json']).default('tsv'),
    presetId: z.string().trim().min(1).default('standard-17'),
    limit: z.number().int().min(1).max(5000).default(1000),
  })
  .strict();
export type ExportQueryInput = z.infer<typeof ExportQueryInputSchema>;

export const SheetsWriteRequestSchema = z
  .object({
    jobId: z.string().trim().optional(),
    platform: PostPlatformSchema.optional(),
    presetId: z.string().trim().min(1).default('standard-17'),
    spreadsheetUrlOrId: z.string().trim().min(1).max(500),
    sheetName: z.string().trim().min(1).max(120).optional(),
    postIds: z.array(z.string().trim().min(1)).optional(),
    duplicatePolicy: DuplicateRowPolicySchema.optional(),
  })
  .strict();
export type SheetsWriteRequest = z.infer<typeof SheetsWriteRequestSchema>;

export const DirectoryColumnMappingSchema = z
  .object({
    targetUrlHeader: z.string().trim().min(1).max(80).default('专页链接'),
    targetNameHeader: z.string().trim().max(80).optional(),
    platformHeader: z.string().trim().max(80).optional(),
    subSheetLinkHeader: z.string().trim().max(80).optional(),
    lastExportDateHeader: z.string().trim().max(80).optional(),
    postCountHeader: z.string().trim().max(80).optional(),
  })
  .strict();
export type DirectoryColumnMappingInput = z.infer<typeof DirectoryColumnMappingSchema>;

export const DirectoryBatchJobRequestSchema = z
  .object({
    spreadsheetUrlOrId: z.string().trim().min(1).max(500),
    masterSheetName: z.string().trim().min(1).max(120).optional(),
    targetKind: z.enum(['profile', 'group']).default('profile'),
    defaultPlatform: PostPlatformSchema.default('facebook'),
    columnMapping: DirectoryColumnMappingSchema,
    rowRange: z
      .object({
        startRow: z.number().int().min(2).max(50_000).optional(),
        endRow: z.number().int().min(2).max(50_000).optional(),
      })
      .strict()
      .optional(),
    useLastExportDateAsStart: z.boolean().default(false),
    skipExportedToday: z.boolean().optional(),
    limitMode: CrawlLimitModeSchema.optional(),
    recentDays: z.number().int().min(1).max(365).optional(),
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
    maxCountPerTarget: z.number().int().min(1).max(5000).default(30),
    minLikes: z.number().int().min(0).max(100_000_000).default(0),
    onlyReels: z.boolean().optional(),
    duplicatePolicy: DuplicateRowPolicySchema.optional(),
    defaultArchiveSpreadsheetUrl: z.string().trim().max(500).optional(),
    subSheetTemplateUrl: z.string().trim().max(500).optional(),
    subSheetFolderUrl: z.string().trim().max(500).optional(),
    autoCreateSubSheet: z.boolean().default(true),
    writeBackMasterMeta: z.boolean().default(true),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    enrich: ExportEnrichOptionsSchema.default({
      autoEnrich: true,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: false,
      targetLang: 'zh-CN',
    }),
    presetId: z.string().trim().min(1).max(80).default('standard-17'),
    customColumns: z.array(ExportPresetColumnSchema).min(1).max(30).optional(),
  })
  .strict();
export type DirectoryBatchJobRequest = z.infer<typeof DirectoryBatchJobRequestSchema>;

export const BackfillFieldBindingSchema = z
  .object({
    fieldKey: ExportColumnKeySchema,
    targetHeader: z.string().trim().min(1).max(80),
  })
  .strict();
export type BackfillFieldBinding = z.infer<typeof BackfillFieldBindingSchema>;

export const PostBackfillJobRequestSchema = z
  .object({
    spreadsheetUrlOrId: z.string().trim().min(1).max(500),
    sheetName: z.string().trim().min(1).max(120).optional(),
    postUrlHeader: z.string().trim().max(80).optional(),
    postIdHeader: z.string().trim().max(80).optional(),
    platformHeader: z.string().trim().max(80).optional(),
    defaultPlatform: PostPlatformSchema.default('facebook'),
    overwriteExisting: z.boolean().default(false),
    allowRehostImages: z.boolean().default(true),
    targetLang: z.string().trim().min(2).max(20).default('zh-CN'),
    requireColabForAudio: z.boolean().optional(),
    maxAudioDurationSec: z.number().int().min(30).max(14_400).optional(),
    textTranslationEngine: TextTranslationEngineSchema.optional(),
    audioTranslationEngine: AudioTranslationEngineSchema.optional(),
    aiStudioModelId: z.string().trim().min(1).max(120).optional(),
    aiStudioThinkingLevel: AiStudioThinkingLevelSchema.optional(),
    skipVideoCoverOcrWhenAudioEnabled: z.boolean().optional(),
    bindings: z.array(BackfillFieldBindingSchema).min(1).max(25),
    rowRange: z
      .object({
        startRow: z.number().int().min(2).max(50_000).optional(),
        endRow: z.number().int().min(2).max(50_000).optional(),
      })
      .strict()
      .optional(),
    profileIds: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();
export type PostBackfillJobRequest = z.infer<typeof PostBackfillJobRequestSchema>;

export const InspectSheetRequestSchema = z
  .object({
    spreadsheetUrlOrId: z.string().trim().min(1).max(500),
    sheetName: z.string().trim().max(120).optional(),
    gid: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type InspectSheetRequest = z.infer<typeof InspectSheetRequestSchema>;

export const WorkflowModeSchema = z.enum(['directory-batch', 'post-backfill', 'quick-export']);
export type WorkflowMode = z.infer<typeof WorkflowModeSchema>;

export const WorkflowPresetConfigSchema = z
  .object({
    spreadsheetUrlOrId: z.string().max(500).optional(),
    sheetName: z.string().max(120).optional(),
    targetKind: z.enum(['profile', 'group']).optional(),
    defaultPlatform: PostPlatformSchema.optional(),
    mode: ExportModeSchema.optional(),
    columnMapping: DirectoryColumnMappingSchema.optional(),
    limitMode: CrawlLimitModeSchema.optional(),
    recentDays: z.number().int().min(1).max(365).optional(),
    onlyReels: z.boolean().optional(),
    duplicatePolicy: DuplicateRowPolicySchema.optional(),
    startRow: z.string().max(20).optional(),
    endRow: z.string().max(20).optional(),
    useLastExportDateAsStart: z.boolean().optional(),
    skipExportedToday: z.boolean().optional(),
    dateFrom: z.string().nullable().optional(),
    dateTo: z.string().nullable().optional(),
    maxCount: z.number().int().min(1).max(5000).optional(),
    minLikes: z.number().int().min(0).max(100_000_000).optional(),
    defaultArchiveSpreadsheetUrl: z.string().max(500).optional(),
    subSheetTemplateUrl: z.string().max(500).optional(),
    subSheetFolderUrl: z.string().max(500).optional(),
    autoCreateSubSheet: z.boolean().optional(),
    writeBackMasterMeta: z.boolean().optional(),
    postUrlHeader: z.string().max(80).optional(),
    postIdHeader: z.string().max(80).optional(),
    platformHeader: z.string().max(80).optional(),
    overwriteExisting: z.boolean().optional(),
    bindings: z.array(BackfillFieldBindingSchema).max(25).optional(),
    presetId: z.string().max(80).optional(),
    customColumns: z.array(ExportPresetColumnSchema).min(1).max(30).optional(),
    enrich: ExportEnrichOptionsSchema.optional(),
    fieldLayoutMode: z.enum(['row', 'column']).optional(),
  })
  .strict();
export type WorkflowPresetConfig = z.infer<typeof WorkflowPresetConfigSchema>;

export const SaveWorkflowPresetRequestSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{1,63}$/)
      .optional(),
    name: z.string().trim().min(1).max(80),
    workflowMode: WorkflowModeSchema,
    config: WorkflowPresetConfigSchema,
  })
  .strict();
export type SaveWorkflowPresetRequest = z.infer<typeof SaveWorkflowPresetRequestSchema>;

export const WorkflowPresetSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    workflowMode: WorkflowModeSchema,
    config: WorkflowPresetConfigSchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type WorkflowPreset = z.infer<typeof WorkflowPresetSchema>;

export const DeleteWorkflowPresetRequestSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
  })
  .strict();
export type DeleteWorkflowPresetRequest = z.infer<typeof DeleteWorkflowPresetRequestSchema>;

export const DirectoryBatchRetryMetaSchema = z
  .object({
    kind: z.literal('directory-batch'),
    request: DirectoryBatchJobRequestSchema,
    rowNumbersByItemId: z.record(z.string(), z.number().int().min(2)).default({}),
  })
  .strict();
export type DirectoryBatchRetryMeta = z.infer<typeof DirectoryBatchRetryMetaSchema>;

export const PostBackfillRetryMetaSchema = z
  .object({
    kind: z.literal('post-backfill'),
    request: PostBackfillJobRequestSchema,
    rowNumbersByItemId: z.record(z.string(), z.number().int().min(2)).default({}),
  })
  .strict();
export type PostBackfillRetryMeta = z.infer<typeof PostBackfillRetryMetaSchema>;

export const JobRetryMetaSchema = z.discriminatedUnion('kind', [
  DirectoryBatchRetryMetaSchema,
  PostBackfillRetryMetaSchema,
]);
export type JobRetryMeta = z.infer<typeof JobRetryMetaSchema>;

export const CarrierPlatformFlagsSchema = z
  .object({
    facebook: z.boolean().default(false),
    instagram: z.boolean().default(false),
    youtube: z.boolean().default(false),
    tiktok: z.boolean().default(false),
  })
  .strict();
export type CarrierPlatformFlags = z.infer<typeof CarrierPlatformFlagsSchema>;

export const CarrierCapabilityFlagsSchema = z
  .object({
    ocrTranslate: z.boolean().default(false),
    notebooklm: z.boolean().default(false),
  })
  .strict();
export type CarrierCapabilityFlags = z.infer<typeof CarrierCapabilityFlagsSchema>;

export const CarrierCapabilityRuleSchema = z
  .object({
    profileId: z.string().trim().min(1).max(120),
    platforms: CarrierPlatformFlagsSchema,
    capabilities: CarrierCapabilityFlagsSchema,
    updatedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CarrierCapabilityRule = z.infer<typeof CarrierCapabilityRuleSchema>;

export const SaveCarrierRulesRequestSchema = z
  .object({
    rules: z.array(CarrierCapabilityRuleSchema).max(200),
  })
  .strict();
export type SaveCarrierRulesRequest = z.infer<typeof SaveCarrierRulesRequestSchema>;

export const STANDARD_17_COLUMNS: readonly ExportPresetColumn[] = [
  { key: 'postId', header: '贴文ID' },
  { key: 'postUrl', header: '贴文链接' },
  { key: 'publishedAt', header: '贴文时间' },
  { key: 'imageUrl', header: '图片链接' },
  { key: 'likesCount', header: '贴文点赞量' },
  { key: 'commentsCount', header: '贴文评论量' },
  { key: 'sharesCount', header: '贴文分享量' },
  { key: 'contentText', header: '贴文信息' },
  { key: 'contentTextTranslated', header: '贴文信息翻译' },
  { key: 'ocrText', header: '贴文OCR' },
  { key: 'ocrTextTranslated', header: '贴文OCR文本翻译' },
  { key: 'audioText', header: '贴文音频文本' },
  { key: 'audioTextTranslated', header: '贴文音频文本翻译' },
  { key: 'postType', header: '贴文类型' },
  { key: 'originType', header: '转贴/原创' },
  { key: 'editedStatus', header: '是否为改贴' },
  { key: 'authorId', header: '作者ID' },
];

export const STANDARD_17_PRESET_ID = 'standard-17';

export function buildDefaultPreset(nowMs: number): ExportPreset {
  return {
    id: STANDARD_17_PRESET_ID,
    name: '标准 17 列导出模板',
    isBuiltin: true,
    columns: [...STANDARD_17_COLUMNS],
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function resolveFixedOffsetMsForTimeZone(timeZone: string | undefined): number | null {
  if (!timeZone) return null;
  const norm = timeZone.trim();
  if (
    norm === 'Asia/Shanghai' ||
    norm === 'Asia/Chongqing' ||
    norm === 'Asia/Hong_Kong' ||
    norm === 'UTC+8' ||
    norm === '+08:00'
  ) {
    return 8 * 3_600_000;
  }
  if (norm === 'UTC' || norm === 'Etc/UTC' || norm === 'Z' || norm === '+00:00') {
    return 0;
  }
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(norm);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
  }
  return null;
}

export function parseDateStartMs(
  dateYmd: string | null | undefined,
  timeZone?: string,
): number | null {
  if (!dateYmd) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const tzOffsetMs = resolveFixedOffsetMsForTimeZone(timeZone);
  if (tzOffsetMs !== null) {
    const utcMs = Date.UTC(y, mo, d, 0, 0, 0, 0) - tzOffsetMs;
    return Number.isFinite(utcMs) ? utcMs : null;
  }
  const dt = new Date(y, mo, d, 0, 0, 0, 0);
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null;
}

export function parseDateEndMs(
  dateYmd: string | null | undefined,
  timeZone?: string,
): number | null {
  if (!dateYmd) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const tzOffsetMs = resolveFixedOffsetMsForTimeZone(timeZone);
  if (tzOffsetMs !== null) {
    const utcMs = Date.UTC(y, mo, d, 23, 59, 59, 999) - tzOffsetMs;
    return Number.isFinite(utcMs) ? utcMs : null;
  }
  const dt = new Date(y, mo, d, 23, 59, 59, 999);
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null;
}

export function formatBusinessCalendarYmd(
  epochMs: number,
  timeZone: string = DEFAULT_BUSINESS_TIMEZONE,
): string {
  const tzOffsetMs = resolveFixedOffsetMsForTimeZone(timeZone);
  if (tzOffsetMs !== null) {
    const shifted = new Date(epochMs + tzOffsetMs);
    const y = String(shifted.getUTCFullYear());
    const mo = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${mo}-${day}`;
  }
  return formatLocalYmd(epochMs);
}

export type { UnifiedPostRecord };
