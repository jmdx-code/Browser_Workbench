import {
  PLUGIN_ID,
  getClient,
  parseGidFromUrl,
  type AiStudioModelOption,
  type AiStudioThinkingLevel,
  type BackfillBinding,
  type CrawlLimitMode,
  type DirectoryColumnMapping,
  type DuplicateRowPolicy,
  type EnrichConfig,
  type ExportJobRecord,
  type ExportMode,
  type PlatformId,
  type PresetColumn,
  type SheetInspectResponse,
  type WorkflowMode,
  type WorkflowPreset,
  type WorkflowPresetConfig,
} from './types.js';

export interface DirectoryBatchState {
  readonly sheetUrl: string;
  readonly masterTab: string;
  readonly inspectTitle: string;
  readonly inspectTabs: readonly {
    sheetId: number | null;
    title: string;
    headers: string[];
    rowCount: number;
  }[];
  readonly headers: readonly string[];
  readonly targetKind: 'profile' | 'group';
  readonly defaultPlatform: PlatformId;
  readonly colMap: DirectoryColumnMapping;
  readonly limitMode: CrawlLimitMode;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly onlyReels: boolean;
  readonly minLikes: number;
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly skipExportedToday: boolean;
  readonly startRow: string;
  readonly endRow: string;
  readonly subTemplateUrl: string;
  readonly subFolderUrl: string;
  readonly showColMapper: boolean;
  readonly showColEditor: boolean;
}

export interface PostBackfillState {
  readonly sheetUrl: string;
  readonly sheetTab: string;
  readonly inspectTitle: string;
  readonly inspectTabs: readonly {
    sheetId: number | null;
    title: string;
    headers: string[];
    rowCount: number;
  }[];
  readonly headers: readonly string[];
  readonly postUrlHeader: string;
  readonly postIdHeader: string;
  readonly platformHeader: string;
  readonly defaultPlatform: PlatformId;
  readonly overwrite: boolean;
  readonly startRow: string;
  readonly endRow: string;
  readonly bindings: readonly BackfillBinding[];
  readonly showColMapper: boolean;
}

export const INITIAL_DIR_STATE: DirectoryBatchState = {
  sheetUrl: '',
  masterTab: '',
  inspectTitle: '',
  inspectTabs: [],
  headers: [],
  targetKind: 'profile',
  defaultPlatform: 'facebook',
  colMap: {
    targetUrlHeader: '专页链接',
    targetNameHeader: '专页名字',
    platformHeader: '平台',
    subSheetLinkHeader: '话题导出',
    lastExportDateHeader: '最后导出贴文日期',
    postCountHeader: '贴文数量',
  },
  limitMode: 'recent_days',
  recentDays: 7,
  maxCount: 30,
  onlyReels: false,
  minLikes: 0,
  duplicatePolicy: 'update_metrics',
  skipExportedToday: false,
  startRow: '2',
  endRow: '',
  subTemplateUrl: '',
  subFolderUrl: '',
  showColMapper: false,
  showColEditor: false,
};

export const INITIAL_BKF_STATE: PostBackfillState = {
  sheetUrl: '',
  sheetTab: '',
  inspectTitle: '',
  inspectTabs: [],
  headers: [],
  postUrlHeader: '贴文链接',
  postIdHeader: '贴文ID',
  platformHeader: '平台',
  defaultPlatform: 'facebook',
  overwrite: false,
  startRow: '2',
  endRow: '',
  bindings: [{ fieldKey: 'likesCount', targetHeader: '贴文点赞量' }],
  showColMapper: false,
};

export const INITIAL_ENRICH: EnrichConfig = {
  autoEnrich: true,
  rehostImages: true,
  translateText: true,
  ocrImages: true,
  translateOcr: true,
  transcribeAudio: true,
  targetLang: 'zh-CN',
  requireColabForAudio: true,
  maxAudioDurationSec: 900,
  textTranslationEngine: 'google',
  audioTranslationEngine: 'notebooklm',
  aiStudioModelId: 'gemini-3.8-flash',
  aiStudioThinkingLevel: 'Low',
  skipVideoCoverOcrWhenAudioEnabled: true,
};

function isValidThinkingLevel(value: unknown): value is AiStudioThinkingLevel {
  return value === 'Minimal' || value === 'Low' || value === 'Medium' || value === 'High';
}

export function normalizeEnrichPayload(enrich: EnrichConfig): EnrichConfig {
  const textTranslationEngine =
    enrich.textTranslationEngine === 'ai-studio' ? 'ai-studio' : 'google';
  const audioTranslationEngine =
    enrich.audioTranslationEngine === 'google' || enrich.audioTranslationEngine === 'ai-studio'
      ? enrich.audioTranslationEngine
      : 'notebooklm';
  const maxAudioDurationSec =
    typeof enrich.maxAudioDurationSec === 'number' && Number.isFinite(enrich.maxAudioDurationSec)
      ? Math.max(30, Math.min(14_400, Math.trunc(enrich.maxAudioDurationSec)))
      : 900;
  const aiStudioModelId =
    typeof enrich.aiStudioModelId === 'string' && enrich.aiStudioModelId.trim()
      ? enrich.aiStudioModelId.trim()
      : 'gemini-3.8-flash';
  const aiStudioThinkingLevel: AiStudioThinkingLevel = isValidThinkingLevel(
    enrich.aiStudioThinkingLevel,
  )
    ? enrich.aiStudioThinkingLevel
    : 'Low';
  const skipVideoCoverOcrWhenAudioEnabled = enrich.skipVideoCoverOcrWhenAudioEnabled !== false;
  const disallowGoogleFallback = Boolean(
    enrich.disallowGoogleFallback === true || textTranslationEngine === 'ai-studio',
  );
  const disallowGoogleFallbackForAudio = Boolean(
    enrich.disallowGoogleFallbackForAudio ?? audioTranslationEngine === 'ai-studio',
  );
  return {
    autoEnrich: enrich.autoEnrich,
    rehostImages: enrich.rehostImages,
    translateText: enrich.translateText,
    ocrImages: enrich.ocrImages,
    translateOcr: enrich.translateOcr,
    transcribeAudio: enrich.transcribeAudio,
    targetLang: enrich.targetLang.trim() || 'zh-CN',
    requireColabForAudio: enrich.requireColabForAudio !== false,
    maxAudioDurationSec,
    textTranslationEngine,
    audioTranslationEngine,
    disallowGoogleFallback,
    disallowGoogleFallbackForAudio,
    aiStudioModelId,
    aiStudioThinkingLevel,
    skipVideoCoverOcrWhenAudioEnabled,
  };
}

export function parseRowRange(startStr: string, endStr: string) {
  const startRowNum = Number.parseInt(startStr, 10);
  const endRowNum = Number.parseInt(endStr, 10);
  if (!Number.isFinite(startRowNum) && !Number.isFinite(endRowNum)) return undefined;
  const range: { startRow?: number; endRow?: number } = {};
  if (Number.isFinite(startRowNum) && startRowNum >= 2) range.startRow = startRowNum;
  if (Number.isFinite(endRowNum) && endRowNum >= 2) range.endRow = endRowNum;
  return range.startRow || range.endRow ? range : undefined;
}

export function buildWorkflowConfig(params: {
  workflowMode: WorkflowMode;
  dirState: DirectoryBatchState;
  bkfState: PostBackfillState;
  quickPlatform: PlatformId;
  quickMode: ExportMode;
  quickLimitMode: CrawlLimitMode;
  quickRecentDays: number;
  quickMaxCount: number;
  quickOnlyReels: boolean;
  quickMinLikes: number;
  quickDuplicatePolicy: DuplicateRowPolicy;
  sheetsUrl: string;
  presetId: string;
  activeColumns: PresetColumn[];
  enrich: EnrichConfig;
}): WorkflowPresetConfig {
  const { workflowMode, dirState, bkfState, presetId, activeColumns, enrich } = params;
  const normalizedEnrich = normalizeEnrichPayload(enrich);
  if (workflowMode === 'directory-batch') {
    return {
      spreadsheetUrlOrId: dirState.sheetUrl,
      targetKind: dirState.targetKind,
      defaultPlatform: dirState.defaultPlatform,
      columnMapping: dirState.colMap,
      limitMode: dirState.limitMode,
      recentDays: dirState.recentDays,
      maxCount: dirState.maxCount,
      onlyReels: dirState.onlyReels,
      minLikes: dirState.minLikes,
      duplicatePolicy: dirState.duplicatePolicy,
      skipExportedToday: dirState.skipExportedToday,
      startRow: dirState.startRow,
      endRow: dirState.endRow,
      subSheetTemplateUrl: dirState.subTemplateUrl,
      subSheetFolderUrl: dirState.subFolderUrl,
      presetId,
      customColumns: activeColumns,
      enrich: normalizedEnrich,
    };
  }
  if (workflowMode === 'post-backfill') {
    return {
      spreadsheetUrlOrId: bkfState.sheetUrl,
      postUrlHeader: bkfState.postUrlHeader,
      postIdHeader: bkfState.postIdHeader,
      platformHeader: bkfState.platformHeader,
      defaultPlatform: bkfState.defaultPlatform,
      overwriteExisting: bkfState.overwrite,
      startRow: bkfState.startRow,
      endRow: bkfState.endRow,
      bindings: [...bkfState.bindings],
      enrich: normalizedEnrich,
    };
  }
  return {
    defaultPlatform: params.quickPlatform,
    mode: params.quickMode,
    limitMode: params.quickLimitMode,
    recentDays: params.quickRecentDays,
    maxCount: params.quickMaxCount,
    onlyReels: params.quickOnlyReels,
    minLikes: params.quickMinLikes,
    duplicatePolicy: params.quickDuplicatePolicy,
    spreadsheetUrlOrId: params.sheetsUrl,
    presetId,
    customColumns: activeColumns,
    enrich: normalizedEnrich,
  };
}

export function applyDirPreset(
  prev: DirectoryBatchState,
  c: WorkflowPresetConfig,
): DirectoryBatchState {
  return {
    ...prev,
    sheetUrl: c.spreadsheetUrlOrId ?? prev.sheetUrl,
    masterTab: c.sheetName ?? prev.masterTab,
    targetKind: c.targetKind ?? prev.targetKind,
    defaultPlatform: c.defaultPlatform ?? prev.defaultPlatform,
    colMap: c.columnMapping ?? prev.colMap,
    limitMode: c.limitMode ?? prev.limitMode,
    recentDays: c.recentDays ?? prev.recentDays,
    maxCount: c.maxCount ?? prev.maxCount,
    onlyReels: c.onlyReels ?? prev.onlyReels,
    minLikes: c.minLikes ?? prev.minLikes,
    duplicatePolicy: c.duplicatePolicy ?? prev.duplicatePolicy,
    skipExportedToday: c.skipExportedToday ?? prev.skipExportedToday,
    startRow: c.startRow ?? prev.startRow,
    endRow: c.endRow ?? prev.endRow,
    subTemplateUrl: c.subSheetTemplateUrl ?? prev.subTemplateUrl,
    subFolderUrl: c.subSheetFolderUrl ?? prev.subFolderUrl,
  };
}

export function applyBkfPreset(
  prev: PostBackfillState,
  c: WorkflowPresetConfig,
): PostBackfillState {
  return {
    ...prev,
    sheetUrl: c.spreadsheetUrlOrId ?? prev.sheetUrl,
    sheetTab: c.sheetName ?? prev.sheetTab,
    postUrlHeader: c.postUrlHeader ?? prev.postUrlHeader,
    postIdHeader: c.postIdHeader ?? prev.postIdHeader,
    platformHeader: c.platformHeader ?? prev.platformHeader,
    defaultPlatform: c.defaultPlatform ?? prev.defaultPlatform,
    overwrite: c.overwriteExisting ?? prev.overwrite,
    startRow: c.startRow ?? prev.startRow,
    endRow: c.endRow ?? prev.endRow,
    bindings:
      c.bindings && c.bindings.length > 0 ? c.bindings.map((b) => ({ ...b })) : prev.bindings,
  };
}

export function applyDirInspect(
  prev: DirectoryBatchState,
  resp: SheetInspectResponse,
): DirectoryBatchState {
  const s = resp.directorySuggestions;
  return {
    ...prev,
    inspectTitle: resp.spreadsheetTitle,
    inspectTabs: resp.tabs,
    masterTab: resp.defaultTab.title,
    headers: resp.defaultTab.headers,
    colMap: {
      targetUrlHeader: s.targetUrlHeader || prev.colMap.targetUrlHeader,
      targetNameHeader: s.targetNameHeader || prev.colMap.targetNameHeader,
      platformHeader: s.platformHeader || prev.colMap.platformHeader,
      subSheetLinkHeader: s.subSheetLinkHeader || prev.colMap.subSheetLinkHeader,
      lastExportDateHeader: s.lastExportDateHeader || prev.colMap.lastExportDateHeader,
      postCountHeader: s.postCountHeader || prev.colMap.postCountHeader,
    },
  };
}

export function applyBkfInspect(
  prev: PostBackfillState,
  resp: SheetInspectResponse,
): PostBackfillState {
  const b = resp.backfillSuggestions;
  return {
    ...prev,
    inspectTitle: resp.spreadsheetTitle,
    inspectTabs: resp.tabs,
    sheetTab: resp.defaultTab.title,
    headers: resp.defaultTab.headers,
    postUrlHeader: b.urlHeader || prev.postUrlHeader,
    postIdHeader: b.idHeader || prev.postIdHeader,
    platformHeader: b.platformHeader || prev.platformHeader,
    bindings: prev.bindings.map((item) => {
      const suggested = b.matchedFieldHeaders[item.fieldKey];
      return suggested ? { ...item, targetHeader: suggested } : item;
    }),
  };
}

export async function inspectSheetApi(rawUrl: string): Promise<SheetInspectResponse> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  const gid = parseGidFromUrl(rawUrl);
  return (await client.post(PLUGIN_ID, '/sheets/inspect', {
    spreadsheetUrlOrId: rawUrl,
    ...(gid !== null ? { gid } : {}),
  })) as SheetInspectResponse;
}

export async function startDirectoryBatchApi(
  dirState: DirectoryBatchState,
  enrich: EnrichConfig,
  presetId: string,
  activeColumns: PresetColumn[],
): Promise<{ job?: ExportJobRecord }> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  const rowRange = parseRowRange(dirState.startRow, dirState.endRow);
  return (await client.post(PLUGIN_ID, '/jobs/directory-batch', {
    spreadsheetUrlOrId: dirState.sheetUrl.trim(),
    targetKind: dirState.targetKind,
    defaultPlatform: dirState.defaultPlatform,
    columnMapping: {
      targetUrlHeader: dirState.colMap.targetUrlHeader.trim() || '专页链接',
      ...(dirState.colMap.targetNameHeader.trim()
        ? { targetNameHeader: dirState.colMap.targetNameHeader.trim() }
        : {}),
      ...(dirState.colMap.platformHeader.trim()
        ? { platformHeader: dirState.colMap.platformHeader.trim() }
        : {}),
      ...(dirState.colMap.subSheetLinkHeader.trim()
        ? { subSheetLinkHeader: dirState.colMap.subSheetLinkHeader.trim() }
        : {}),
      ...(dirState.colMap.lastExportDateHeader.trim()
        ? { lastExportDateHeader: dirState.colMap.lastExportDateHeader.trim() }
        : {}),
      ...(dirState.colMap.postCountHeader.trim()
        ? { postCountHeader: dirState.colMap.postCountHeader.trim() }
        : {}),
    },
    ...(rowRange ? { rowRange } : {}),
    useLastExportDateAsStart: false,
    limitMode: dirState.limitMode,
    ...(dirState.limitMode === 'recent_days'
      ? { recentDays: Math.max(1, Math.min(365, Math.trunc(dirState.recentDays || 7))) }
      : { maxCountPerTarget: Math.max(1, Math.min(5000, Math.trunc(dirState.maxCount || 30))) }),
    onlyReels: dirState.onlyReels,
    minLikes: dirState.minLikes,
    duplicatePolicy: dirState.duplicatePolicy,
    skipExportedToday: dirState.skipExportedToday,
    ...(dirState.subTemplateUrl.trim()
      ? { subSheetTemplateUrl: dirState.subTemplateUrl.trim() }
      : {}),
    ...(dirState.subFolderUrl.trim() ? { subSheetFolderUrl: dirState.subFolderUrl.trim() } : {}),
    autoCreateSubSheet: true,
    writeBackMasterMeta: true,
    profileIds: [],
    enrich: normalizeEnrichPayload(enrich),
    presetId,
    customColumns: activeColumns,
  })) as { job?: ExportJobRecord };
}

export async function startBackfillApi(
  bkfState: PostBackfillState,
  enrich: EnrichConfig,
): Promise<{ job?: ExportJobRecord; skippedPreFilledRows?: number }> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  const cleanBindings = bkfState.bindings.filter((b) => b.fieldKey && b.targetHeader.trim());
  const rowRange = parseRowRange(bkfState.startRow, bkfState.endRow);
  const normalizedEnrich = normalizeEnrichPayload(enrich);
  return (await client.post(PLUGIN_ID, '/jobs/backfill', {
    spreadsheetUrlOrId: bkfState.sheetUrl.trim(),
    ...(bkfState.postUrlHeader.trim() ? { postUrlHeader: bkfState.postUrlHeader.trim() } : {}),
    ...(bkfState.postIdHeader.trim() ? { postIdHeader: bkfState.postIdHeader.trim() } : {}),
    ...(bkfState.platformHeader.trim() ? { platformHeader: bkfState.platformHeader.trim() } : {}),
    defaultPlatform: bkfState.defaultPlatform,
    overwriteExisting: bkfState.overwrite,
    allowRehostImages: true,
    targetLang: normalizedEnrich.targetLang,
    requireColabForAudio: normalizedEnrich.requireColabForAudio,
    maxAudioDurationSec: normalizedEnrich.maxAudioDurationSec,
    textTranslationEngine: normalizedEnrich.textTranslationEngine,
    audioTranslationEngine: normalizedEnrich.audioTranslationEngine,
    ...(normalizedEnrich.aiStudioModelId
      ? { aiStudioModelId: normalizedEnrich.aiStudioModelId }
      : {}),
    ...(normalizedEnrich.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: normalizedEnrich.aiStudioThinkingLevel }
      : {}),
    ...(normalizedEnrich.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: normalizedEnrich.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
    bindings: cleanBindings.map((b) => ({
      fieldKey: b.fieldKey,
      targetHeader: b.targetHeader.trim(),
    })),
    ...(rowRange ? { rowRange } : {}),
    profileIds: [],
  })) as { job?: ExportJobRecord; skippedPreFilledRows?: number };
}

export function buildExportUrl(
  selectedJobId: string,
  presetId: string,
  format: 'tsv' | 'csv' | 'json',
): string {
  const params = new URLSearchParams();
  if (selectedJobId) params.set('jobId', selectedJobId);
  params.set('format', format);
  params.set('presetId', presetId);
  return `/api/plugins/${PLUGIN_ID}/export?${params.toString()}`;
}

export async function startQuickExportApi(params: {
  platform: PlatformId;
  mode: ExportMode;
  urls: string[];
  limitMode: CrawlLimitMode;
  recentDays: number;
  maxCount: number;
  onlyReels: boolean;
  minLikes: number;
  duplicatePolicy: DuplicateRowPolicy;
  enrich: EnrichConfig;
  presetId: string;
  activeColumns: PresetColumn[];
  sheetsUrl: string;
}): Promise<{ job?: ExportJobRecord }> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  return (await client.post(PLUGIN_ID, '/jobs', {
    platform: params.platform,
    mode: params.mode,
    urls: params.urls,
    limitMode: params.limitMode,
    ...(params.limitMode === 'recent_days'
      ? { recentDays: Math.max(1, Math.min(365, Math.trunc(params.recentDays || 7))) }
      : { maxCount: Math.max(1, Math.min(5000, Math.trunc(params.maxCount || 30))) }),
    onlyReels: params.onlyReels,
    minLikes: params.minLikes,
    duplicatePolicy: params.duplicatePolicy,
    profileIds: [],
    enrich: normalizeEnrichPayload(params.enrich),
    presetId: params.presetId,
    customColumns: params.activeColumns,
    sheets: params.sheetsUrl.trim()
      ? {
          spreadsheetUrlOrId: params.sheetsUrl.trim(),
        }
      : null,
  })) as { job?: ExportJobRecord };
}

export async function copyExportTsvApi(selectedJobId: string, presetId: string): Promise<void> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  const res = await fetch(buildExportUrl(selectedJobId, presetId, 'tsv'), {
    credentials: 'same-origin',
  });
  const text = await res.text();
  if (!res.ok) throw Error(text || `HTTP ${res.status}`);
  await client.copyText(text);
}

export async function downloadExportFileApi(
  selectedJobId: string,
  presetId: string,
  format: 'csv' | 'json',
): Promise<void> {
  const res = await fetch(buildExportUrl(selectedJobId, presetId, format), {
    credentials: 'same-origin',
  });
  const text = await res.text();
  if (!res.ok) throw Error(text || `HTTP ${res.status}`);
  const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `post-exporter-${selectedJobId || 'all'}.${format}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function writeSheetsManualApi(params: {
  selectedJobId: string;
  presetId: string;
  sheetsUrl: string;
  duplicatePolicy: DuplicateRowPolicy;
}): Promise<string> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  const resp = (await client.post(PLUGIN_ID, '/sheets/write', {
    ...(params.selectedJobId ? { jobId: params.selectedJobId } : {}),
    presetId: params.presetId,
    spreadsheetUrlOrId: params.sheetsUrl.trim(),
    duplicatePolicy: params.duplicatePolicy,
  })) as {
    summary?: {
      appendedCount: number;
      updatedCount?: number;
      skippedDuplicateCount: number;
      sheetName: string;
    };
  };
  const s = resp.summary;
  if (!s) return '已写入 Google Sheets';
  const parts = [`新增 ${s.appendedCount} 行`];
  if (s.updatedCount && s.updatedCount > 0) parts.push(`更新 ${s.updatedCount} 行`);
  if (s.skippedDuplicateCount > 0) parts.push(`跳过重复 ${s.skippedDuplicateCount} 行`);
  return `已写入「${s.sheetName}」：${parts.join('，')}`;
}

export function buildBackfillScenarioBindings(
  scenario: 'likes' | 'audio' | 'translate',
  headers: readonly string[],
): { overwrite: boolean; bindings: BackfillBinding[]; message: string } {
  const pickHeader = (fallback: string): string =>
    headers.find((h) => h.trim() === fallback) ?? fallback;
  if (scenario === 'likes') {
    return {
      overwrite: true,
      bindings: [
        { fieldKey: 'likesCount', targetHeader: pickHeader('贴文点赞量') },
        { fieldKey: 'commentsCount', targetHeader: pickHeader('贴文评论量') },
        { fieldKey: 'sharesCount', targetHeader: pickHeader('贴文分享量') },
      ],
      message: '已应用「刷点赞/互动」场景：默认覆盖更新互动数据',
    };
  }
  if (scenario === 'audio') {
    return {
      overwrite: false,
      bindings: [
        { fieldKey: 'audioText', targetHeader: pickHeader('贴文音频文本') },
        { fieldKey: 'audioTextTranslated', targetHeader: pickHeader('贴文音频文本翻译') },
      ],
      message: '已应用「补视频音频文案」场景：自动挂载 NotebookLM 转录',
    };
  }
  return {
    overwrite: false,
    bindings: [
      { fieldKey: 'contentTextTranslated', targetHeader: pickHeader('贴文信息翻译') },
      { fieldKey: 'ocrText', targetHeader: pickHeader('贴文OCR') },
      { fieldKey: 'ocrTextTranslated', targetHeader: pickHeader('贴文OCR文本翻译') },
    ],
    message: '已应用「补正文/OCR翻译」场景：自动挂载 Chrome OCR & 翻译',
  };
}

export interface RetryFailedJobResponse {
  readonly ok?: boolean;
  readonly job?: ExportJobRecord;
  readonly retriedCount?: number;
  readonly sourceJobId?: string;
}

export async function retryFailedJobApi(jobId: string): Promise<RetryFailedJobResponse> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  return (await client.post(PLUGIN_ID, '/jobs/retry-failed', {
    jobId,
  })) as RetryFailedJobResponse;
}

export interface ClearCompletedJobsResponse {
  readonly ok?: boolean;
  readonly deletedCount?: number;
}

export async function clearCompletedJobsApi(): Promise<ClearCompletedJobsResponse> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  return (await client.post(PLUGIN_ID, '/jobs/clear-completed', {})) as ClearCompletedJobsResponse;
}

export interface AiStudioModelsResponse {
  readonly ok?: boolean;
  readonly defaultModelId?: string;
  readonly currentModelId?: string;
  readonly models?: readonly AiStudioModelOption[];
  readonly profileId?: string;
}

export async function fetchAiStudioModelsApi(): Promise<AiStudioModelsResponse> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  return (await client.get(PLUGIN_ID, '/ai-studio/models')) as AiStudioModelsResponse;
}

export async function discoverAiStudioModelsApi(
  profileId?: string,
): Promise<AiStudioModelsResponse> {
  const client = getClient();
  if (!client) throw Error('客户端桥未就绪');
  return (await client.post(
    PLUGIN_ID,
    '/ai-studio/models/discover',
    profileId ? { profileId } : {},
  )) as AiStudioModelsResponse;
}

export type { WorkflowPreset };
