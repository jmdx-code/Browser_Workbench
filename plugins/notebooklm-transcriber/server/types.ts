import { z } from 'zod';
import { isValidDirectMediaHintUrl } from './direct-stream-helpers.js';
export { isNotebookLandingUrl } from '../browser/_common.js';

export const DownloadEngineModeSchema = z.enum(['auto', 'colab', 'local']);
export type DownloadEngineMode = z.infer<typeof DownloadEngineModeSchema>;

export const DEFAULT_MAX_AUDIO_DURATION_SEC = 900;
export const DEFAULT_MAX_AUDIO_BYTES = 30 * 1024 * 1024;

export function isAudioTooLongErrorMessage(msg: string): boolean {
  return msg.includes('AUDIO_TOO_LONG') || msg.includes('AUDIO_TOO_LARGE');
}

export const TranscodeModeSchema = z.enum(['audio-only', 'compact-480p']);
export type TranscodeMode = z.infer<typeof TranscodeModeSchema>;

export const TranslateProviderSchema = z.enum(['notebooklm', 'google']);
export type TranslateProvider = z.infer<typeof TranslateProviderSchema>;

export const WorkspaceRowPhaseSchema = z.enum(['pending', 'working', 'done', 'failed']);
export type WorkspaceRowPhase = z.infer<typeof WorkspaceRowPhaseSchema>;

export const DEFAULT_TRANSLATION_PROMPT = [
  '请将下面指定来源的完整语音转录内容忠实翻译为目标语言，保留原有段落结构与讲话人意图，不要总结或删减，仅输出译文内容本身。',
].join('\n');

export const NotebookLmSettingsSchema = z
  .object({
    profileIds: z.array(z.string().trim().min(1)).default([]),
    notebookUrls: z.array(z.string().trim().min(1)).default([]),
    colabProfileId: z.string().trim().default(''),
    selectedNotebookKeys: z.array(z.string().trim().min(1)).default([]),
    notebookSelectionExplicit: z.boolean().default(false),
    enabledColabProfileIds: z.array(z.string().trim().min(1)).default([]),
    enableLocalYtDlp: z.boolean().default(true),
    translationBatchSize: z.number().int().min(1).max(20).default(5),
    autoRegisterSheet: z.boolean().default(false),
    downloadEngine: DownloadEngineModeSchema.default('auto'),
    transcodeMode: TranscodeModeSchema.default('audio-only'),
    enableTranslation: z.boolean().default(true),
    translateProvider: TranslateProviderSchema.default('notebooklm'),
    targetLang: z.string().trim().min(2).max(32).default('简体中文'),
    autoDeleteSource: z.boolean().default(true),
    batchCooldownSeconds: z.number().int().min(0).max(300).default(5),
    sourcePollTimeoutMs: z.number().int().min(15_000).max(600_000).default(180_000),
    maxSourcesPerNotebook: z.number().int().min(1).max(50).default(48),
    maxLocalConcurrentDownloads: z.number().int().min(1).max(6).default(3),
    customPrompt: z.string().max(4000).default(DEFAULT_TRANSLATION_PROMPT),
    sheetUrl: z.string().trim().max(1000).default(''),
    sheetTab: z.string().trim().max(120).default(''),
    idHeader: z.string().trim().max(80).default('贴文ID'),
    lookupHeader: z.string().trim().max(80).default('贴文链接'),
    transcriptHeader: z.string().trim().max(80).default('贴文音频文本'),
    translationHeader: z.string().trim().max(80).default('贴文音频文本翻译'),
  })
  .strip();

export type NotebookLmSettings = z.infer<typeof NotebookLmSettingsSchema>;

export const NotebookLmSettingsPatchSchema = z
  .object({
    profileIds: z.array(z.string().trim().min(1)).optional(),
    notebookUrls: z.array(z.string().trim().min(1)).optional(),
    colabProfileId: z.string().trim().optional(),
    selectedNotebookKeys: z.array(z.string().trim().min(1)).optional(),
    notebookSelectionExplicit: z.boolean().optional(),
    enabledColabProfileIds: z.array(z.string().trim().min(1)).optional(),
    enableLocalYtDlp: z.boolean().optional(),
    translationBatchSize: z.number().int().min(1).max(20).optional(),
    autoRegisterSheet: z.boolean().optional(),
    downloadEngine: DownloadEngineModeSchema.optional(),
    transcodeMode: TranscodeModeSchema.optional(),
    enableTranslation: z.boolean().optional(),
    translateProvider: TranslateProviderSchema.optional(),
    targetLang: z.string().trim().min(2).max(32).optional(),
    autoDeleteSource: z.boolean().optional(),
    batchCooldownSeconds: z.number().int().min(0).max(300).optional(),
    sourcePollTimeoutMs: z.number().int().min(15_000).max(600_000).optional(),
    maxSourcesPerNotebook: z.number().int().min(1).max(50).optional(),
    maxLocalConcurrentDownloads: z.number().int().min(1).max(6).optional(),
    customPrompt: z.string().max(4000).optional(),
    sheetUrl: z.string().trim().max(1000).optional(),
    sheetTab: z.string().trim().max(120).optional(),
    idHeader: z.string().trim().max(80).optional(),
    lookupHeader: z.string().trim().max(80).optional(),
    transcriptHeader: z.string().trim().max(80).optional(),
    translationHeader: z.string().trim().max(80).optional(),
  })
  .strict();

export type NotebookLmSettingsPatch = z.infer<typeof NotebookLmSettingsPatchSchema>;

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

export function mergeNotebookLmSettings(
  current: NotebookLmSettings,
  patch: NotebookLmSettingsPatch,
): NotebookLmSettings {
  const cleanPatch = stripUndefined(patch);
  return NotebookLmSettingsSchema.parse({
    ...current,
    ...cleanPatch,
  });
}

export const TranscriptTaskItemSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    rowNumber: z.number().int().min(1).optional(),
    postUrl: z.string().trim().default(''),
    videoUrl: z.string().trim().default(''),
    mediaHintUrl: z
      .string()
      .trim()
      .max(2048)
      .refine((v) => v === '' || isValidDirectMediaHintUrl(v), {
        message: 'INVALID_MEDIA_HINT_URL: mediaHintUrl 必须为合法的 https Facebook CDN 链接',
      })
      .optional(),
    authorName: z.string().trim().default(''),
    fileName: z.string().trim().default(''),
    notebookId: z.string().trim().default(''),
  })
  .strict();

export type TranscriptTaskItemInput = z.infer<typeof TranscriptTaskItemSchema>;

export const StartTranscribeJobInputSchema = z
  .object({
    title: z.string().trim().max(160).optional(),
    profileIds: z.array(z.string().trim().min(1)).optional(),
    notebookUrls: z.array(z.string().trim().min(1)).optional(),
    items: z.array(TranscriptTaskItemSchema).default([]),
    loadFromSheet: z.boolean().default(false),
    writeToSheet: z.boolean().default(false),
    downloadEngine: DownloadEngineModeSchema.optional(),
    transcodeMode: TranscodeModeSchema.optional(),
    enableTranslation: z.boolean().optional(),
    translateProvider: TranslateProviderSchema.optional(),
    targetLang: z.string().trim().min(2).max(32).optional(),
    autoDeleteSource: z.boolean().optional(),
    maxAudioDurationSec: z.number().int().min(30).max(14_400).optional(),
    maxAudioBytes: z
      .number()
      .int()
      .min(1_048_576)
      .max(200 * 1024 * 1024)
      .optional(),
    streamBatchId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type StartTranscribeJobInput = z.infer<typeof StartTranscribeJobInputSchema>;

export const DirectTranscribeBatchItemSchema = z
  .object({
    postUrl: z.string().trim().min(1).max(2000),
    mediaUrl: z.string().trim().max(2000).nullable().optional(),
    mediaHintUrl: z
      .string()
      .trim()
      .max(2048)
      .refine((v) => v === '' || isValidDirectMediaHintUrl(v), {
        message: 'INVALID_MEDIA_HINT_URL: mediaHintUrl 必须为合法的 https Facebook CDN 链接',
      })
      .nullable()
      .optional(),
    videoTitle: z.string().trim().max(300).optional(),
    authorName: z.string().trim().max(200).optional(),
  })
  .strict();

export const DirectTranscribeCapabilityInputSchema = z
  .object({
    postUrl: z.string().trim().min(1).max(2000).optional(),
    mediaUrl: z.string().trim().max(2000).nullable().optional(),
    mediaHintUrl: z
      .string()
      .trim()
      .max(2048)
      .refine((v) => v === '' || isValidDirectMediaHintUrl(v), {
        message: 'INVALID_MEDIA_HINT_URL: mediaHintUrl 必须为合法的 https Facebook CDN 链接',
      })
      .nullable()
      .optional(),
    videoTitle: z.string().trim().max(300).optional(),
    authorName: z.string().trim().max(200).optional(),
    items: z.array(DirectTranscribeBatchItemSchema).min(1).max(50).optional(),
    profileId: z.string().trim().min(1).optional(),
    notebookUrl: z.string().trim().min(1).optional(),
    downloadEngine: DownloadEngineModeSchema.optional(),
    enableTranslation: z.boolean().optional(),
    translateProvider: TranslateProviderSchema.optional(),
    targetLang: z.string().trim().min(2).max(32).optional(),
    autoDeleteSource: z.boolean().optional(),
    maxAudioDurationSec: z.number().int().min(30).max(14_400).optional(),
    maxAudioBytes: z
      .number()
      .int()
      .min(1_048_576)
      .max(200 * 1024 * 1024)
      .optional(),
    streamBatchId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const PollDirectStreamCapabilityInputSchema = z
  .object({
    streamBatchId: z.string().trim().min(1).max(120),
    afterSeq: z.number().int().min(0).default(0),
  })
  .strict();

export const WorkspaceRowUpsertItemSchema = z
  .object({
    rowId: z.string().trim().min(1).max(80),
    displayId: z.string().max(300).optional(),
    url: z.string().max(2000).optional(),
    provider: z
      .enum(['drive', 'facebook', 'instagram', 'tiktok', 'youtube', 'existing', ''])
      .optional(),
    transcript: z.string().optional(),
    translation: z.string().optional(),
    phase: WorkspaceRowPhaseSchema.optional(),
    translationPhase: WorkspaceRowPhaseSchema.optional(),
    error: z.string().optional(),
    locked: z.boolean().optional(),
    sortOrder: z.number().int().nonnegative().optional(),
  })
  .strict();

export const RowsUpsertRequestSchema = z
  .object({
    rows: z.array(WorkspaceRowUpsertItemSchema).min(1).max(500),
  })
  .strict();

export const RowsDeleteRequestSchema = z
  .object({
    clearAll: z.boolean().optional(),
    succeededOnly: z.boolean().optional(),
    rowIds: z.array(z.string().trim().min(1)).max(500).optional(),
  })
  .strict();

export const NotebookCarrierTargetSchema = z
  .object({
    profileId: z.string().trim().min(1),
    notebookId: z.string().trim().min(1),
    tabId: z.number().int().nonnegative().optional(),
  })
  .strict();

export const WorkspaceRunRequestSchema = z
  .object({
    rowIds: z.array(z.string().trim().min(1)).max(500).optional(),
    notebookTargets: z.array(NotebookCarrierTargetSchema).min(1).max(50),
    enabledColabProfileIds: z.array(z.string().trim().min(1)).max(20).optional(),
    enableLocalYtDlp: z.boolean().optional(),
    enableTranslation: z.boolean().optional(),
    translateProvider: TranslateProviderSchema.optional(),
    targetLang: z.string().trim().min(2).max(32).optional(),
    autoDeleteSource: z.boolean().optional(),
    autoRegisterSheet: z.boolean().optional(),
    databaseUrl: z.string().trim().max(1000).optional(),
    sheetTab: z.string().trim().max(120).optional(),
    idHeader: z.string().trim().max(80).optional(),
    lookupHeader: z.string().trim().max(80).optional(),
    transcriptHeader: z.string().trim().max(80).optional(),
    translationHeader: z.string().trim().max(80).optional(),
    translationBatchSize: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export type WorkspaceRunRequest = z.infer<typeof WorkspaceRunRequestSchema>;

export const RegisterSheetsRequestSchema = z
  .object({
    databaseUrl: z.string().trim().min(1).max(1000),
    rowIds: z.array(z.string().trim().min(1)).max(500).optional(),
    sheetTab: z.string().trim().max(120).optional(),
    idHeader: z.string().trim().max(80).optional(),
    lookupHeader: z.string().trim().max(80).optional(),
    transcriptHeader: z.string().trim().max(80).optional(),
    translationHeader: z.string().trim().max(80).optional(),
  })
  .strict();

export const InspectSheetsRequestSchema = z
  .object({
    databaseUrl: z.string().trim().min(1).max(1000),
    sheetTab: z.string().trim().max(120).optional(),
  })
  .strict();

export const EnsureNotebookReadyRequestSchema = z
  .object({
    profileId: z.string().trim().min(1),
    notebookId: z.string().trim().optional(),
  })
  .strict();

export const NotebookActionRequestSchema = z
  .object({
    profileId: z.string().trim().min(1),
    notebookId: z.string().trim().min(1),
  })
  .strict();

export interface WorkspaceRowRecord {
  rowId: string;
  displayId: string;
  url: string;
  provider: 'drive' | 'facebook' | 'instagram' | 'tiktok' | 'youtube' | 'existing' | '';
  sourceId: string;
  notebookId: string;
  profileId: string;
  engineUsed: 'colab' | 'local' | 'youtube-direct' | '';
  transcript: string;
  translation: string;
  phase: WorkspaceRowPhase;
  translationPhase: WorkspaceRowPhase;
  error: string;
  registeredKey: string;
  locked: boolean;
  sortOrder: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type NotebookCarrierStatus =
  | 'ready'
  | 'home'
  | 'unprepared'
  | 'preparing'
  | 'login_required'
  | 'verification_required'
  | 'error';

export interface DiscoveredNotebookCarrier {
  key: string;
  profileId: string;
  displayName: string;
  notebookId: string;
  notebookUrl: string;
  tabId: number;
  tabTitle: string;
  googleEmail: string;
  online: boolean;
  status?: NotebookCarrierStatus;
  sourceCount?: number;
  maxSources?: number;
  lastError?: string;
  verified?: boolean;
}

export interface WorkspacePipelineNotebookCounter {
  notebookId: string;
  profileId: string;
  displayName: string;
  sourceCount: number;
  maxSources: number;
  uploading: number;
  transcribing: number;
  translating: number;
  full: boolean;
}

export interface WorkspacePipelineStatus {
  active: boolean;
  totalRows: number;
  downloading: number;
  downloadedBuffer: number;
  uploading: number;
  transcribing: number;
  translating: number;
  completedRows: number;
  failedRows: number;
  waitingForQuota: boolean;
  backpressureReason?: string;
  notebooks: WorkspacePipelineNotebookCounter[];
}

export interface AccountPoolEntry {
  profileId: string;
  displayName: string;
  googleEmail: string;
  online: boolean;
  readyForTasks: boolean;
  colab: ColabRuntimeState;
}

export interface TranscriptTaskResult {
  itemId: string;
  rowNumber?: number;
  postUrl: string;
  videoUrl: string;
  sourceId?: string;
  notebookId: string;
  engineUsed: 'colab' | 'local' | 'youtube-direct';
  transcript: string;
  translation: string;
  status: 'completed' | 'failed' | 'skipped';
  error?: string;
  sheetSynced: boolean;
}

export interface NotebookLmJobRecord {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped';
  downloadEngine: DownloadEngineMode;
  transcodeMode: TranscodeMode;
  enableTranslation: boolean;
  targetLang: string;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  writeToSheet: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  results: TranscriptTaskResult[];
}

export interface NotebookLmLogRecord {
  id: number;
  jobId: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  createdAt: string;
}

export interface ColabRuntimeState {
  status: 'idle' | 'starting' | 'ready' | 'error' | 'stopped';
  profileId: string;
  tabId: number | null;
  tabUrl: string;
  bridgeUrl: string;
  bridgeToken: string;
  tunnelType: 'cloudflared' | 'localtunnel' | 'direct' | 'native-callback' | 'none';
  lastHeartbeatAt?: string;
  lastError?: string;
  keepTabAlive: boolean;
  activeUploads?: number;
  googleEmail?: string;
}

export interface LocalMediaToolchainState {
  ytDlpPath: string;
  ytDlpAvailable: boolean;
  ffmpegPath: string;
  ffmpegAvailable: boolean;
  ffprobePath: string;
  tempDir: string;
}

export const NOTEBOOK_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

export function parseNotebookId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }
  if (NOTEBOOK_ID_REGEX.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const match = parsed.pathname.match(/\/notebook\/([a-zA-Z0-9_-]+)/);
    if (match && match[1] && NOTEBOOK_ID_REGEX.test(match[1])) {
      return match[1];
    }
  } catch {
    const fallbackMatch = trimmed.match(/notebook\/([a-zA-Z0-9_-]+)/);
    if (fallbackMatch && fallbackMatch[1] && NOTEBOOK_ID_REGEX.test(fallbackMatch[1])) {
      return fallbackMatch[1];
    }
  }
  return null;
}

export function isNotebookLmUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'notebook.google.com' || host === 'notebooklm.google.com';
  } catch {
    return false;
  }
}

export function buildNotebookUrl(
  notebookId: string,
  origin = 'https://notebooklm.google.com',
): string {
  const cleanOrigin = origin.replace(/\/+$/, '') || 'https://notebooklm.google.com';
  return `${cleanOrigin}/notebook/${notebookId}`;
}

export function normalizeNotebookIds(urlsOrIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of urlsOrIds) {
    const id = parseNotebookId(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function normalizeMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }
  if (/^([a-z0-9-]+\.)+[a-z]{2,}(\/|$|\?|#)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function detectMediaProviderFromUrl(
  rawUrl: string,
): 'drive' | 'facebook' | 'instagram' | 'tiktok' | 'youtube' | '' {
  const normalized = normalizeMediaUrl(rawUrl);
  const lower = normalized.trim().toLowerCase();
  if (!lower) return '';
  if (lower.includes('drive.google.com') || lower.includes('docs.google.com')) return 'drive';
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook';
  if (lower.includes('instagram.com')) return 'instagram';
  if (lower.includes('tiktok.com')) return 'tiktok';
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube';
  return '';
}

export function parseTsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i] ?? '';
    if (c === '"' && (quoted || !cell)) {
      if (quoted && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (c === '\t' || c === '\n')) {
      row.push(cell);
      cell = '';
      if (c === '\n') {
        rows.push(row);
        row = [];
      }
    } else {
      cell += c;
    }
  }
  if (cell || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function serializeTsvRows(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const safe =
            /^[\s\u0000-\u001f]*[=+\-@]/.test(cell) || /^[\t\r\n]/.test(cell) ? `'${cell}` : cell;
          return /[\t\r\n"]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
        })
        .join('\t'),
    )
    .join('\n');
}

export function sanitizeFileName(raw: string, ext = '.m4a'): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
  const base = cleaned || `media_${Date.now()}`;
  const lower = base.toLowerCase();
  if (
    lower.endsWith('.mp4') ||
    lower.endsWith('.m4a') ||
    lower.endsWith('.mp3') ||
    lower.endsWith('.webm') ||
    lower.endsWith('.wav') ||
    lower.endsWith('.ogg')
  ) {
    return base;
  }
  return `${base}${ext}`;
}

export function extractPostLookupKey(rawUrl: string): string {
  const trimmed = normalizeMediaUrl(rawUrl);
  if (!trimmed) {
    return '';
  }
  const fbMatch = trimmed.match(
    /facebook\.com\/(?:[^/]+\/posts\/|reel\/|watch\/\?v=|videos\/)([0-9A-Za-z_-]+)/i,
  );
  if (fbMatch && fbMatch[1]) {
    return `fb:${fbMatch[1]}`;
  }
  const igMatch = trimmed.match(/instagram\.com\/(?:p|reel|reels|tv)\/([0-9A-Za-z_-]+)/i);
  if (igMatch && igMatch[1]) {
    return `ig:${igMatch[1]}`;
  }
  const ytMatch = trimmed.match(
    /(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)([0-9A-Za-z_-]{6,})/i,
  );
  if (ytMatch && ytMatch[1]) {
    return `yt:${ytMatch[1]}`;
  }
  const ttMatch = trimmed.match(/tiktok\.com\/@[^/]+\/video\/([0-9]+)/i);
  if (ttMatch && ttMatch[1]) {
    return `tt:${ttMatch[1]}`;
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

const GENERIC_MEDIA_BASENAME_RE = /^(?:media|video|audio|download|drive_[a-zA-Z0-9_-]{10,})$/i;

export function stripMediaExtension(rawFileName: string): string {
  const trimmed = rawFileName.trim();
  if (!trimmed) return '';
  const baseName = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return baseName.replace(/\.[a-z0-9]{1,10}$/i, '').trim();
}

export function extractAutoDisplayIdFromUrl(rawUrl: string): string {
  const trimmed = normalizeMediaUrl(rawUrl);
  if (!trimmed) return '';

  const fbReelOrVideo = trimmed.match(
    /facebook\.com\/(?:[^/]+\/(?:posts|videos)\/|reel\/|videos\/|watch\/\?(?:[^#]*&)?v=|share\/[rvp]\/)([0-9A-Za-z._-]+)/i,
  );
  if (fbReelOrVideo?.[1]) return fbReelOrVideo[1];

  const fbPermalink = trimmed.match(
    /facebook\.com\/permalink\.php\?(?:[^#]*&)?story_fbid=([0-9A-Za-z_-]+)/i,
  );
  if (fbPermalink?.[1]) return fbPermalink[1];

  const fbWatch = trimmed.match(/fb\.watch\/([0-9A-Za-z_-]+)/i);
  if (fbWatch?.[1]) return fbWatch[1];

  const igMatch = trimmed.match(/instagram\.com\/(?:p|reel|reels|tv)\/([0-9A-Za-z_-]+)/i);
  if (igMatch?.[1]) return igMatch[1];

  const ytMatch = trimmed.match(
    /(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([0-9A-Za-z_-]{6,})/i,
  );
  if (ytMatch?.[1]) return ytMatch[1];

  const ttMatch = trimmed.match(/tiktok\.com\/@[^/]+\/(?:video|photo)\/([0-9]+)/i);
  if (ttMatch?.[1]) return ttMatch[1];

  const ttShort = trimmed.match(/(?:(?:vm|vt)\.tiktok\.com|tiktok\.com\/t)\/([0-9A-Za-z_-]+)/i);
  if (ttShort?.[1]) return ttShort[1];

  const driveMatch =
    trimmed.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/) ??
    trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (driveMatch?.[1]) return driveMatch[1];

  return '';
}

export function deriveAutoDisplayId(params: {
  url: string;
  fileName?: string;
  videoId?: string;
  maxLength?: number;
}): string {
  const limit = Math.max(1, params.maxLength ?? 300);
  const provider = detectMediaProviderFromUrl(params.url);
  const cleanFileName = stripMediaExtension(params.fileName ?? '');
  const nonGenericFileName =
    cleanFileName && !GENERIC_MEDIA_BASENAME_RE.test(cleanFileName) ? cleanFileName : '';
  const cleanVideoId = (params.videoId ?? '').trim();
  const parsedUrlId = extractAutoDisplayIdFromUrl(params.url);

  const chosen =
    provider === 'drive'
      ? nonGenericFileName || parsedUrlId
      : cleanVideoId || parsedUrlId || nonGenericFileName;

  return chosen.trim().slice(0, limit);
}

const GOOGLE_LANG_ALIAS_MAP: Readonly<Record<string, string>> = {
  简体中文: 'zh-CN',
  中文: 'zh-CN',
  '中文(简体)': 'zh-CN',
  '中文（简体）': 'zh-CN',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  zh_cn: 'zh-CN',
  'zh-hans': 'zh-CN',
  繁体中文: 'zh-TW',
  繁體中文: 'zh-TW',
  '中文(繁体)': 'zh-TW',
  '中文（繁体）': 'zh-TW',
  'zh-tw': 'zh-TW',
  zh_tw: 'zh-TW',
  'zh-hant': 'zh-TW',
  english: 'en',
  英文: 'en',
  英语: 'en',
  en: 'en',
  burmese: 'my',
  myanmar: 'my',
  缅甸语: 'my',
  缅文: 'my',
  my: 'my',
  japanese: 'ja',
  日文: 'ja',
  日语: 'ja',
  ja: 'ja',
  korean: 'ko',
  韩文: 'ko',
  韩语: 'ko',
  ko: 'ko',
  thai: 'th',
  泰文: 'th',
  泰语: 'th',
  th: 'th',
  vietnamese: 'vi',
  越文: 'vi',
  越南语: 'vi',
  vi: 'vi',
  indonesian: 'id',
  印尼语: 'id',
  id: 'id',
  malay: 'ms',
  马来语: 'ms',
  ms: 'ms',
};

export function mapTargetLangToGoogleCode(targetLang: string): string {
  const trimmed = targetLang.trim();
  if (!trimmed) return 'zh-CN';
  const mapped = GOOGLE_LANG_ALIAS_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/i.test(trimmed)) {
    return trimmed;
  }
  return 'zh-CN';
}

function splitOversizedSegment(
  segment: string,
  maxChars: number,
): Array<{ text: string; joinerAfter: string }> {
  const pieces: Array<{ text: string; joinerAfter: string }> = [];
  let remaining = segment;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars);
    let cutAt = -1;
    for (let i = slice.length - 1; i >= Math.floor(maxChars * 0.5); i -= 1) {
      const ch = slice[i] ?? '';
      if (ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '!' || ch === '?') {
        cutAt = i + 1;
        break;
      }
    }
    if (cutAt <= 0) {
      const spaceIdx = slice.lastIndexOf(' ');
      if (spaceIdx >= Math.floor(maxChars * 0.5)) {
        cutAt = spaceIdx;
      }
    }
    if (cutAt <= 0) {
      cutAt = maxChars;
    }
    const head = remaining.slice(0, cutAt).trimEnd();
    const tail = remaining.slice(cutAt);
    const hadLeadingSpace = /^\s+/.test(tail);
    const cleanTail = tail.trimStart();
    if (head) {
      pieces.push({
        text: head,
        joinerAfter: hadLeadingSpace ? ' ' : '',
      });
    }
    remaining = cleanTail;
  }
  if (remaining.length > 0) {
    pieces.push({ text: remaining, joinerAfter: '' });
  }
  return pieces;
}

export function splitTextForGoogleTranslate(
  text: string,
  maxChunkChars = 3800,
): { chunks: string[]; joiners: string[] } {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return { chunks: [], joiners: [] };
  if (normalized.length <= maxChunkChars) {
    return { chunks: [normalized], joiners: [] };
  }

  const tokens: Array<{ text: string; sepAfter: string }> = [];
  const paragraphs = normalized.split(/\n{2,}/);
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx] ?? '';
    const paraSep = pIdx < paragraphs.length - 1 ? '\n\n' : '';
    if (para.length <= maxChunkChars) {
      tokens.push({ text: para, sepAfter: paraSep });
      continue;
    }
    const lines = para.split('\n');
    for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
      const line = lines[lIdx] ?? '';
      const lineSep = lIdx < lines.length - 1 ? '\n' : paraSep;
      if (line.length <= maxChunkChars) {
        tokens.push({ text: line, sepAfter: lineSep });
      } else {
        const subParts = splitOversizedSegment(line, maxChunkChars);
        for (let sIdx = 0; sIdx < subParts.length; sIdx += 1) {
          const part = subParts[sIdx];
          if (!part) continue;
          tokens.push({
            text: part.text,
            sepAfter: sIdx < subParts.length - 1 ? part.joinerAfter : lineSep,
          });
        }
      }
    }
  }

  const chunks: string[] = [];
  const joiners: string[] = [];
  let current = '';
  let pendingSep = '';

  for (const tok of tokens) {
    if (!current) {
      current = tok.text;
      pendingSep = tok.sepAfter;
      continue;
    }
    const candidateLen = current.length + pendingSep.length + tok.text.length;
    if (candidateLen <= maxChunkChars) {
      current = `${current}${pendingSep}${tok.text}`;
      pendingSep = tok.sepAfter;
    } else {
      chunks.push(current);
      joiners.push(pendingSep);
      current = tok.text;
      pendingSep = tok.sepAfter;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return { chunks, joiners };
}

export function joinTranslatedChunks(
  translatedChunks: readonly string[],
  joiners: readonly string[],
): string {
  let out = '';
  for (let i = 0; i < translatedChunks.length; i += 1) {
    out += translatedChunks[i] ?? '';
    if (i < translatedChunks.length - 1) {
      out += joiners[i] ?? '\n';
    }
  }
  return out;
}

export interface DownloadBackendSlot {
  kind: 'colab' | 'local';
  profileId?: string;
  load: number;
}

export function selectDownloadBackendCandidates(params: {
  mediaUrl: string;
  downloadEngine: DownloadEngineMode;
  requestedColabs: readonly string[];
  isColabReady: (profileId: string) => { ready: boolean; activeUploads: number };
  colabActiveByProfile: ReadonlyMap<string, number>;
  allowLocal: boolean;
  localActiveDownloads: number;
  ytDlpAvailable: boolean;
  rrCounter: number;
}): { slots: DownloadBackendSlot[]; nextRrCounter: number } {
  const slots: DownloadBackendSlot[] = [];
  if (params.downloadEngine !== 'local') {
    for (const pid of params.requestedColabs) {
      const node = params.isColabReady(pid);
      if (node.ready) {
        slots.push({
          kind: 'colab',
          profileId: pid,
          load: (params.colabActiveByProfile.get(pid) ?? 0) + node.activeUploads,
        });
      }
    }
  }
  if (params.allowLocal) {
    const lower = normalizeMediaUrl(params.mediaUrl).toLowerCase();
    const isDrive = lower.includes('drive.google.com') || lower.includes('docs.google.com');
    if (isDrive || params.ytDlpAvailable) {
      slots.push({ kind: 'local', load: params.localActiveDownloads });
    }
  }
  let nextRrCounter = params.rrCounter;
  if (slots.length > 1) {
    slots.sort((a, b) => a.load - b.load);
    const minLoad = slots[0]?.load ?? 0;
    const minGroupSize = slots.filter((s) => s.load === minLoad).length;
    if (minGroupSize > 1) {
      const offset = nextRrCounter % minGroupSize;
      nextRrCounter += 1;
      if (offset > 0) {
        const picked = slots.splice(offset, 1);
        slots.unshift(...picked);
      }
    }
  }
  return { slots, nextRrCounter };
}

export function isQuotaErrorMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('notebook_quota_full') ||
    lower.includes('quota') ||
    lower.includes('source limit') ||
    lower.includes('too many sources') ||
    lower.includes('http_429') ||
    lower.includes('50 sources') ||
    lower.includes('来源已达') ||
    lower.includes('上限')
  );
}

export async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  fallbackReason: string,
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(
          typeof signal.reason === 'string' && signal.reason ? signal.reason : fallbackReason,
        );
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      void promise.catch(() => {});
      const reason = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error(typeof reason === 'string' && reason ? reason : fallbackReason),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

interface GoogleTranslateCapResult {
  status?: string;
  error?: string;
  results?: Array<{
    status?: string;
    translatedText?: string;
    error?: string;
  }>;
}

export async function translateTranscriptViaGoogleCapability(params: {
  invokeCapability: (capId: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
  transcript: string;
  targetLang: string;
  profileId?: string;
  signal: AbortSignal;
  maxChunkChars?: number;
  batchLimit?: number;
}): Promise<string> {
  const { chunks, joiners } = splitTextForGoogleTranslate(
    params.transcript,
    params.maxChunkChars ?? 3_800,
  );
  if (chunks.length === 0) return '';

  const googleLangCode = mapTargetLangToGoogleCode(params.targetLang);
  const batchLimit = Math.max(1, params.batchLimit ?? 100);
  const translatedParts: string[] = [];

  for (let offset = 0; offset < chunks.length; offset += batchLimit) {
    const slice = chunks.slice(offset, offset + batchLimit);
    const rawResp = (await raceWithAbortSignal(
      params.invokeCapability(
        'chrome-ocr-translate:translate-text',
        {
          texts: slice,
          sourceLang: 'auto',
          targetLang: googleLangCode,
          provider: 'google-translate',
          ...(params.profileId ? { profileId: params.profileId } : {}),
        },
        params.signal,
      ),
      params.signal,
      'GOOGLE_TRANSLATE_TIMEOUT: Google 翻译请求超时',
    )) as GoogleTranslateCapResult | null;

    if (!rawResp || typeof rawResp !== 'object') {
      throw new Error('GOOGLE_TRANSLATE_INVALID_RESPONSE: 翻译能力未返回有效结果');
    }
    if (rawResp.status === 'VERIFICATION_REQUIRED') {
      throw new Error(
        rawResp.error || 'VERIFICATION_REQUIRED: Google 翻译触发人机验证，请人工处理后重试',
      );
    }
    const results = Array.isArray(rawResp.results) ? rawResp.results : [];
    if (results.length < slice.length) {
      throw new Error(
        rawResp.error ||
          `GOOGLE_TRANSLATE_INCOMPLETE: 期望返回 ${slice.length} 段译文，实际 ${results.length} 段`,
      );
    }
    for (const entry of results) {
      if (entry?.status === 'VERIFICATION_REQUIRED') {
        throw new Error(
          entry.error || 'VERIFICATION_REQUIRED: Google 翻译触发人机验证，请人工处理后重试',
        );
      }
      if (entry?.status !== 'OK') {
        throw new Error(entry?.error || rawResp.error || 'GOOGLE_TRANSLATE_FAILED');
      }
      translatedParts.push(entry.translatedText ?? '');
    }
  }

  return joinTranslatedChunks(translatedParts, joiners);
}
