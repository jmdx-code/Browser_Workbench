import { z } from 'zod';

export const ColabFramesConfigSchema = z
  .object({
    spreadsheetUrl: z.string().trim().max(1000).default(''),
    postIdCol: z.string().trim().max(20).default('A'),
    videoUrlCol: z.string().trim().max(20).default('B'),
    publishedAtCol: z.string().trim().max(20).default('C'),
    likesCol: z.string().trim().max(20).default('E'),
    postTypeCol: z.string().trim().max(20).default(''),
    frameTargetCol: z.string().trim().max(20).default(''),
    startRow: z.number().int().min(1).default(4),
    endRow: z.number().int().min(0).default(0),
    dateFrom: z.string().trim().max(20).default(''),
    dateTo: z.string().trim().max(20).default(''),
    minLikes: z.number().int().min(0).nullable().default(null),
    maxLikes: z.number().int().min(0).nullable().default(null),
    minFrames: z.number().int().min(1).max(12).default(1),
    maxFrames: z.number().int().min(1).max(12).default(12),
    skipExisting: z.boolean().default(true),
    // Advanced settings
    maxDurationSec: z.number().int().min(30).max(7200).default(1800),
    maxRetries: z.number().int().min(0).max(5).default(2),
    writeBatchSize: z.number().int().min(1).max(50).default(10),
    concurrency: z.number().int().min(0).max(10).default(0),
    slotsPerNode: z.number().int().min(1).max(2).default(2),
    tileSide: z.number().int().min(200).max(512).default(384),
    jpegQuality: z.number().int().min(50).max(92).default(82),
  })
  .strict();

export type ColabFramesConfig = z.infer<typeof ColabFramesConfigSchema>;

export const ColabFramesConfigPatchSchema = z
  .object({
    spreadsheetUrl: z.string().trim().max(1000).optional(),
    postIdCol: z.string().trim().max(20).optional(),
    videoUrlCol: z.string().trim().max(20).optional(),
    publishedAtCol: z.string().trim().max(20).optional(),
    likesCol: z.string().trim().max(20).optional(),
    postTypeCol: z.string().trim().max(20).optional(),
    frameTargetCol: z.string().trim().max(20).optional(),
    startRow: z.number().int().min(1).optional(),
    endRow: z.number().int().min(0).optional(),
    dateFrom: z.string().trim().max(20).optional(),
    dateTo: z.string().trim().max(20).optional(),
    minLikes: z.number().int().min(0).nullable().optional(),
    maxLikes: z.number().int().min(0).nullable().optional(),
    minFrames: z.number().int().min(1).max(12).optional(),
    maxFrames: z.number().int().min(1).max(12).optional(),
    skipExisting: z.boolean().optional(),
    maxDurationSec: z.number().int().min(30).max(7200).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    writeBatchSize: z.number().int().min(1).max(50).optional(),
    concurrency: z.number().int().min(0).max(10).optional(),
    slotsPerNode: z.number().int().min(1).max(2).optional(),
    tileSide: z.number().int().min(200).max(512).optional(),
    jpegQuality: z.number().int().min(50).max(92).optional(),
  })
  .strict();

export type ColabFramesConfigPatch = z.infer<typeof ColabFramesConfigPatchSchema>;

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export interface SheetInspectResult {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly matchedBy: 'gid' | 'name' | 'first';
  readonly headers: readonly {
    readonly colIndex: number;
    readonly letter: string;
    readonly primary: string;
    readonly secondary: string;
  }[];
}

export interface PlannedFrameRow {
  readonly rowNumber: number;
  readonly postId: string;
  readonly videoUrl: string;
  readonly sourceHash: string;
  readonly targetCellA1: string;
  readonly targetColIndex: number;
  readonly publishedYmd: string | null;
  readonly likes: number | null;
  readonly baselineTargetFormatted: string;
  readonly baselineTargetFormula: string;
  readonly baselineUrlFormatted: string;
  readonly baselineUrlFormula: string;
  readonly baselineTypeFormatted?: string;
}

export interface FrameSkipDetail {
  readonly rowNumber: number;
  readonly postId: string;
  readonly reasonCode: string;
  readonly reason: string;
}

export interface FramePreflightReport {
  readonly ok: boolean;
  readonly checkedAtMs: number;
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly targetColumnLetter: string;
  readonly scannedRows: number;
  readonly matchedCount: number;
  readonly skippedCount: number;
  readonly skipBreakdown: Readonly<Record<string, number>>;
  readonly sampleTargets: readonly {
    readonly rowNumber: number;
    readonly postId: string;
    readonly targetCell: string;
    readonly publishedYmd: string | null;
    readonly likes: number | null;
  }[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly readyColabCount: number;
  readonly gyazoReady: boolean;
  readonly gyazoTokenCount: number;
  readonly sheetsAuthorized: boolean;
  readonly sheetsEmail: string | null;
  readonly blockedSample: readonly FrameSkipDetail[];
}

export type FrameRunStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'completed' | 'failed';

export interface FrameExceptionItem {
  readonly rowNumber: number;
  readonly postId: string;
  readonly stage: string;
  readonly reason: string;
  readonly updatedAtMs: number;
}

export interface FrameRunSnapshot {
  readonly status: FrameRunStatus;
  readonly runId: string;
  readonly sheetTitle: string;
  readonly timeZone: string;
  readonly targetColumnLetter: string;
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
  readonly exceptions: readonly FrameExceptionItem[];
  readonly metrics: {
    readonly colabCalls: number;
    readonly gyazoUploads: number;
    readonly gyazoReused: number;
    readonly sheetsReads: number;
    readonly sheetsWrites: number;
  };
}

export interface UploadReceipt {
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly postId: string;
  readonly sourceHash: string;
  readonly gyazoUrl: string;
  readonly cols: number;
  readonly ms: readonly number[];
  readonly cellJson: string;
  readonly createdAtMs: number;
}
