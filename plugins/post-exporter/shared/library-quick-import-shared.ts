import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';

export const DEFAULT_QUICK_IMPORT_RECENT_DAYS = 7;
export const DEFAULT_QUICK_IMPORT_MAX_COUNT = 30;
export const QUICK_IMPORT_MIN_RECENT_DAYS = 1;
export const QUICK_IMPORT_MAX_RECENT_DAYS = 3650;
export const QUICK_IMPORT_MIN_MAX_COUNT = 1;
export const QUICK_IMPORT_MAX_MAX_COUNT = 2000;

export interface QuickImportScopePrefs {
  readonly recentDays: number;
  readonly maxCount: number;
}

export interface QuickImportEnrichOptions {
  readonly autoEnrich: boolean;
  readonly rehostImages: false;
  readonly translateText: boolean;
  readonly ocrImages: boolean;
  readonly translateOcr: boolean;
  readonly transcribeAudio: boolean;
  readonly targetLang: 'zh-CN';
  readonly textTranslationEngine?: 'ai-studio';
  readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly disallowGoogleFallback?: true;
  readonly disallowGoogleFallbackForAudio?: true;
}

export type QuickImportEnrichDisabledOptions = QuickImportEnrichOptions;

export interface QuickImportSinglePageOptions {
  readonly recentDays: number | null;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string;
  readonly historyBackfillMode?: boolean;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: false;
  readonly duplicatePolicy: 'skip';
  readonly enrich: QuickImportEnrichOptions;
  readonly profileIds: string[];
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: 'audio' | 'zh' | 'both' | 'ocr' | 'all';
  readonly minLikesForAudio?: number;
}

export function clampQuickImportScopePrefs(input?: {
  readonly recentDays?: number | null;
  readonly maxCount?: number | null;
}): QuickImportScopePrefs {
  const rawDays =
    typeof input?.recentDays === 'number' && Number.isFinite(input.recentDays)
      ? Math.trunc(input.recentDays)
      : DEFAULT_QUICK_IMPORT_RECENT_DAYS;
  const rawCount =
    typeof input?.maxCount === 'number' && Number.isFinite(input.maxCount)
      ? Math.trunc(input.maxCount)
      : DEFAULT_QUICK_IMPORT_MAX_COUNT;
  return {
    recentDays: Math.min(
      QUICK_IMPORT_MAX_RECENT_DAYS,
      Math.max(QUICK_IMPORT_MIN_RECENT_DAYS, rawDays),
    ),
    maxCount: Math.min(QUICK_IMPORT_MAX_MAX_COUNT, Math.max(QUICK_IMPORT_MIN_MAX_COUNT, rawCount)),
  };
}

/**
 * Strictly constructs append-only quick-import options for D2:
 * - duplicatePolicy = 'skip' (NEVER update_metrics / overwrite_all)
 * - minLikes = 0, onlyReels = false
 * - By default ALL enrich/OCR/translate/audio flags are OFF.
 * - When `opts.translateWithAiOnly === true`, enables ONLY AI Studio post text translation
 *   with `disallowGoogleFallback: true` (ZERO Google Translate calls across preview/execute/retry/resume).
 */
export function buildQuickImportUpdateOptions(
  recentDays: number,
  maxCount: number,
  opts?: {
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly dateFrom?: string | null;
    readonly dateTo?: string | null;
    readonly timeZone?: string | null;
    readonly minLikes?: number;
    readonly historyBackfillMode?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: 'audio' | 'zh' | 'both' | 'ocr' | 'all';
    readonly minLikesForAudio?: number;
  },
): QuickImportSinglePageOptions {
  const clamped = clampQuickImportScopePrefs({ recentDays, maxCount });
  const dateFrom = opts?.dateFrom?.trim() || null;
  const dateTo = opts?.dateTo?.trim() || null;
  const hasExplicitRange = Boolean(dateFrom && dateTo);
  const historyBackfillMode = Boolean(opts?.historyBackfillMode || hasExplicitRange);
  const minLikes = Math.max(0, Math.trunc(opts?.minLikes ?? 0));
  const aiOnly = opts?.translateWithAiOnly === true;
  const enrichOcr = Boolean(opts?.enrichOcr);
  const enrichAudio = Boolean(opts?.enrichAudio);
  const anyEnrich = aiOnly || enrichOcr || enrichAudio;
  const audioEngine = opts?.audioTranslationEngine ?? 'ai-studio';
  return {
    recentDays: hasExplicitRange ? null : clamped.recentDays,
    ...(hasExplicitRange
      ? { dateFrom, dateTo, timeZone: opts?.timeZone?.trim() || 'Asia/Shanghai' }
      : {}),
    ...(historyBackfillMode ? { historyBackfillMode: true } : {}),
    maxCount: clamped.maxCount,
    minLikes,
    onlyReels: false,
    duplicatePolicy: 'skip',
    enrich: anyEnrich
      ? {
          autoEnrich: true,
          rehostImages: false,
          translateText: aiOnly,
          ocrImages: enrichOcr,
          translateOcr: enrichOcr,
          transcribeAudio: enrichAudio,
          targetLang: 'zh-CN',
          textTranslationEngine: 'ai-studio',
          audioTranslationEngine: audioEngine,
          ...(opts?.aiStudioModelId?.trim()
            ? { aiStudioModelId: opts.aiStudioModelId.trim() }
            : {}),
          ...(opts?.aiStudioThinkingLevel
            ? { aiStudioThinkingLevel: opts.aiStudioThinkingLevel }
            : {}),
          ...(opts?.skipVideoCoverOcrWhenAudioEnabled !== undefined
            ? { skipVideoCoverOcrWhenAudioEnabled: opts.skipVideoCoverOcrWhenAudioEnabled }
            : {}),
          ...(audioEngine !== 'google' ? { disallowGoogleFallback: true } : {}),
          ...(audioEngine === 'ai-studio' ? { disallowGoogleFallbackForAudio: true } : {}),
        }
      : {
          autoEnrich: false,
          rehostImages: false,
          translateText: false,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: false,
          targetLang: 'zh-CN',
        },
    profileIds: [],
    ...(opts?.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(opts?.backfillFieldGroup ? { backfillFieldGroup: opts.backfillFieldGroup } : {}),
    ...(opts?.minLikesForAudio !== undefined && opts.minLikesForAudio > 0
      ? { minLikesForAudio: Math.trunc(opts.minLikesForAudio) }
      : {}),
  };
}

/**
 * Formats an epoch millisecond timestamp into a local calendar YYYY-MM-DD string.
 * Uses Intl.DateTimeFormat with the device timezone (or explicit `timeZone` for deterministic tests).
 * NEVER uses UTC `toISOString().slice(0, 10)` as a local calendar date.
 */
export function formatLocalCalendarYmd(epochMs: number, timeZone?: string): string {
  const safeMs = Number.isFinite(epochMs) ? epochMs : Date.now();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });
  const parts = fmt.formatToParts(new Date(safeMs));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  if (year && month && day) {
    return `${year}-${month}-${day}`;
  }
  const d = new Date(safeMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function isSameLocalCalendarDay(aMs: number, bMs: number, timeZone?: string): boolean {
  return formatLocalCalendarYmd(aMs, timeZone) === formatLocalCalendarYmd(bMs, timeZone);
}

/**
 * Collision key for detecting two pages pointing at the exact same Google Sheet file AND tab gid.
 * Distinct files that both happen to use `gid=0` produce distinct keys (`fileA::0` vs `fileB::0`).
 */
export function computeSubsheetCollisionKey(
  spreadsheetId: string,
  sheetGid: number | null,
): string | null {
  const id = spreadsheetId.trim();
  if (!id || sheetGid === null || !Number.isInteger(sheetGid) || sheetGid < 0) {
    return null;
  }
  return `${id}::${sheetGid}`;
}

export type WatchGroupMemberStatus =
  'valid' | 'rebound' | 'removed' | 'source_changed' | 'unlinked';

export type PageCheckCoverageStatus = 'complete' | 'truncated' | 'incomplete';

export type PageCheckDisplayStatus =
  | 'checked_today'
  | 'unchecked_today'
  | 'truncated'
  | 'pending_todo'
  | 'scope_unconfirmed'
  | 'unknown';

export interface PageCheckHistoryRecord {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly lastCheckedAtMs: number;
  readonly lastCheckedLocalYmd: string;
  readonly coverageStatus: PageCheckCoverageStatus;
  readonly checkedRecentDays: number;
  readonly checkedMaxCount: number;
  readonly addedCount: number;
  readonly candidateCount: number;
  readonly truncated: boolean;
  readonly lastGroupJobId: string | null;
  readonly lastBatchId: string | null;
  readonly updatedAtMs: number;
}

export interface PageCheckEvaluation {
  readonly displayStatus: PageCheckDisplayStatus;
  readonly checkedTodayForScope: boolean;
  readonly hasPendingTodo: boolean;
  readonly pendingTodoReason: string | null;
  readonly pendingTodoJobId: string | null;
  readonly pendingTodoBatchId: string | null;
  readonly hasGapWarning: boolean;
  readonly gapWarningText: string | null;
  readonly history: PageCheckHistoryRecord | null;
}

export interface WatchGroupMemberRecord {
  readonly groupId: string;
  readonly pageId: string;
  readonly sortOrder: number;
  readonly snapshotPlatform: PostPlatform;
  readonly snapshotPageName: string;
  readonly snapshotCanonicalPageKey: string;
  readonly snapshotSubSpreadsheetId: string;
  readonly snapshotSubSheetGid: number | null;
  readonly snapshotSubBindingSignature: string;
  readonly snapshotBindingGeneration: number;
  readonly status: WatchGroupMemberStatus;
  readonly statusReason: string | null;
  readonly currentPageName: string | null;
  readonly currentPlatform: PostPlatform | null;
  readonly currentSubBindingSignature: string | null;
  readonly currentBindingGeneration: number | null;
  readonly checkEval: PageCheckEvaluation | null;
  readonly addedAtMs: number;
}

export interface WatchGroupRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly name: string;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly memberCount: number;
  readonly validMemberCount: number;
  readonly needsReviewCount: number;
  readonly uncheckedTodayCount: number;
  readonly pendingTodoCount: number;
  readonly members: readonly WatchGroupMemberRecord[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type QuickImportJobMode =
  'group_unchecked' | 'group_all' | 'manual_selection' | 'single_page';

export type QuickImportJobStatus =
  | 'previewing'
  | 'previewed'
  | 'running'
  | 'paused'
  | 'completed'
  | 'partial'
  | 'pending_review'
  | 'stopped'
  | 'failed';

export type QuickImportMemberStatus =
  | 'blocked'
  | 'previewing'
  | 'previewed'
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'partial'
  | 'pending_review'
  | 'master_pending'
  | 'expired'
  | 'conflict'
  | 'stopped'
  | 'failed';

export interface QuickImportMemberMetrics {
  readonly previewReadRequests: number;
  readonly confirmReadRequests: number;
  readonly confirmWriteRequests: number;
  readonly reconcileReadRequests: number;
  readonly quotaWaitCount: number;
  readonly quotaWaitMs: number;
  readonly candidateFetchCalls: number;
  readonly enrichCalls: number;
}

export function createEmptyQuickImportMetrics(): QuickImportMemberMetrics {
  return {
    previewReadRequests: 0,
    confirmReadRequests: 0,
    confirmWriteRequests: 0,
    reconcileReadRequests: 0,
    quotaWaitCount: 0,
    quotaWaitMs: 0,
    candidateFetchCalls: 0,
    enrichCalls: 0,
  };
}

export interface QuickImportMemberConflictItem {
  readonly kind: string;
  readonly postId: string;
  readonly postUrl: string;
  readonly sheetRowNumber: number | null;
  readonly message: string;
}

export type QuickImportSubsheetPlanKind =
  'reuse_existing' | 'create_new' | 'same_name_disambiguated' | 'zero_new_no_create' | 'blocked';

export type QuickImportProvisionStatus =
  | 'planned'
  | 'creating'
  | 'created_unbound'
  | 'create_unknown'
  | 'appended_unbound'
  | 'binding_unknown'
  | 'bound_confirmed'
  | 'conflict'
  | 'stopped'
  | 'failed';

export interface QuickImportJobMemberRecord {
  readonly id: string;
  readonly jobId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PostPlatform;
  readonly sortOrder: number;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly status: QuickImportMemberStatus;
  readonly subsheetPlanKind?: QuickImportSubsheetPlanKind;
  readonly plannedSubSheetTitle?: string | null;
  readonly plannedMasterBindCell?: string | null;
  readonly provisionStatus?: QuickImportProvisionStatus | null;
  readonly createdSpreadsheetId?: string | null;
  readonly blockCode: string | null;
  readonly blockReason: string | null;
  readonly previewBatchId: string | null;
  readonly previewExpiresAtMs: number | null;
  readonly candidateFetchedAtMs: number | null;
  readonly candidateFetchedLocalYmd: string | null;
  readonly optionsFingerprint: string | null;
  readonly executionBatchId: string | null;
  readonly candidateCount: number;
  readonly duplicateCount: number;
  readonly plannedAppendCount: number;
  readonly confirmedAppendCount: number;
  readonly skippedCount: number;
  readonly conflictCount: number;
  readonly previewConflicts?: readonly QuickImportMemberConflictItem[];
  readonly truncated: boolean;
  readonly plannedMasterAction: string | null;
  readonly masterStatus: string | null;
  readonly subsheetStatus: string | null;
  readonly waitingReason: string | null;
  readonly lastError: string | null;
  readonly metrics: QuickImportMemberMetrics;
  readonly updatedAtMs: number;
}

export interface QuickImportJobSummary {
  readonly totalMembers: number;
  readonly blockedCount: number;
  readonly executableCount: number;
  readonly completedCount: number;
  readonly pendingCount: number;
  readonly failedCount: number;
  readonly conflictCount: number;
  readonly expiredCount: number;
  readonly truncatedCount: number;
  readonly plannedAppendTotal: number;
  readonly confirmedAppendTotal: number;
  readonly duplicateTotal: number;
  readonly earliestExpiresAtMs: number | null;
  readonly metrics: QuickImportMemberMetrics;
}

export interface QuickImportJobRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly directoryName: string;
  readonly masterSpreadsheetId: string;
  readonly masterSheetGid: number;
  readonly groupId: string | null;
  readonly groupNameSnapshot: string | null;
  readonly mode: QuickImportJobMode;
  readonly status: QuickImportJobStatus;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string | null;
  readonly minLikes?: number;
  readonly historyBackfillMode?: boolean;
  readonly translateWithAiOnly?: boolean;
  readonly enrichOcr?: boolean;
  readonly enrichAudio?: boolean;
  readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: 'audio' | 'zh' | 'both' | 'ocr' | 'all';
  readonly minLikesForAudio?: number;
  readonly autoCreateUnlinked?: boolean;
  readonly optionsFingerprint: string;
  readonly confirmedAtMs: number | null;
  readonly pauseRequested: boolean;
  readonly stopRequestedAtMs: number | null;
  readonly activeMemberId: string | null;
  readonly waitingReason: string | null;
  readonly lastError: string | null;
  readonly summaryDismissed: boolean;
  readonly summary: QuickImportJobSummary;
  readonly members: readonly QuickImportJobMemberRecord[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface QuickImportConfirmedResultRecord {
  readonly jobId: string;
  readonly memberId: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly postId: string;
  readonly sourceRecordId: string | null;
  readonly executionBatchId: string;
  readonly sortOrder: number;
  readonly confirmedAtMs: number;
}

export interface UnmatchedGroupResultItem {
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PostPlatform;
  readonly postId: string;
  readonly subBindingSignature: string;
  readonly executionBatchId: string;
  readonly reason: 'mirror_not_synced' | 'binding_drifted' | 'post_missing';
}

export function isFatalQuickImportGroupError(message: string): boolean {
  const m = message.toUpperCase();
  return (
    m.includes('ACCOUNT_CHANGED') ||
    m.includes('ACCOUNT_MISMATCH') ||
    m.includes('AUTH') ||
    m.includes('SANDBOX') ||
    m.includes('MASTER_ROW') ||
    m.includes('MASTER_HEADER') ||
    m.includes('MASTER_SHEET') ||
    m.includes('DIRECTORY_NOT_FOUND')
  );
}

export function isDeterministicQuickImportConflict(message: string): boolean {
  const m = message.toUpperCase();
  return (
    m.includes('BINDING_STALE') ||
    m.includes('SNAPSHOT_DRIFT') ||
    m.includes('HEADER_DRIFT') ||
    m.includes('CONFLICT') ||
    m.includes('MANUAL_EDIT') ||
    m.includes('FORMULA_PROTECTED') ||
    m.includes('PREVIEW_TARGET_MISMATCH')
  );
}

export interface ContinueHistoryUpdateOptions {
  readonly recentDays: null;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly timeZone: string;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly duplicatePolicy: 'skip';
  readonly enrich: QuickImportEnrichOptions;
  readonly profileIds: string[];
}

/**
 * Builds deterministic explicit-date-range options for "继续补历史" (resume historical gap)
 * without sliding the window across day boundaries or re-enabling Google Translate fallback.
 */
export function buildContinueHistoryUpdateOptions(params: {
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly maxCount?: number;
  readonly minLikes?: number;
  readonly onlyReels?: boolean;
  readonly timeZone?: string;
  readonly translateWithAiOnly?: boolean;
  readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
}): ContinueHistoryUpdateOptions {
  const clamped = clampQuickImportScopePrefs({
    recentDays: DEFAULT_QUICK_IMPORT_RECENT_DAYS,
    maxCount: params.maxCount ?? 200,
  });
  const base = buildQuickImportUpdateOptions(clamped.recentDays, clamped.maxCount, {
    ...(params.translateWithAiOnly !== undefined
      ? { translateWithAiOnly: params.translateWithAiOnly }
      : {}),
    ...(params.audioTranslationEngine
      ? { audioTranslationEngine: params.audioTranslationEngine }
      : {}),
    ...(params.aiStudioModelId?.trim() ? { aiStudioModelId: params.aiStudioModelId.trim() } : {}),
    ...(params.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: params.aiStudioThinkingLevel }
      : {}),
    ...(params.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: params.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
  });
  return {
    recentDays: null,
    dateFrom: params.dateFrom.trim(),
    dateTo: params.dateTo.trim(),
    timeZone: params.timeZone?.trim() || 'Asia/Shanghai',
    maxCount: clamped.maxCount,
    minLikes: Math.max(0, Math.trunc(params.minLikes ?? 0)),
    onlyReels: Boolean(params.onlyReels),
    duplicatePolicy: 'skip',
    enrich: base.enrich,
    profileIds: [],
  };
}

export interface PageProgressBreakdown {
  /** 本次新增（确认入库，可立即查看） */
  readonly newlyAddedCount: number;
  /** 今日查新状态（独立于历史覆盖） */
  readonly checkedTodayForScope: boolean;
  /** 历史覆盖状态：绝不仅凭最早日期或库存数量宣告完整 */
  readonly historyCoverage: {
    readonly status: PageCheckCoverageStatus;
    readonly stopReason: string | null;
    readonly earliestFoundPublishedAtIso: string | null;
    readonly requestedDateFromIso: string | null;
    readonly pendingDateGapFromIso: string | null;
    readonly pendingDateGapToIso: string | null;
  };
  /** 分项待增强计数 */
  readonly pendingEnrichment: {
    readonly missingTextTranslationCount: number;
    readonly missingOcrCount: number;
    readonly missingAudioCount: number;
  };
  /** 独立操作可用性 */
  readonly actions: {
    readonly canViewNewlyAdded: boolean;
    readonly canContinueHistory: boolean;
    readonly canBackfillMissingTranslation: boolean;
  };
  readonly explanation: string;
}

/**
 * Separates 本次新增, 今日查新, 历史覆盖, and 分项待增强 into distinct, truthful fields.
 * Never infers complete history coverage from earliest published date or inventory count alone.
 */
export function summarizePageProgressBreakdown(input: {
  readonly newlyAddedCount: number;
  readonly checkedTodayForScope: boolean;
  readonly coverageStatus: PageCheckCoverageStatus;
  readonly stopReason?: string | null;
  readonly earliestFoundPublishedAtIso?: string | null;
  readonly requestedDateFromIso?: string | null;
  readonly pendingDateGapFromIso?: string | null;
  readonly pendingDateGapToIso?: string | null;
  readonly missingTextTranslationCount: number;
  readonly missingOcrCount?: number;
  readonly missingAudioCount?: number;
}): PageProgressBreakdown {
  const newlyAddedCount = Math.max(0, Math.trunc(input.newlyAddedCount));
  const missingTextTranslationCount = Math.max(0, Math.trunc(input.missingTextTranslationCount));
  const missingOcrCount = Math.max(0, Math.trunc(input.missingOcrCount ?? 0));
  const missingAudioCount = Math.max(0, Math.trunc(input.missingAudioCount ?? 0));
  const pendingFrom = input.pendingDateGapFromIso ?? null;
  const pendingTo = input.pendingDateGapToIso ?? null;
  const isComplete = input.coverageStatus === 'complete';
  const canContinueHistory = !isComplete && Boolean(pendingFrom && pendingTo);
  const canBackfillMissingTranslation = missingTextTranslationCount > 0;
  const canViewNewlyAdded = newlyAddedCount > 0;

  const parts: string[] = [];
  if (newlyAddedCount > 0) parts.push(`本次新增 ${newlyAddedCount} 条`);
  parts.push(input.checkedTodayForScope ? '今日已查新' : '今日未查新');
  if (isComplete) {
    parts.push('历史范围已达止点');
  } else if (pendingFrom && pendingTo) {
    parts.push(`历史待补 ${pendingFrom}～${pendingTo}`);
  } else {
    parts.push('历史覆盖未完成（部分覆盖）');
  }
  const pendingItems: string[] = [];
  if (missingTextTranslationCount > 0) pendingItems.push(`待补译文 ${missingTextTranslationCount}`);
  if (missingOcrCount > 0) pendingItems.push(`待补识图 ${missingOcrCount}`);
  if (missingAudioCount > 0) pendingItems.push(`待补音频 ${missingAudioCount}`);
  if (pendingItems.length > 0) parts.push(pendingItems.join(' · '));

  return {
    newlyAddedCount,
    checkedTodayForScope: input.checkedTodayForScope,
    historyCoverage: {
      status: input.coverageStatus,
      stopReason: input.stopReason ?? null,
      earliestFoundPublishedAtIso: input.earliestFoundPublishedAtIso ?? null,
      requestedDateFromIso: input.requestedDateFromIso ?? null,
      pendingDateGapFromIso: pendingFrom,
      pendingDateGapToIso: pendingTo,
    },
    pendingEnrichment: {
      missingTextTranslationCount,
      missingOcrCount,
      missingAudioCount,
    },
    actions: {
      canViewNewlyAdded,
      canContinueHistory,
      canBackfillMissingTranslation,
    },
    explanation: parts.join(' · '),
  };
}
