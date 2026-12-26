import { z } from 'zod';

export const ThinkingLevelSchema = z.enum(['Minimal', 'Low', 'Medium', 'High']);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const FrameClassifierConfigSchema = z
  .object({
    postSheetUrl: z.string().trim().max(1000).default(''),
    postIdCol: z.string().trim().max(20).default('A'),
    publishedAtCol: z.string().trim().max(20).default('C'),
    likesCol: z.string().trim().max(20).default('E'),
    thumbnailCol: z.string().trim().max(20).default('D'),
    framesCol: z.string().trim().max(20).default(''),
    resultTargetCol: z.string().trim().max(20).default(''),
    videoLinkCol: z.string().trim().max(20).default('B'),
    postTypeCol: z.string().trim().max(20).default(''),
    startRow: z.number().int().min(1).default(4),
    endRow: z.number().int().min(0).default(0),
    dateFrom: z.string().trim().max(20).default(''),
    dateTo: z.string().trim().max(20).default(''),
    minLikes: z.number().int().min(0).nullable().default(null),
    maxLikes: z.number().int().min(0).nullable().default(null),
    catalogSheetUrl: z.string().trim().max(1000).default(''),
    catalogRange: z.string().trim().max(40).default('B3:B80'),
    catalogRuleRange: z.string().trim().max(40).default(''),
    studioModelId: z.string().trim().max(120).default('gemini-3.8-flash'),
    skipExisting: z.boolean().default(true),
    aiBatchSize: z.number().int().min(1).max(12).default(8),
    batchVideoFramesOnly: z.boolean().default(true),
    // Advanced settings
    thinkingLevel: ThinkingLevelSchema.default('Low'),
    delaySeconds: z.number().min(0).max(120).default(1),
    maxRetries: z.number().int().min(0).max(5).default(2),
    responseTimeoutSeconds: z.number().int().min(15).max(300).default(120),
    writeBatchSize: z.number().int().min(1).max(50).default(10),
    concurrency: z.number().int().min(0).max(10).default(0),
    allowOverwriteExternalCatalogValues: z.boolean().default(false),
  })
  .strict();

export type FrameClassifierConfig = z.infer<typeof FrameClassifierConfigSchema>;

export const FrameClassifierConfigPatchSchema = z
  .object({
    postSheetUrl: z.string().trim().max(1000).optional(),
    postIdCol: z.string().trim().max(20).optional(),
    publishedAtCol: z.string().trim().max(20).optional(),
    likesCol: z.string().trim().max(20).optional(),
    thumbnailCol: z.string().trim().max(20).optional(),
    framesCol: z.string().trim().max(20).optional(),
    resultTargetCol: z.string().trim().max(20).optional(),
    videoLinkCol: z.string().trim().max(20).optional(),
    postTypeCol: z.string().trim().max(20).optional(),
    startRow: z.number().int().min(1).optional(),
    endRow: z.number().int().min(0).optional(),
    dateFrom: z.string().trim().max(20).optional(),
    dateTo: z.string().trim().max(20).optional(),
    minLikes: z.number().int().min(0).nullable().optional(),
    maxLikes: z.number().int().min(0).nullable().optional(),
    catalogSheetUrl: z.string().trim().max(1000).optional(),
    catalogRange: z.string().trim().max(40).optional(),
    catalogRuleRange: z.string().trim().max(40).optional(),
    studioModelId: z.string().trim().max(120).optional(),
    skipExisting: z.boolean().optional(),
    aiBatchSize: z.number().int().min(1).max(12).optional(),
    batchVideoFramesOnly: z.boolean().optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    delaySeconds: z.number().min(0).max(120).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    responseTimeoutSeconds: z.number().int().min(15).max(300).optional(),
    writeBatchSize: z.number().int().min(1).max(50).optional(),
    concurrency: z.number().int().min(0).max(10).optional(),
    allowOverwriteExternalCatalogValues: z.boolean().optional(),
  })
  .strict();

export type FrameClassifierConfigPatch = z.infer<typeof FrameClassifierConfigPatchSchema>;

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export interface StudioModelOption {
  readonly id: string;
  readonly label: string;
  readonly paid: boolean;
}

export interface PostSheetInspectResult {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly headers: readonly {
    readonly colIndex: number;
    readonly letter: string;
    readonly primary: string;
    readonly secondary: string;
  }[];
}

export interface CatalogCategoryItem {
  readonly name: string;
  readonly description: string;
}

export interface CatalogInspectResult {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly range: string;
  readonly hasDescriptions: boolean;
  readonly categories: readonly string[];
  readonly items: readonly CatalogCategoryItem[];
  readonly ruleRange: string;
  readonly globalRuleText: string;
  readonly totalNonEmpty: number;
  readonly duplicateRemoved: number;
}

export type RowVisualKind =
  'video_frames_with_thumb' | 'video_frames_only' | 'image_only' | 'missing_frame' | 'no_visual';

export interface PlannedClassifyRow {
  readonly rowNumber: number;
  readonly postId: string;
  readonly targetCellA1: string;
  readonly targetColIndex: number;
  readonly visualKind: 'video_frames_with_thumb' | 'video_frames_only' | 'image_only';
  readonly primaryImageUrl: string;
  readonly secondaryImageUrl: string;
  readonly frameCols: number;
  readonly frameMs: readonly number[];
  readonly publishedYmd: string | null;
  readonly likes: number | null;
  readonly baselineTargetFormatted: string;
  readonly baselineTargetFormula: string;
  readonly baselineFramesFormatted: string;
  readonly baselineThumbFormatted: string;
  readonly baselineThumbFormula: string;
}

export interface ClassifySkipDetail {
  readonly rowNumber: number;
  readonly postId: string;
  readonly reasonCode: string;
  readonly reason: string;
}

export interface ClassifyPreflightReport {
  readonly ok: boolean;
  readonly checkedAtMs: number;
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly targetColumnLetter: string;
  readonly catalogCount: number;
  readonly catalogRange: string;
  readonly catalogSheetTitle: string;
  readonly scannedRows: number;
  readonly matchedCount: number;
  readonly skippedCount: number;
  readonly visualBreakdown: Readonly<Record<RowVisualKind, number>>;
  readonly skipBreakdown: Readonly<Record<string, number>>;
  readonly sampleTargets: readonly {
    readonly rowNumber: number;
    readonly postId: string;
    readonly targetCell: string;
    readonly visualKind: string;
  }[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly readyAiStudioCount: number;
  readonly sheetsAuthorized: boolean;
  readonly sheetsEmail: string | null;
  readonly blockedSample: readonly ClassifySkipDetail[];
}

export type ClassifyRunStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'completed' | 'failed';

export interface ClassifyExceptionItem {
  readonly rowNumber: number;
  readonly postId: string;
  readonly stage: string;
  readonly reason: string;
  readonly updatedAtMs: number;
}

export interface ClassifyRunSnapshot {
  readonly status: ClassifyRunStatus;
  readonly runId: string;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly targetColumnLetter: string;
  readonly catalogSheetTitle: string;
  readonly catalogRange: string;
  readonly catalogCount: number;
  readonly modelId: string;
  readonly totalMatched: number;
  readonly completedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly currentRow: number;
  readonly currentStage: string;
  readonly waitingReason: string;
  readonly summary: string;
  readonly lastError: string | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly exceptions: readonly ClassifyExceptionItem[];
  readonly metrics: {
    readonly aiCalls: number;
    readonly imageDownloads: number;
    readonly videoDownloads: number;
    readonly gyazoUploads: number;
    readonly sheetsReads: number;
    readonly sheetsWrites: number;
  };
}
