import type { LibraryPageRecord, LibraryPageStatusFilter } from './library-api.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import {
  DEFAULT_QUICK_IMPORT_MAX_COUNT,
  DEFAULT_QUICK_IMPORT_RECENT_DAYS,
  type PageCheckEvaluation,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type WatchGroupRecord,
} from './library-group-import-api.js';
import type { AiStudioThinkingLevel, PlatformId } from './types.js';

export type WatchGroupSubTab = 'all' | 'unchecked_today' | 'pending';

export interface GroupEditorModalState {
  readonly mode: 'create' | 'edit';
  readonly group: WatchGroupRecord | null;
  readonly initialPageIds: readonly string[];
}

export interface QuickImportSupersededConflictLike {
  readonly staleJobId: string;
  readonly message: string;
  readonly supersededPageIds: readonly string[];
  readonly supersededPageNames: readonly string[];
  readonly remainingPageIds: readonly string[];
  readonly remainingPageNames: readonly string[];
  readonly allCovered: boolean;
}

export interface QuickImportModalState {
  readonly modalSessionId: number;
  readonly directoryId: string | null;
  readonly mode: QuickImportJobMode;
  readonly title: string;
  readonly groupId?: string;
  readonly sourceGroupName?: string;
  readonly groupMemberPageIds?: readonly string[];
  readonly pageIds?: readonly string[];
  readonly targetCountHint: number;
  readonly hiddenSelectedCount: number;
  readonly gapWarningSummary: string | null;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly rangeMode?: 'recent_days' | 'history_range';
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly timeZone?: string;
  readonly minLikes?: number;
  readonly autoCreateUnlinked?: boolean;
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
  readonly job: QuickImportJobRecord | null;
  readonly previewing: boolean;
  readonly confirming: boolean;
  readonly cancelling?: boolean;
  readonly supersededConflict?: QuickImportSupersededConflictLike | null;
  readonly error: string | null;
}

export interface GroupResultReturnAnchor {
  readonly activeGroupId: string | null;
  readonly groupSubTab: WatchGroupSubTab;
  readonly dirSearch: string;
  readonly dirPlatform: PlatformId | '';
  readonly dirStatus: LibraryPageStatusFilter;
  readonly selectedPageIds: readonly string[];
  readonly scrollTop: number;
}

export interface OpenQuickImportModalOptions {
  readonly mode: QuickImportJobMode;
  readonly title: string;
  readonly groupId?: string;
  readonly pageIds?: readonly string[];
  readonly targetCountHint: number;
  readonly hiddenSelectedCount?: number;
  readonly recentDays?: number;
  readonly maxCount?: number;
  readonly rangeMode?: 'recent_days' | 'history_range';
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly timeZone?: string;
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
}

export interface QuickImportHistoryOptionsPatch {
  readonly rangeMode?: 'recent_days' | 'history_range';
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly minLikes?: number;
  readonly recentDays?: number;
  readonly maxCount?: number;
  readonly autoCreateUnlinked?: boolean;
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
}

export function formatHistoryYmdInTz(epochMs: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(epochMs));
  } catch {
    const d = new Date(epochMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
}

export function resolveDefaultHistoryDateRange(
  recentDays: number | undefined,
  timeZone?: string,
): { readonly dateFrom: string; readonly dateTo: string } {
  const now = Date.now();
  const daysBack = Math.max(1, Math.trunc(recentDays ?? 180) || 180);
  return {
    dateFrom: formatHistoryYmdInTz(now - daysBack * 86_400_000, timeZone),
    dateTo: formatHistoryYmdInTz(now, timeZone),
  };
}

export function computeGroupGapWarning(
  checkByPageId: Readonly<Record<string, PageCheckEvaluation>>,
  targetPageIds: readonly string[],
  recentDays: number,
): string | null {
  let gapCount = 0;
  for (const pid of targetPageIds) {
    const ev = checkByPageId[pid];
    if (ev?.hasGapWarning) gapCount += 1;
  }
  if (gapCount === 0) return null;
  return `有 ${gapCount} 个专页距上次成功查新已超过近 ${recentDays} 天窗口，可能存在窗口外缺口，可适当扩大天数后重新生成计划。`;
}

export function buildQuickImportModalInitialState(params: {
  readonly nextSessionId: number;
  readonly activeDirId: string | null;
  readonly opts: OpenQuickImportModalOptions;
  readonly groups: readonly WatchGroupRecord[];
  readonly checkByPageId: Readonly<Record<string, PageCheckEvaluation>>;
}): QuickImportModalState {
  const { nextSessionId, activeDirId, opts, groups, checkByPageId } = params;
  const days = opts.recentDays ?? DEFAULT_QUICK_IMPORT_RECENT_DAYS;
  const count = opts.maxCount ?? DEFAULT_QUICK_IMPORT_MAX_COUNT;
  const isGroupMode = opts.mode === 'group_unchecked' || opts.mode === 'group_all';
  const matchedGroup =
    opts.groupId && activeDirId
      ? (groups.find((g) => g.id === opts.groupId && g.directoryId === activeDirId) ?? null)
      : null;
  const groupMemberPageIds = matchedGroup ? matchedGroup.members.map((m) => m.pageId) : undefined;
  const gapIds = opts.pageIds ?? groupMemberPageIds ?? [];
  const effectiveRangeMode = opts.rangeMode ?? 'recent_days';
  const defaultHistoryDates =
    effectiveRangeMode === 'history_range'
      ? resolveDefaultHistoryDateRange(days, opts.timeZone)
      : null;
  const effectiveDateFrom = opts.dateFrom?.trim() || defaultHistoryDates?.dateFrom || undefined;
  const effectiveDateTo = opts.dateTo?.trim() || defaultHistoryDates?.dateTo || undefined;

  return {
    modalSessionId: nextSessionId,
    directoryId: activeDirId,
    mode: opts.mode,
    title: opts.title,
    ...(opts.groupId ? { groupId: opts.groupId } : {}),
    ...(matchedGroup ? { sourceGroupName: matchedGroup.name } : {}),
    ...(isGroupMode && groupMemberPageIds ? { groupMemberPageIds } : {}),
    ...(!isGroupMode && opts.pageIds ? { pageIds: [...opts.pageIds] } : {}),
    targetCountHint: opts.targetCountHint,
    hiddenSelectedCount: opts.hiddenSelectedCount ?? 0,
    gapWarningSummary: computeGroupGapWarning(checkByPageId, gapIds, days),
    recentDays: days,
    maxCount: count,
    rangeMode: effectiveRangeMode,
    ...(effectiveDateFrom ? { dateFrom: effectiveDateFrom } : {}),
    ...(effectiveDateTo ? { dateTo: effectiveDateTo } : {}),
    timeZone: opts.timeZone ?? 'Asia/Shanghai',
    minLikes: opts.minLikes ?? 0,
    ...(opts.translateWithAiOnly !== undefined
      ? { translateWithAiOnly: opts.translateWithAiOnly }
      : {}),
    ...(opts.enrichOcr !== undefined ? { enrichOcr: opts.enrichOcr } : {}),
    ...(opts.enrichAudio !== undefined ? { enrichAudio: opts.enrichAudio } : {}),
    audioTranslationEngine: opts.audioTranslationEngine ?? 'ai-studio',
    ...(opts.aiStudioModelId?.trim() ? { aiStudioModelId: opts.aiStudioModelId.trim() } : {}),
    ...(opts.aiStudioThinkingLevel ? { aiStudioThinkingLevel: opts.aiStudioThinkingLevel } : {}),
    skipVideoCoverOcrWhenAudioEnabled: opts.skipVideoCoverOcrWhenAudioEnabled ?? true,
    autoTriggerBackfill: opts.autoTriggerBackfill ?? false,
    backfillFieldGroup: opts.backfillFieldGroup ?? 'both',
    minLikesForAudio: opts.minLikesForAudio ?? 0,
    job: null,
    previewing: false,
    confirming: false,
    cancelling: false,
    supersededConflict: null,
    error: null,
  };
}

export function applyQuickImportHistoryOptionsPatch(
  prev: QuickImportModalState,
  patch: QuickImportHistoryOptionsPatch,
  checkByPageId: Readonly<Record<string, PageCheckEvaluation>>,
): QuickImportModalState {
  const nextRangeMode = patch.rangeMode ?? prev.rangeMode;
  const fallbackRange =
    nextRangeMode === 'history_range'
      ? resolveDefaultHistoryDateRange(patch.recentDays ?? prev.recentDays, prev.timeZone)
      : null;
  const resolvedDateFrom =
    patch.dateFrom !== undefined
      ? patch.dateFrom
      : prev.dateFrom?.trim() || fallbackRange?.dateFrom;
  const resolvedDateTo =
    patch.dateTo !== undefined ? patch.dateTo : prev.dateTo?.trim() || fallbackRange?.dateTo;
  return {
    ...prev,
    ...(patch.rangeMode === 'history_range' ? { translateWithAiOnly: true } : {}),
    ...patch,
    ...(nextRangeMode === 'history_range'
      ? {
          ...(resolvedDateFrom ? { dateFrom: resolvedDateFrom } : {}),
          ...(resolvedDateTo ? { dateTo: resolvedDateTo } : {}),
        }
      : {}),
    ...(patch.recentDays !== undefined
      ? {
          gapWarningSummary: computeGroupGapWarning(
            checkByPageId,
            prev.pageIds ?? prev.groupMemberPageIds ?? [],
            patch.recentDays,
          ),
        }
      : {}),
    ...(prev.job && prev.job.confirmedAtMs === null ? { job: null } : {}),
    previewing: false,
    supersededConflict: null,
    error: null,
  };
}

export function buildQuickImportPreviewSnapshot(params: {
  readonly activeDirId: string;
  readonly current: QuickImportModalState;
  readonly nextMode: QuickImportJobMode;
  readonly isGroupMode: boolean;
  readonly nextGroupId: string | undefined;
  readonly nextPageIds: readonly string[] | undefined;
}) {
  const { activeDirId, current, nextMode, isGroupMode, nextGroupId, nextPageIds } = params;
  const isHistoryMode = current.rangeMode === 'history_range';
  const fallbackHistoryDates = isHistoryMode
    ? resolveDefaultHistoryDateRange(current.recentDays, current.timeZone)
    : null;
  return {
    directoryId: activeDirId,
    mode: nextMode,
    ...(isGroupMode && nextGroupId ? { groupId: nextGroupId } : {}),
    ...(!isGroupMode && nextPageIds && nextPageIds.length > 0 ? { pageIds: [...nextPageIds] } : {}),
    ...(isHistoryMode
      ? {
          dateFrom: current.dateFrom?.trim() || fallbackHistoryDates?.dateFrom || '',
          dateTo: current.dateTo?.trim() || fallbackHistoryDates?.dateTo || '',
          timeZone: current.timeZone || 'Asia/Shanghai',
          historyBackfillMode: true,
        }
      : { recentDays: current.recentDays }),
    ...((current.minLikes ?? 0) > 0 ? { minLikes: current.minLikes } : {}),
    maxCount: current.maxCount,
    ...(current.autoCreateUnlinked !== undefined
      ? { autoCreateUnlinked: current.autoCreateUnlinked }
      : {}),
    ...(current.translateWithAiOnly ? { translateWithAiOnly: true } : {}),
    ...(current.enrichOcr ? { enrichOcr: true } : {}),
    ...(current.enrichAudio ? { enrichAudio: true } : {}),
    ...(current.audioTranslationEngine
      ? { audioTranslationEngine: current.audioTranslationEngine }
      : {}),
    ...(current.aiStudioModelId?.trim() ? { aiStudioModelId: current.aiStudioModelId.trim() } : {}),
    ...(current.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: current.aiStudioThinkingLevel }
      : {}),
    ...(current.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: current.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
    ...(current.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(current.autoTriggerBackfill && current.backfillFieldGroup
      ? { backfillFieldGroup: current.backfillFieldGroup }
      : {}),
    ...(current.autoTriggerBackfill &&
    current.minLikesForAudio !== undefined &&
    current.minLikesForAudio > 0
      ? { minLikesForAudio: current.minLikesForAudio }
      : {}),
  };
}

export function pruneSelectedPageIds(
  prev: ReadonlySet<string>,
  dirPages: readonly LibraryPageRecord[],
): ReadonlySet<string> | null {
  if (prev.size === 0 || dirPages.length === 0) return null;
  const validIds = new Set(dirPages.map((p) => p.id));
  let changed = false;
  for (const id of prev) {
    if (!validIds.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return null;
  const next = new Set<string>();
  for (const id of prev) {
    if (validIds.has(id)) next.add(id);
  }
  return next;
}
