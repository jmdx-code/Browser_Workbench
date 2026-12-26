import { PLUGIN_ID, getClient, type AiStudioThinkingLevel } from './types.js';
import type {
  BackfillAudioProvider,
  BackfillFieldGroup,
  BackfillOcrProvider,
  BackfillTranslationProvider,
} from './library-backfill-api.js';
import type {
  PageCheckDisplayStatus,
  PageCheckEvaluation,
  QuickImportJobMemberRecord,
  QuickImportJobMode,
  QuickImportJobRecord,
  QuickImportJobStatus,
  QuickImportMemberConflictItem,
  QuickImportMemberStatus,
  UnmatchedGroupResultItem,
  WatchGroupMemberRecord,
  WatchGroupRecord,
} from '../shared/library-quick-import-shared.js';

export {
  DEFAULT_QUICK_IMPORT_MAX_COUNT,
  DEFAULT_QUICK_IMPORT_RECENT_DAYS,
  buildContinueHistoryUpdateOptions,
  formatLocalCalendarYmd,
} from '../shared/library-quick-import-shared.js';

export type {
  PageCheckDisplayStatus,
  PageCheckEvaluation,
  QuickImportJobMemberRecord,
  QuickImportJobMode,
  QuickImportJobRecord,
  QuickImportJobStatus,
  QuickImportMemberConflictItem,
  QuickImportMemberStatus,
  UnmatchedGroupResultItem,
  WatchGroupMemberRecord,
  WatchGroupRecord,
};

export interface LibraryGroupsPayload {
  readonly ok: boolean;
  readonly groups: readonly WatchGroupRecord[];
  readonly checkByPageId: Readonly<Record<string, PageCheckEvaluation>>;
}

function requireClient() {
  const client = getClient();
  if (!client) throw Error('WorkbenchPluginClient unavailable');
  return client;
}

export async function fetchLibraryGroupsApi(
  directoryId: string,
  opts?: { readonly recentDays?: number; readonly maxCount?: number },
): Promise<LibraryGroupsPayload> {
  const sp = new URLSearchParams({ directoryId });
  if (opts?.recentDays !== undefined) sp.set('recentDays', String(opts.recentDays));
  if (opts?.maxCount !== undefined) sp.set('maxCount', String(opts.maxCount));
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/groups?${sp.toString()}`,
  )) as LibraryGroupsPayload;
}

export async function createLibraryGroupApi(input: {
  readonly directoryId: string;
  readonly name: string;
  readonly pageIds: readonly string[];
  readonly recentDays?: number;
  readonly maxCount?: number;
}): Promise<{ readonly ok: boolean; readonly group: WatchGroupRecord }> {
  return (await requireClient().post(PLUGIN_ID, '/library/groups', input)) as {
    readonly ok: boolean;
    readonly group: WatchGroupRecord;
  };
}

export async function updateLibraryGroupApi(input: {
  readonly directoryId: string;
  readonly groupId: string;
  readonly name?: string;
  readonly pageIds?: readonly string[];
  readonly recentDays?: number;
  readonly maxCount?: number;
}): Promise<{ readonly ok: boolean; readonly group: WatchGroupRecord }> {
  return (await requireClient().post(PLUGIN_ID, '/library/groups/update', input)) as {
    readonly ok: boolean;
    readonly group: WatchGroupRecord;
  };
}

export async function rebindLibraryGroupMemberApi(input: {
  readonly directoryId: string;
  readonly groupId: string;
  readonly pageId: string;
}): Promise<{ readonly ok: boolean; readonly group: WatchGroupRecord }> {
  return (await requireClient().post(PLUGIN_ID, '/library/groups/rebind-member', input)) as {
    readonly ok: boolean;
    readonly group: WatchGroupRecord;
  };
}

export async function deleteLibraryGroupApi(input: {
  readonly directoryId: string;
  readonly groupId: string;
}): Promise<{ readonly ok: boolean; readonly deleted: boolean }> {
  return (await requireClient().post(PLUGIN_ID, '/library/groups/delete', input)) as {
    readonly ok: boolean;
    readonly deleted: boolean;
  };
}

export async function fetchQuickImportJobsApi(
  directoryId?: string,
  includeDismissed = false,
): Promise<{
  readonly ok: boolean;
  readonly jobs: readonly QuickImportJobRecord[];
  readonly serverNowMs?: number;
}> {
  const sp = new URLSearchParams();
  if (directoryId) sp.set('directoryId', directoryId);
  if (includeDismissed) sp.set('includeDismissed', '1');
  const qs = sp.toString();
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/quick-import/jobs${qs ? `?${qs}` : ''}`,
  )) as {
    readonly ok: boolean;
    readonly jobs: readonly QuickImportJobRecord[];
    readonly serverNowMs?: number;
  };
}

export async function fetchQuickImportJobApi(jobId: string): Promise<{
  readonly ok: boolean;
  readonly job: QuickImportJobRecord;
  readonly serverNowMs?: number;
}> {
  const sp = new URLSearchParams({ jobId });
  return (await requireClient().get(PLUGIN_ID, `/library/quick-import/job?${sp.toString()}`)) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
    readonly serverNowMs?: number;
  };
}

export async function previewQuickImportApi(input: {
  readonly directoryId: string;
  readonly mode: QuickImportJobMode;
  readonly groupId?: string;
  readonly pageIds?: readonly string[];
  readonly recentDays?: number;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string;
  readonly minLikes?: number;
  readonly historyBackfillMode?: boolean;
  readonly maxCount?: number;
  readonly translateWithAiOnly?: boolean;
  readonly enrichOcr?: boolean;
  readonly enrichAudio?: boolean;
  readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
  readonly autoCreateUnlinked?: boolean;
}): Promise<{
  readonly ok: boolean;
  readonly job: QuickImportJobRecord;
  readonly serverNowMs?: number;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/preview', input)) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
    readonly serverNowMs?: number;
  };
}

export interface ImportPresetConfig {
  readonly recentDays: number;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly historyBackfillMode: boolean;
  readonly translateWithAiOnly: boolean;
  readonly autoTriggerBackfill: boolean;
  readonly minLikesForAudio: number;
  readonly fieldGroup: BackfillFieldGroup;
  readonly audioProvider: BackfillAudioProvider;
  readonly translationProvider: BackfillTranslationProvider;
  readonly ocrProvider: BackfillOcrProvider;
  readonly aiStudioModelId: string;
  readonly aiStudioThinkingLevel: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled: boolean;
  readonly autoCreateUnlinked: boolean;
}

export interface LibraryImportPresetRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly name: string;
  readonly presetKind: string;
  readonly isBuiltin: boolean;
  readonly config: ImportPresetConfig;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export const BUILTIN_IMPORT_PRESET_FALLBACKS: readonly LibraryImportPresetRecord[] = [
  {
    id: 'builtin_daily_fast',
    accountScope: '',
    directoryId: '',
    name: '日常极速增量',
    presetKind: 'daily_fast',
    isBuiltin: true,
    config: {
      recentDays: 7,
      maxCount: 30,
      minLikes: 0,
      historyBackfillMode: false,
      translateWithAiOnly: false,
      autoTriggerBackfill: false,
      minLikesForAudio: 0,
      fieldGroup: 'zh',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    },
    createdAtMs: 0,
    updatedAtMs: 0,
  },
  {
    id: 'builtin_high_likes_audio',
    accountScope: '',
    directoryId: '',
    name: '高赞精采补音频',
    presetKind: 'high_likes_audio',
    isBuiltin: true,
    config: {
      recentDays: 7,
      maxCount: 30,
      minLikes: 0,
      historyBackfillMode: false,
      translateWithAiOnly: false,
      autoTriggerBackfill: true,
      minLikesForAudio: 500,
      fieldGroup: 'all',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    },
    createdAtMs: 1,
    updatedAtMs: 1,
  },
  {
    id: 'builtin_history_deep',
    accountScope: '',
    directoryId: '',
    name: '历史深挖',
    presetKind: 'history_deep',
    isBuiltin: true,
    config: {
      recentDays: 30,
      maxCount: 200,
      minLikes: 100,
      historyBackfillMode: true,
      translateWithAiOnly: false,
      autoTriggerBackfill: false,
      minLikesForAudio: 0,
      fieldGroup: 'all',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    },
    createdAtMs: 2,
    updatedAtMs: 2,
  },
];

export async function fetchLibraryImportPresetsApi(directoryId: string): Promise<{
  readonly ok: boolean;
  readonly presets: readonly LibraryImportPresetRecord[];
}> {
  const qs = new URLSearchParams({ directoryId });
  return (await requireClient().get(PLUGIN_ID, `/library/import-presets?${qs.toString()}`)) as {
    readonly ok: boolean;
    readonly presets: readonly LibraryImportPresetRecord[];
  };
}

export async function saveLibraryImportPresetApi(input: {
  readonly directoryId: string;
  readonly id?: string;
  readonly name?: string;
  readonly presetKind?: string;
  readonly config?: Partial<ImportPresetConfig>;
}): Promise<{
  readonly ok: boolean;
  readonly preset: LibraryImportPresetRecord;
  readonly presets: readonly LibraryImportPresetRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/import-presets/save', input)) as {
    readonly ok: boolean;
    readonly preset: LibraryImportPresetRecord;
    readonly presets: readonly LibraryImportPresetRecord[];
  };
}

export async function resetLibraryImportPresetsApi(input: {
  readonly directoryId: string;
  readonly id?: string;
}): Promise<{
  readonly ok: boolean;
  readonly presets: readonly LibraryImportPresetRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/import-presets/reset', input)) as {
    readonly ok: boolean;
    readonly presets: readonly LibraryImportPresetRecord[];
  };
}

export function formatSubsheetPlanKindLabel(
  kind: QuickImportJobMemberRecord['subsheetPlanKind'],
): string {
  switch (kind) {
    case 'create_new':
      return '新建';
    case 'same_name_disambiguated':
      return '同名';
    case 'zero_new_no_create':
      return '零新增';
    case 'blocked':
      return '阻断';
    case 'reuse_existing':
    default:
      return '沿用';
  }
}

export async function confirmQuickImportApi(input: {
  readonly jobId: string;
  readonly confirmSandboxTarget: boolean;
  readonly optionsFingerprint?: string;
  readonly expectedPageIds?: readonly string[];
}): Promise<{
  readonly ok: boolean;
  readonly job: QuickImportJobRecord;
  readonly serverNowMs?: number;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/confirm', input)) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
    readonly serverNowMs?: number;
  };
}

export async function pauseQuickImportJobApi(jobId: string): Promise<{
  readonly ok: boolean;
  readonly job: QuickImportJobRecord;
  readonly serverNowMs?: number;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/pause', { jobId })) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
    readonly serverNowMs?: number;
  };
}

export async function stopQuickImportJobApi(
  jobId: string,
  opts?: { readonly onlyIfUnconfirmed?: boolean },
): Promise<{
  readonly ok: boolean;
  readonly job: QuickImportJobRecord;
  readonly serverNowMs?: number;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/stop', {
    jobId,
    ...(opts?.onlyIfUnconfirmed ? { onlyIfUnconfirmed: true } : {}),
  })) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
    readonly serverNowMs?: number;
  };
}

export async function reconcileQuickImportJobApi(
  jobId: string,
): Promise<{ readonly ok: boolean; readonly job: QuickImportJobRecord }> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/reconcile', { jobId })) as {
    readonly ok: boolean;
    readonly job: QuickImportJobRecord;
  };
}

export async function resumeQuickImportJobApi(
  jobId: string,
  confirmResume: boolean,
): Promise<{ readonly ok: boolean; readonly job: QuickImportJobRecord }> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/resume', {
    jobId,
    confirmResume,
  })) as { readonly ok: boolean; readonly job: QuickImportJobRecord };
}

export async function dismissQuickImportSummariesApi(
  directoryId: string,
): Promise<{ readonly ok: boolean; readonly dismissed: number }> {
  return (await requireClient().post(PLUGIN_ID, '/library/quick-import/dismiss', {
    directoryId,
  })) as { readonly ok: boolean; readonly dismissed: number };
}

export function formatQuickImportJobStatusLabel(status: QuickImportJobStatus): string {
  switch (status) {
    case 'previewing':
      return '正在生成计划';
    case 'previewed':
      return '计划待确认';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已完成';
    case 'partial':
      return '部分完成';
    case 'pending_review':
      return '待核对';
    case 'stopped':
      return '已停止';
    case 'failed':
      return '执行异常';
  }
}

export function formatQuickImportMemberStatusLabel(status: QuickImportMemberStatus): string {
  switch (status) {
    case 'blocked':
      return '已阻断';
    case 'previewing':
      return '读取计划中';
    case 'previewed':
      return '计划就绪';
    case 'queued':
      return '排队等待';
    case 'running':
      return '写入核对中';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已确认';
    case 'partial':
      return '部分完成';
    case 'pending_review':
      return '待只读核对';
    case 'master_pending':
      return '仅母表待写回';
    case 'expired':
      return '预览已过期';
    case 'conflict':
      return '目标冲突';
    case 'stopped':
      return '已停止';
    case 'failed':
      return '失败';
  }
}

export function formatCheckStatusLabel(evalInfo: PageCheckEvaluation | null | undefined): {
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'muted';
} {
  if (!evalInfo) return { label: '查新未知', tone: 'muted' };
  switch (evalInfo.displayStatus) {
    case 'checked_today':
      return { label: '今日已查', tone: 'ok' };
    case 'unchecked_today':
      return { label: '今日未查', tone: 'muted' };
    case 'truncated':
      return { label: '达上限未全', tone: 'warn' };
    case 'pending_todo':
      return { label: '有待办', tone: 'warn' };
    case 'scope_unconfirmed':
      return { label: '范围未确认', tone: 'warn' };
    case 'unknown':
    default:
      return { label: '尚未查新', tone: 'muted' };
  }
}

export interface QuickImportServerClockAnchor {
  readonly serverNowMs: number;
  readonly clientWallMs: number;
}

export function resolveQuickImportEffectiveNowMs(
  anchor?: QuickImportServerClockAnchor | null,
  explicitNowMs?: number,
): number {
  if (typeof explicitNowMs === 'number' && Number.isFinite(explicitNowMs)) {
    return explicitNowMs;
  }
  if (anchor && Number.isFinite(anchor.serverNowMs) && Number.isFinite(anchor.clientWallMs)) {
    return anchor.serverNowMs + Math.max(0, Date.now() - anchor.clientWallMs);
  }
  return Date.now();
}

export function isQuickImportMemberPreviewExpired(
  _job: Pick<QuickImportJobRecord, 'updatedAtMs'>,
  member: Pick<QuickImportJobMemberRecord, 'status' | 'previewExpiresAtMs'>,
  nowMs: number = Date.now(),
): boolean {
  if (member.status === 'expired') return true;
  if (member.previewExpiresAtMs === null || member.previewExpiresAtMs === undefined) {
    return false;
  }
  return member.previewExpiresAtMs <= nowMs;
}

/**
 * Single source of truth for currently confirmable members in an unconfirmed quick-import plan.
 * Excludes failed, blocked, expired, stopped, conflict, and members missing a previewBatchId.
 * Uses explicit clock (or Date.now() in production); NEVER resurrects expired previews after 24h.
 */
export function getConfirmableQuickImportMembers(
  job: QuickImportJobRecord | null,
  nowMs: number = Date.now(),
): readonly QuickImportJobMemberRecord[] {
  if (!job || job.confirmedAtMs !== null || job.status !== 'previewed') {
    return [];
  }
  return job.members.filter(
    (m) =>
      m.status === 'previewed' &&
      Boolean(m.previewBatchId) &&
      !isQuickImportMemberPreviewExpired(job, m, nowMs),
  );
}

/**
 * Returns the earliest upcoming `previewExpiresAtMs` among currently confirmable members,
 * or `null` if none have a future expiry timestamp (used for one-shot expiry UI refresh).
 */
export function getEarliestConfirmablePreviewExpiryMs(
  job: QuickImportJobRecord | null,
  nowMs: number = Date.now(),
): number | null {
  const confirmable = getConfirmableQuickImportMembers(job, nowMs);
  let earliest: number | null = null;
  for (const m of confirmable) {
    if (m.previewExpiresAtMs === null || m.previewExpiresAtMs === undefined) continue;
    if (m.previewExpiresAtMs <= nowMs) continue;
    if (earliest === null || m.previewExpiresAtMs < earliest) {
      earliest = m.previewExpiresAtMs;
    }
  }
  return earliest;
}

function formatPlatformDisplayName(platform: string): string {
  switch (platform.toLowerCase()) {
    case 'facebook':
      return 'Facebook';
    case 'instagram':
      return 'Instagram';
    case 'youtube':
      return 'YouTube';
    case 'tiktok':
      return 'TikTok';
    default:
      return platform || '目标平台';
  }
}

export function classifyQuickImportFailureDisplay(
  member: Pick<QuickImportJobMemberRecord, 'platform' | 'lastError'>,
): {
  readonly kind: 'login' | 'verification' | 'error';
  readonly headline: string;
  readonly subtext: string;
} {
  const err = member.lastError ?? '';
  if (
    /安全验证|安全检查|双重验证|身份验证|核实身份|验证码|VERIFICATION_REQUIRED|captcha|checkpoint/i.test(
      err,
    )
  ) {
    return {
      kind: 'verification',
      headline: `需要完成 ${formatPlatformDisplayName(member.platform)} 安全验证`,
      subtext: '这次未能检查新贴。没有写入，仍为今日未查。请在浏览器核实页面状态后再试。',
    };
  }
  if (/需要登录|登录拦截|登录门禁|未登录|LOGIN_REQUIRED/i.test(err)) {
    return {
      kind: 'login',
      headline: `需要登录 ${formatPlatformDisplayName(member.platform)}`,
      subtext: '这次未能检查新贴。没有写入，仍为今日未查。',
    };
  }
  return {
    kind: 'error',
    headline: '本次未能完成查新',
    subtext: '这次未能检查新贴。没有写入，仍为今日未查。',
  };
}

export interface QuickImportSupersededConflict {
  readonly staleJobId: string;
  readonly message: string;
  readonly supersededPageIds: readonly string[];
  readonly supersededPageNames: readonly string[];
  readonly remainingPageIds: readonly string[];
  readonly remainingPageNames: readonly string[];
  readonly allCovered: boolean;
}

export function isQuickImportJobCompatibleWithModal(
  modal: {
    readonly directoryId?: string | null;
    readonly mode: QuickImportJobMode;
    readonly groupId?: string;
    readonly groupMemberPageIds?: readonly string[];
    readonly pageIds?: readonly string[];
    readonly recentDays: number;
    readonly maxCount: number;
    readonly rangeMode?: 'recent_days' | 'history_range';
    readonly dateFrom?: string;
    readonly dateTo?: string;
    readonly minLikes?: number;
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: BackfillFieldGroup;
    readonly minLikesForAudio?: number;
  },
  job: QuickImportJobRecord | null,
): boolean {
  if (!job) return false;
  if (modal.directoryId && job.directoryId !== modal.directoryId) return false;
  if (job.mode !== modal.mode) return false;
  if (job.maxCount !== modal.maxCount) return false;
  const isHistoryModal = modal.rangeMode === 'history_range';
  const isHistoryJob = Boolean(job.historyBackfillMode || (job.dateFrom && job.dateTo));
  if (isHistoryModal !== isHistoryJob) return false;
  if (isHistoryModal) {
    if ((job.dateFrom ?? '') !== (modal.dateFrom ?? '').trim()) return false;
    if ((job.dateTo ?? '') !== (modal.dateTo ?? '').trim()) return false;
  } else if (job.recentDays !== modal.recentDays) {
    return false;
  }
  if ((job.minLikes ?? 0) !== (modal.minLikes ?? 0)) return false;
  if (
    modal.translateWithAiOnly !== undefined &&
    Boolean(job.translateWithAiOnly) !== Boolean(modal.translateWithAiOnly)
  ) {
    return false;
  }
  if (modal.enrichOcr !== undefined && Boolean(job.enrichOcr) !== Boolean(modal.enrichOcr)) {
    return false;
  }
  if (modal.enrichAudio !== undefined && Boolean(job.enrichAudio) !== Boolean(modal.enrichAudio)) {
    return false;
  }
  if (
    modal.enrichAudio &&
    modal.audioTranslationEngine !== undefined &&
    (job.audioTranslationEngine ?? 'ai-studio') !== modal.audioTranslationEngine
  ) {
    return false;
  }
  if (
    modal.aiStudioModelId !== undefined &&
    (job.aiStudioModelId ?? '') !== modal.aiStudioModelId
  ) {
    return false;
  }
  if (
    modal.aiStudioThinkingLevel !== undefined &&
    (job.aiStudioThinkingLevel ?? 'Low') !== modal.aiStudioThinkingLevel
  ) {
    return false;
  }
  if (
    modal.enrichOcr &&
    modal.enrichAudio &&
    modal.skipVideoCoverOcrWhenAudioEnabled !== undefined &&
    job.skipVideoCoverOcrWhenAudioEnabled !== undefined &&
    Boolean(job.skipVideoCoverOcrWhenAudioEnabled) !==
      Boolean(modal.skipVideoCoverOcrWhenAudioEnabled)
  ) {
    return false;
  }
  if (
    modal.autoTriggerBackfill !== undefined &&
    Boolean(job.autoTriggerBackfill) !== Boolean(modal.autoTriggerBackfill)
  ) {
    return false;
  }
  if (
    modal.autoTriggerBackfill &&
    modal.backfillFieldGroup !== undefined &&
    (job.backfillFieldGroup ?? 'both') !== modal.backfillFieldGroup
  ) {
    return false;
  }
  if (
    modal.autoTriggerBackfill &&
    modal.minLikesForAudio !== undefined &&
    (job.minLikesForAudio ?? 0) !== modal.minLikesForAudio
  ) {
    return false;
  }
  if (modal.mode === 'group_unchecked' || modal.mode === 'group_all') {
    if (!modal.groupId || job.groupId !== modal.groupId) return false;
    if (modal.groupMemberPageIds && modal.groupMemberPageIds.length > 0) {
      const allowedGroup = new Set(modal.groupMemberPageIds);
      if (!job.members.every((m) => allowedGroup.has(m.pageId))) return false;
    }
    return true;
  }
  if (modal.groupId && job.groupId !== modal.groupId) return false;
  if (modal.pageIds && modal.pageIds.length > 0) {
    const allowed = new Set(modal.pageIds);
    if (job.members.length === 0) return false;
    if (modal.mode === 'single_page') {
      if (modal.pageIds.length !== 1) return false;
      if (!job.members.every((m) => m.pageId === modal.pageIds?.[0])) return false;
    } else if (!job.members.every((m) => allowed.has(m.pageId))) {
      return false;
    }
  }
  return true;
}

export function isPreviewAlreadyConfirmedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('PREVIEW_ALREADY_CONFIRMED');
}

function asStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

export function parseSupersededConflictError(
  err: unknown,
  staleJob: QuickImportJobRecord,
): QuickImportSupersededConflict | null {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
  const detailsObj =
    err &&
    typeof err === 'object' &&
    'details' in err &&
    err.details &&
    typeof err.details === 'object'
      ? (err.details as Record<string, unknown>)
      : null;
  const isSuperseded =
    code === 'GROUP_PLAN_SUPERSEDED' ||
    detailsObj?.code === 'GROUP_PLAN_SUPERSEDED' ||
    msg.includes('GROUP_PLAN_SUPERSEDED');
  if (!isSuperseded) return null;

  const supersededPageIds = asStringArray(detailsObj?.supersededPageIds);
  const supersededPageNames = asStringArray(detailsObj?.supersededPageNames);
  const remainingPageIds = asStringArray(detailsObj?.remainingPageIds);
  const remainingPageNames = asStringArray(detailsObj?.remainingPageNames);
  const allCovered =
    typeof detailsObj?.allCovered === 'boolean'
      ? detailsObj.allCovered
      : remainingPageIds.length === 0 && msg.includes('今天已全部查完');
  return {
    staleJobId: staleJob.id,
    message: msg.replace(/^GROUP_PLAN_SUPERSEDED:\s*/, ''),
    supersededPageIds,
    supersededPageNames,
    remainingPageIds,
    remainingPageNames,
    allCovered,
  };
}
