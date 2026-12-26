import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';

export interface PresetColumn {
  key: string;
  header: string;
  customKeywords?: string[];
}

export interface ExportPreset {
  id: string;
  name: string;
  isBuiltin: boolean;
  columns: PresetColumn[];
}

export type PlatformId = 'facebook' | 'instagram' | 'youtube' | 'tiktok';
export type ExportMode = 'single' | 'batch' | 'profile' | 'group';
export type WorkflowMode = 'directory-batch' | 'post-backfill' | 'quick-export';
export type CrawlLimitMode = 'recent_days' | 'max_count' | 'date_range';
export type DuplicateRowPolicy = 'update_metrics' | 'overwrite_all' | 'skip';
export type TextTranslationEngine = 'google' | 'ai-studio';
export type AudioTranslationEngine = 'notebooklm' | 'google' | 'ai-studio';
export type AiStudioThinkingLevel = 'Minimal' | 'Low' | 'Medium' | 'High';

export type LibraryKind = 'directory' | 'post_list';
export type LibraryViewMode = 'list' | 'gallery' | 'copy';
export type LibraryReadStateFilter = 'all' | 'unread' | 'read';

export interface LibraryPostReadMeta {
  readonly isRead?: boolean;
  readonly readAtMs?: number | null;
  readonly directoryName?: string;
  readonly directoryKind?: LibraryKind;
}

export interface LibraryCollectionFolderCoverMeta {
  readonly coverImages?: readonly string[];
  readonly directoryName?: string;
}

export const DEFAULT_TEXT_TRANSLATION_ENGINE: TextTranslationEngine = 'ai-studio';
export const DEFAULT_AUDIO_TRANSLATION_ENGINE: AudioTranslationEngine = 'notebooklm';
export const DEFAULT_AI_STUDIO_MODEL_ID = 'gemini-3.8-flash';
export const DEFAULT_AI_STUDIO_THINKING_LEVEL: AiStudioThinkingLevel = 'Low';
export const CARRIER_SCHEMES_STORAGE_KEY = 'wb.postExporter.carrierSchemes.v1';

export const DEFAULT_UI_ENRICH_CONFIG: EnrichConfig = {
  autoEnrich: true,
  rehostImages: true,
  translateText: true,
  ocrImages: true,
  translateOcr: true,
  transcribeAudio: true,
  targetLang: 'zh-CN',
  requireColabForAudio: true,
  maxAudioDurationSec: 900,
  textTranslationEngine: DEFAULT_TEXT_TRANSLATION_ENGINE,
  audioTranslationEngine: DEFAULT_AUDIO_TRANSLATION_ENGINE,
  disallowGoogleFallback: true,
  disallowGoogleFallbackForAudio: false,
  aiStudioModelId: DEFAULT_AI_STUDIO_MODEL_ID,
  aiStudioThinkingLevel: DEFAULT_AI_STUDIO_THINKING_LEVEL,
  skipVideoCoverOcrWhenAudioEnabled: true,
};

export interface AiStudioModelOption {
  readonly id: string;
  readonly label: string;
  readonly paid?: boolean;
}

export interface CarrierPlatformFlags {
  facebook: boolean;
  instagram: boolean;
  youtube: boolean;
  tiktok: boolean;
}

export interface CarrierCapabilityFlags {
  ocrTranslate: boolean;
  notebooklm: boolean;
}

export interface CarrierCapabilityRule {
  profileId: string;
  platforms: CarrierPlatformFlags;
  capabilities: CarrierCapabilityFlags;
  updatedAtMs?: number;
}

export interface ProfileSummary {
  id: string;
  displayName: string;
  alias: string;
  online: boolean;
  readyForTasks: boolean;
  supportsAgentBrowser: boolean;
  account: {
    state: string;
    id: string | null;
    name: string | null;
  };
}

export interface CapabilitySummary {
  id: string;
  pluginId: string;
  pluginName: string;
  summary: string;
}

export interface ExportJobRecord {
  id: string;
  platform: PlatformId;
  mode: ExportMode;
  taskKind?: WorkflowMode;
  urls: string[];
  dateFrom: string | null;
  dateTo: string | null;
  limitMode?: CrawlLimitMode;
  recentDays?: number | null;
  maxCount: number;
  minLikes?: number;
  onlyReels?: boolean;
  duplicatePolicy?: DuplicateRowPolicy;
  customColumns?: PresetColumn[] | null;
  status: string;
  totalTargets: number;
  completedTargets: number;
  extractedPosts: number;
  enrichedPosts: number;
  warningCount: number;
  lastError: string | null;
  stageSummary?: string | null;
  writtenTargets?: number;
  skippedTargets?: number;
  failedTargets?: number;
  appendedPosts?: number;
  updatedPosts?: number;
  skippedPosts?: number;
  canRetryFailed?: boolean;
  createdAtMs: number;
}

export interface ExportJobItemSummary {
  id: string;
  jobId: string;
  targetUrl: string;
  status: string;
  assignedProfileId: string | null;
  extractedCount: number;
  errorMessage: string | null;
  updatedAtMs: number;
}

export interface PostRecord {
  platform: PlatformId;
  postId: string;
  postUrl: string;
  publishedAtEpochMs: number | null;
  imageUrls: string[];
  hostedImageUrl: string | null;
  likesCount: number | null;
  commentsCount: number | null;
  sharesCount: number | null;
  viewsCount: number | null;
  contentText: string;
  contentTextTranslated: string;
  ocrText: string;
  ocrTextTranslated: string;
  audioText: string;
  audioTextTranslated: string;
  postType: string;
  originType: string;
  editedStatus: string;
  authorId: string;
  authorName: string;
  sourceUrl: string;
}

export interface SheetsStatus {
  authorized: boolean;
  authorizedEmail: string | null;
  lastError: string | null;
}

export interface BackfillBinding {
  fieldKey: string;
  targetHeader: string;
}

export interface DirectoryColumnMapping {
  targetUrlHeader: string;
  targetNameHeader: string;
  platformHeader: string;
  subSheetLinkHeader: string;
  lastExportDateHeader: string;
  postCountHeader: string;
}

export interface EnrichConfig {
  autoEnrich: boolean;
  rehostImages: boolean;
  translateText: boolean;
  ocrImages: boolean;
  translateOcr: boolean;
  transcribeAudio: boolean;
  targetLang: string;
  requireColabForAudio?: boolean;
  maxAudioDurationSec?: number;
  textTranslationEngine?: TextTranslationEngine;
  audioTranslationEngine?: AudioTranslationEngine;
  disallowGoogleFallback?: boolean;
  disallowGoogleFallbackForAudio?: boolean;
  aiStudioModelId?: string;
  aiStudioThinkingLevel?: AiStudioThinkingLevel;
  skipVideoCoverOcrWhenAudioEnabled?: boolean;
}

export interface WorkflowPresetConfig {
  spreadsheetUrlOrId?: string;
  sheetName?: string;
  targetKind?: 'profile' | 'group';
  defaultPlatform?: PlatformId;
  mode?: ExportMode;
  columnMapping?: DirectoryColumnMapping;
  limitMode?: CrawlLimitMode;
  recentDays?: number;
  onlyReels?: boolean;
  duplicatePolicy?: DuplicateRowPolicy;
  skipExportedToday?: boolean;
  startRow?: string;
  endRow?: string;
  useLastExportDateAsStart?: boolean;
  dateFrom?: string | null;
  dateTo?: string | null;
  maxCount?: number;
  minLikes?: number;
  defaultArchiveSpreadsheetUrl?: string;
  subSheetTemplateUrl?: string;
  subSheetFolderUrl?: string;
  autoCreateSubSheet?: boolean;
  writeBackMasterMeta?: boolean;
  postUrlHeader?: string;
  postIdHeader?: string;
  platformHeader?: string;
  overwriteExisting?: boolean;
  bindings?: BackfillBinding[];
  presetId?: string;
  customColumns?: PresetColumn[];
  enrich?: Partial<EnrichConfig> & {
    rehostImages: boolean;
    translateText: boolean;
    ocrImages: boolean;
    translateOcr: boolean;
    transcribeAudio: boolean;
    targetLang: string;
  };
}

export interface WorkflowPreset {
  id: string;
  name: string;
  workflowMode: WorkflowMode;
  config: WorkflowPresetConfig;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SheetTabInspectSummary {
  sheetId: number | null;
  title: string;
  headers: string[];
  rowCount: number;
}

export interface SheetInspectResponse {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: SheetTabInspectSummary[];
  defaultTab: SheetTabInspectSummary;
  directorySuggestions: DirectoryColumnMapping;
  backfillSuggestions: {
    urlHeader: string;
    idHeader: string;
    platformHeader: string;
    matchedFieldHeaders: Record<string, string>;
  };
}

export interface RuntimeLogEntry {
  id?: string | number;
  atMs?: number;
  level?: string;
  event?: string;
  message: string;
  createdAtMs?: number;
  createdAt?: string;
}

export interface QueueSummary {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  skipped: number;
  verificationRequired: number;
  loginRequired: number;
}

export interface RuntimePayload {
  pluginId: string;
  version: string;
  running?: boolean;
  profiles: ProfileSummary[];
  capabilities?: CapabilitySummary[];
  jobs: ExportJobRecord[];
  selectedJobId?: string | null;
  latestItems?: ExportJobItemSummary[];
  queueSummary?: QueueSummary;
  presets: ExportPreset[];
  workflowPresets?: WorkflowPreset[];
  carrierRules?: CarrierCapabilityRule[];
  sheetsStatus: SheetsStatus;
  totalPosts?: number;
  allPostsTotal?: number;
  recentLogs?: RuntimeLogEntry[];
  logs?: RuntimeLogEntry[];
}

export interface PostsPagePayload {
  posts: PostRecord[];
  total: number;
  offset: number;
  limit: number;
}

export interface LegacyStatePayload extends RuntimePayload {
  posts: PostRecord[];
}

export interface SubscribeEventsOptions {
  pluginId?: string;
  topics?: string[];
  debounceMs?: number;
}

export interface WorkbenchClientApi {
  get(pluginId: string, subPath: string): Promise<unknown>;
  post(pluginId: string, subPath: string, body?: unknown): Promise<unknown>;
  onHostContext(
    cb: (ctx: { selectedProfileIds?: string[]; profiles?: ProfileSummary[] }) => void,
  ): () => void;
  toast(message: string): void;
  subscribeEvents(onEvent: (ev: unknown) => void, options?: SubscribeEventsOptions): () => void;
  copyText(text: string): Promise<void>;
}

export interface BannerState {
  readonly kind: 'ok' | 'warn' | 'err';
  readonly text: string;
}

export const PLUGIN_ID = 'post-exporter';
export const PAGE_LIMIT = 100;

export const SHARED_SERVICES = [
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
  'google-lens',
  'google-translate',
  'ai-studio',
  'notebooklm',
  'colab',
] as const;

export const SERVICE_GROUPS = [
  { label: '采集', services: ['facebook', 'instagram', 'youtube', 'tiktok'] },
  {
    label: 'OCR / 工具',
    services: ['google-lens', 'ai-studio', 'colab', 'notebooklm'],
  },
] as const;

export const PLATFORMS: ReadonlyArray<{ id: PlatformId; label: string; supportsGroup: boolean }> = [
  { id: 'facebook', label: 'Facebook', supportsGroup: true },
  { id: 'instagram', label: 'Instagram', supportsGroup: false },
  { id: 'youtube', label: 'YouTube', supportsGroup: false },
  { id: 'tiktok', label: 'TikTok', supportsGroup: false },
];

export const QUICK_MODES: ReadonlyArray<{ id: ExportMode; label: string }> = [
  { id: 'single', label: '单贴' },
  { id: 'batch', label: '批量' },
  { id: 'profile', label: '主页' },
  { id: 'group', label: '小组' },
];

export function getClient(): WorkbenchClientApi | null {
  const win = window as unknown as { WorkbenchPluginClient?: WorkbenchClientApi };
  return win.WorkbenchPluginClient ?? null;
}

export function isRouteMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:404|not found|unknown route)/i.test(msg);
}

export function parseGidFromUrl(rawUrl: string): number | null {
  const m = rawUrl.match(/[#&?]gid=([0-9]+)/);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

export function inferPlatformAndModeFromUrls(rawText: string): {
  platform: PlatformId | null;
  mode: ExportMode | null;
} {
  const urls = rawText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u));
  if (urls.length === 0) return { platform: null, mode: null };

  const first = (urls[0] ?? '').toLowerCase();
  let platform: PlatformId | null = null;
  if (first.includes('instagram.com')) platform = 'instagram';
  else if (first.includes('youtube.com') || first.includes('youtu.be')) platform = 'youtube';
  else if (first.includes('tiktok.com')) platform = 'tiktok';
  else if (first.includes('facebook.com') || first.includes('fb.watch')) platform = 'facebook';

  if (urls.length > 1) {
    return { platform, mode: 'batch' };
  }

  if (platform === 'facebook' && first.includes('/groups/')) {
    const isGroupPost = /\/groups\/[^/]+\/(posts|permalink)\//i.test(first);
    return { platform, mode: isGroupPost ? 'single' : 'group' };
  }

  const isSinglePost =
    /\/(reel|reels|p|watch|shorts|video|posts|permalink|story\.php|photo\.php)\b/i.test(first) ||
    first.includes('youtu.be/') ||
    first.includes('fb.watch/');

  return { platform, mode: isSinglePost ? 'single' : 'profile' };
}

export function resolveTargetPlaceholder(platform: PlatformId, mode: ExportMode): string {
  switch (platform) {
    case 'facebook':
      if (mode === 'profile') return '粘贴主页链接，例如 https://www.facebook.com/myanmarworship';
      if (mode === 'group')
        return '粘贴小组链接，例如 https://www.facebook.com/groups/1072811415396195';
      return '直接粘贴任意贴文 / 主页 / 小组链接（自动识别平台与模式），每行 1 条';
    case 'instagram':
      return mode === 'profile'
        ? 'https://www.instagram.com/myanmar_worship/'
        : 'https://www.instagram.com/p/DgetCLLH-Po/';
    case 'youtube':
      return mode === 'profile'
        ? 'https://www.youtube.com/@MyanmarWorship/videos'
        : 'https://www.youtube.com/watch?v=vFsbvyZXOVg';
    case 'tiktok':
      return mode === 'profile'
        ? 'https://www.tiktok.com/@lifemotivate66'
        : 'https://www.tiktok.com/@lifemotivate66/video/7702482093401591060';
  }
}

export function formatYmdHm(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatCell(post: PostRecord, key: string): string {
  switch (key) {
    case 'postId':
      return post.postId ? `#${post.postId.replace(/^#+/, '')}` : '';
    case 'postUrl':
      return post.postUrl;
    case 'publishedAt':
      return formatYmdHm(post.publishedAtEpochMs);
    case 'imageUrl':
      return post.hostedImageUrl || post.imageUrls[0] || '';
    case 'likesCount':
      return post.likesCount !== null ? String(post.likesCount) : '';
    case 'commentsCount':
      return post.commentsCount !== null ? String(post.commentsCount) : '';
    case 'sharesCount':
      return post.sharesCount !== null ? String(post.sharesCount) : '';
    case 'contentText':
      return post.contentText;
    case 'contentTextTranslated':
      return post.contentTextTranslated;
    case 'ocrText':
      return post.ocrText.trim() ? post.ocrText : '/';
    case 'ocrTextTranslated':
      return post.ocrTextTranslated;
    case 'audioText':
      return post.audioText;
    case 'audioTextTranslated':
      return post.audioTextTranslated;
    case 'postType':
      return post.postType;
    case 'originType':
      return post.originType;
    case 'editedStatus':
      return post.editedStatus;
    case 'authorId':
      return post.authorId ? `#${post.authorId.replace(/^#+/, '')}` : '';
    case 'authorName':
      return post.authorName;
    case 'viewsCount':
      return post.viewsCount !== null ? String(post.viewsCount) : '';
    case 'platform':
      return post.platform;
    case 'sourceUrl':
      return post.sourceUrl;
    default:
      return '';
  }
}

export function jobStatusBadge(status: string): { text: string; cls: string } {
  switch (status) {
    case 'running':
      return { text: '运行中', cls: 'wb-pill wb-pill-run' };
    case 'queued':
      return { text: '排队中', cls: 'wb-pill wb-pill-run' };
    case 'completed':
      return { text: '已完成', cls: 'wb-pill wb-pill-ok' };
    case 'stopped':
      return { text: '已停止', cls: 'wb-pill wb-pill-warn' };
    case 'verification_required':
      return { text: '安全验证', cls: 'wb-pill wb-pill-err' };
    case 'login_required':
      return { text: '需登录', cls: 'wb-pill wb-pill-err' };
    case 'failed':
      return { text: '失败', cls: 'wb-pill wb-pill-err' };
    default:
      return { text: status, cls: 'wb-pill wb-pill-neutral' };
  }
}

export function taskKindLabel(taskKind?: WorkflowMode): string {
  if (taskKind === 'directory-batch') return '目录批量';
  if (taskKind === 'post-backfill') return '精准回填';
  return '即时采集';
}

export function textTranslationEngineLabel(engine?: TextTranslationEngine): string {
  return engine === 'google' ? 'Google 翻译' : 'AI Studio';
}

export function audioTranslationEngineLabel(engine?: AudioTranslationEngine): string {
  if (engine === 'ai-studio') return 'AI Studio';
  if (engine === 'google') return 'Google 翻译';
  return 'NotebookLM';
}

export function countReadyNodes(
  snapshot: BrowserServiceMatrixSnapshot | null,
  serviceId: string,
): number {
  if (!snapshot) return 0;
  let count = 0;
  for (const b of snapshot.browsers) {
    if (!b.online) continue;
    if (b.services[serviceId]?.status === 'ready') {
      count += 1;
    }
  }
  return count;
}
