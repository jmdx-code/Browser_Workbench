import { z } from 'zod';
import type {
  PluginBrowserPage,
  PluginBrowserResponseSnapshot,
  PluginBrowserSessionHandle,
  PluginBrowserTabInfo,
  PluginHostSdk,
  PluginProfileSummary,
  PluginSqliteDatabase,
} from '../../../src/shared/plugin-sdk.js';

export type {
  PluginBrowserPage,
  PluginBrowserResponseSnapshot,
  PluginBrowserSessionHandle,
  PluginBrowserTabInfo,
  PluginHostSdk,
  PluginProfileSummary,
  PluginSqliteDatabase,
};

export const ProviderIdSchema = z.enum(['google-translate', 'google-lens']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const OcrResultStatusSchema = z.enum(['OK', 'VERIFICATION_REQUIRED', 'FAILED']);
export type OcrResultStatus = z.infer<typeof OcrResultStatusSchema>;

export const OcrOutcomeKindSchema = z.enum([
  'TEXT_FOUND',
  'NO_TEXT',
  'NOT_READY',
  'IMAGE_LOAD_FAILED',
  'PARSE_FAILED',
  'VERIFICATION_REQUIRED',
  'ENGINE_ERROR',
]);
export type OcrOutcomeKind = z.infer<typeof OcrOutcomeKindSchema>;

export const CacheKindSchema = z.enum(['ocr', 'translate']);
export type CacheKind = z.infer<typeof CacheKindSchema>;

export const OcrImageRequestSchema = z
  .object({
    images: z.array(z.string().min(1).max(20_000_000)).min(1).max(50),
    sourceLang: z.string().min(1).max(24).default('auto'),
    targetLang: z.string().min(1).max(24).default('zh-CN'),
    provider: ProviderIdSchema.optional(),
    profileId: z.string().min(1).max(120).optional(),
    bypassCache: z.boolean().default(false),
    strictLensOnly: z.boolean().optional(),
    fallbackToTranslateOnFailure: z.boolean().optional(),
    skipTranslation: z.boolean().optional(),
  })
  .strict();

export type OcrImageRequest = z.infer<typeof OcrImageRequestSchema>;

export const TranslateTextRequestSchema = z
  .object({
    texts: z.array(z.string().max(100_000)).min(1).max(100),
    sourceLang: z.string().min(1).max(24).default('auto'),
    targetLang: z.string().min(1).max(24).default('zh-CN'),
    provider: ProviderIdSchema.optional(),
    profileId: z.string().min(1).max(120).optional(),
    bypassCache: z.boolean().default(false),
    strictLensOnly: z.boolean().optional(),
    fallbackToTranslateOnFailure: z.boolean().optional(),
  })
  .strict();

export type TranslateTextRequest = z.infer<typeof TranslateTextRequestSchema>;

export const ClearCacheRequestSchema = z
  .object({
    kind: CacheKindSchema.optional(),
  })
  .strict();

export const PluginSettingsPatchSchema = z
  .object({
    provider: ProviderIdSchema.optional(),
    sourceLang: z.string().min(1).max(24).optional(),
    targetLang: z.string().min(1).max(24).optional(),
    profileId: z.string().max(120).nullable().optional(),
  })
  .strict();

export interface PluginSettings {
  readonly provider: ProviderId;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly profileId: string | null;
}

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  provider: 'google-lens',
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  profileId: null,
};

export interface OcrItemResult {
  readonly source: string;
  readonly status: OcrResultStatus;
  readonly outcomeKind?: OcrOutcomeKind;
  readonly ocrText: string;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly provider: ProviderId;
  readonly targetLang: string;
  readonly contentHash: string;
  readonly cached: boolean;
  readonly error?: string;
}

export interface TranslateItemResult {
  readonly sourceText: string;
  readonly status: OcrResultStatus;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly provider: ProviderId;
  readonly targetLang: string;
  readonly contentHash: string;
  readonly cached: boolean;
  readonly error?: string;
}

export interface BatchExecutionResponse<T> {
  readonly status: OcrResultStatus;
  readonly provider: ProviderId;
  readonly profileId: string | null;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly total: number;
  readonly cacheHits: number;
  readonly results: T[];
  readonly error?: string;
}

export interface HistoryEntry {
  readonly cacheKey: string;
  readonly kind: CacheKind;
  readonly contentHash: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly provider: ProviderId;
  readonly sourcePreview: string;
  readonly ocrText: string;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CacheStats {
  readonly totalEntries: number;
  readonly ocrEntries: number;
  readonly translateEntries: number;
  readonly lastUpdatedAt: number | null;
}

export interface VerificationGateMatch {
  readonly blocked: boolean;
  readonly matchedRule: string | null;
  readonly message: string | null;
}
