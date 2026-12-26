import { z } from 'zod';

export const ThinkingLevelSchema = z.enum(['Minimal', 'Low', 'Medium', 'High']);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const StudioModelOptionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    paid: z.boolean().default(false),
  })
  .strict();
export type StudioModelOption = z.infer<typeof StudioModelOptionSchema>;

export const SharedStudioSettingsSchema = z
  .object({
    studioModelId: z.string().trim().min(1).max(120).default('gemini-3.8-flash'),
    thinkingLevel: ThinkingLevelSchema.default('Low'),
    delaySeconds: z.number().min(0).max(120).default(1),
    maxRetries: z.number().int().min(1).max(10).default(3),
    responseTimeoutSeconds: z.number().int().min(15).max(600).default(120),
    defaultProfileIds: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();
export type SharedStudioSettings = z.infer<typeof SharedStudioSettingsSchema>;

export const SharedStudioSettingsPatchSchema = z
  .object({
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    delaySeconds: z.number().min(0).max(120).optional(),
    maxRetries: z.number().int().min(1).max(10).optional(),
    responseTimeoutSeconds: z.number().int().min(15).max(600).optional(),
    defaultProfileIds: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();
export type SharedStudioSettingsPatch = z.infer<typeof SharedStudioSettingsPatchSchema>;

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export const OrganizerJobRequestSchema = z
  .object({
    spreadsheetUrl: z.string().trim().min(1).max(1000),
    startRow: z.number().int().min(1).default(2),
    endRow: z.number().int().min(0).default(0),
    skipDoneRows: z.boolean().default(true),
    aiBatchSize: z.number().int().min(1).max(50).default(15),
    maxBatchCharacters: z.number().int().min(500).max(200_000).default(40_000),
    batchWriteSize: z.number().int().min(1).max(200).default(10),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    delaySeconds: z.number().min(0).max(120).optional(),
  })
  .strict();
export type OrganizerJobRequest = z.infer<typeof OrganizerJobRequestSchema>;

export const ClassifierJobRequestSchema = z
  .object({
    contentSpreadsheetUrl: z.string().trim().min(1).max(1000),
    categorySpreadsheetUrl: z.string().trim().min(1).max(1000),
    startRow: z.number().int().min(1).default(3),
    endRow: z.number().int().min(0).default(0),
    sourceColumn: z.string().trim().min(1).max(6).default('T'),
    targetColumn: z.string().trim().min(1).max(6).default('U'),
    aiBatchSize: z.number().int().min(1).max(50).default(20),
    maxBatchCharacters: z.number().int().min(500).max(200_000).default(12_000),
    batchWriteSize: z.number().int().min(1).max(200).default(50),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    delaySeconds: z.number().min(0).max(120).optional(),
  })
  .strict();
export type ClassifierJobRequest = z.infer<typeof ClassifierJobRequestSchema>;

export const RowInputSchema = z
  .object({
    postInfo: z.string().default(''),
    postInfoZh: z.string().default(''),
    ocr: z.string().default(''),
    ocrZh: z.string().default(''),
    audio: z.string().default(''),
    audioZh: z.string().default(''),
    postType: z.string().default(''),
  })
  .strict();
export type RowInput = z.infer<typeof RowInputSchema>;

export const PromptRowSchema = z
  .object({
    rowNumber: z.number().int().min(1),
    input: RowInputSchema,
  })
  .strict();
export type PromptRow = z.infer<typeof PromptRowSchema>;

export const DirectOrganizeRequestSchema = z
  .object({
    rows: z.array(PromptRowSchema).min(1).max(100),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
  })
  .strict();
export type DirectOrganizeRequest = z.infer<typeof DirectOrganizeRequestSchema>;

export const ClassificationItemSchema = z
  .object({
    row: z.number().int().min(1),
    text: z.string(),
  })
  .strict();
export type ClassificationItem = z.infer<typeof ClassificationItemSchema>;

export const ClassificationExampleSchema = z
  .object({
    text: z.string(),
    category: z.string(),
  })
  .strict();
export type ClassificationExample = z.infer<typeof ClassificationExampleSchema>;

export const DirectClassifyRequestSchema = z
  .object({
    items: z.array(ClassificationItemSchema).min(1).max(100),
    categories: z.array(z.string().trim().min(1)).min(1),
    examples: z.array(ClassificationExampleSchema).default([]),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
  })
  .strict();
export type DirectClassifyRequest = z.infer<typeof DirectClassifyRequestSchema>;

export const TestPromptRequestSchema = z
  .object({
    mode: z.enum(['organize', 'classify']).default('organize'),
    profileId: z.string().trim().min(1).optional(),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    rows: z.array(PromptRowSchema).optional(),
    items: z.array(ClassificationItemSchema).optional(),
    categories: z.array(z.string().trim().min(1)).optional(),
    examples: z.array(ClassificationExampleSchema).optional(),
  })
  .strict();
export type TestPromptRequest = z.infer<typeof TestPromptRequestSchema>;

export type StudioJobKind = 'organize' | 'classify';
export type StudioJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'verification_required'
  | 'login_required'
  | 'quota_exceeded';

export interface StudioJobRecord {
  readonly id: string;
  readonly kind: StudioJobKind;
  readonly status: StudioJobStatus;
  readonly config: OrganizerJobRequest | ClassifierJobRequest;
  readonly sheetTitle: string;
  readonly totalRows: number;
  readonly currentRow: number;
  readonly processedRows: number;
  readonly skippedRows: number;
  readonly failedRows: number;
  readonly message: string;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface StudioJobLogRecord {
  readonly id: number;
  readonly jobId: string;
  readonly level: 'INFO' | 'WARN' | 'ERROR';
  readonly message: string;
  readonly createdAtMs: number;
}

export interface StudioJobRowRecord {
  readonly jobId: string;
  readonly rowNumber: number;
  readonly kind: StudioJobKind;
  readonly status: 'done' | 'failed';
  readonly inputPreview: string;
  readonly outputPrimary: string;
  readonly outputSecondary: string;
  readonly errorMessage: string;
  readonly updatedAtMs: number;
}

export interface StudioRowStats {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
}

export interface StudioOnlineSummary {
  readonly totalProfiles: number;
  readonly onlineProfiles: number;
  readonly tabWorkerCapableProfiles: number;
  readonly serviceReadyProfiles: number;
}

export interface StudioRunningState {
  readonly active: boolean;
  readonly activeJobIds: readonly string[];
  readonly activeProfiles: readonly string[];
}

export function normalizeColumnName(value: string): string {
  const column = value.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(column)) {
    throw Error(`无效的表格列名：${value || '（空）'}`);
  }
  return column;
}

/** 0-based column index compatible with host.googleSheets.batchUpdateCells (`A` -> 0, `T` -> 19). */
export function columnNameToZeroIndex(value: string): number {
  const column = normalizeColumnName(value);
  let oneBased = 0;
  for (let i = 0; i < column.length; i++) {
    oneBased = oneBased * 26 + column.charCodeAt(i) - 64;
  }
  return oneBased - 1;
}

export function zeroIndexToColumnName(zeroIndex: number): string {
  if (!Number.isInteger(zeroIndex) || zeroIndex < 0) {
    throw Error(`无效的表格列索引：${zeroIndex}`);
  }
  let n = zeroIndex + 1;
  let col = '';
  while (n > 0) {
    n -= 1;
    col = String.fromCharCode(65 + (n % 26)) + col;
    n = Math.floor(n / 26);
  }
  return col;
}

export { parseSpreadsheetGid } from '../../_shared/sheets-kit.js';
