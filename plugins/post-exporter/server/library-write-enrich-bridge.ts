import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';
import {
  buildQuickImportUpdateOptions,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportSinglePageOptions,
  type QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';

export type QuickImportAudioEngine = 'ai-studio' | 'notebooklm' | 'google';
export type QuickImportThinkingLevel = 'Minimal' | 'Low' | 'Medium' | 'High';

export function buildKnownPostIdsForIncrementalCrawl(params: {
  readonly platform: PostPlatform;
  readonly duplicatePolicy: 'update_metrics' | 'skip' | 'overwrite_all';
  readonly historyBackfillMode?: boolean;
  readonly exactIdCounts: ReadonlyMap<string, number>;
}): ReadonlySet<string> | undefined {
  if (params.duplicatePolicy !== 'skip' || params.historyBackfillMode === true) {
    return undefined;
  }
  const prefix = `pid:${params.platform}:`;
  const knownIds = new Set<string>();
  for (const [key, count] of params.exactIdCounts.entries()) {
    if (count <= 0 || !key.startsWith(prefix)) continue;
    const rawId = key.slice(prefix.length).trim();
    if (!rawId) continue;
    knownIds.add(rawId);
    if (rawId.startsWith('#') && rawId.length > 1) {
      knownIds.add(rawId.slice(1));
    }
  }
  return knownIds.size > 0 ? knownIds : undefined;
}

export function buildGroupImportEnrichOptionsBridge(params: {
  readonly recentDays: number;
  readonly maxCount: number;
  readonly translateWithAiOnly?: boolean;
  readonly enrichOcr?: boolean;
  readonly enrichAudio?: boolean;
  readonly audioTranslationEngine?: QuickImportAudioEngine;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly dateFrom?: string | null;
  readonly dateTo?: string | null;
  readonly timeZone?: string | null;
  readonly minLikes?: number;
  readonly historyBackfillMode?: boolean;
}): QuickImportSinglePageOptions {
  return buildQuickImportUpdateOptions(params.recentDays, params.maxCount, {
    ...(params.translateWithAiOnly ? { translateWithAiOnly: true } : {}),
    ...(params.enrichOcr ? { enrichOcr: true } : {}),
    ...(params.enrichAudio ? { enrichAudio: true } : {}),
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
    ...(params.dateFrom ? { dateFrom: params.dateFrom } : {}),
    ...(params.dateTo ? { dateTo: params.dateTo } : {}),
    ...(params.timeZone ? { timeZone: params.timeZone } : {}),
    ...(params.minLikes !== undefined ? { minLikes: params.minLikes } : {}),
    ...(params.historyBackfillMode ? { historyBackfillMode: true } : {}),
  });
}

export function buildCreateQuickImportJobPayload(params: {
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly groupId: string | null;
  readonly groupNameSnapshot: string | null;
  readonly mode: QuickImportJobMode;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly options: QuickImportSinglePageOptions;
  readonly isHistoryBackfill: boolean;
  readonly translateWithAiOnly: boolean;
  readonly enrichOcr: boolean;
  readonly enrichAudio: boolean;
  readonly audioTranslationEngine?: QuickImportAudioEngine;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: QuickImportThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly autoCreateUnlinked?: boolean;
  readonly optionsFingerprint: string;
  readonly nowMs: number;
  readonly candidates: ReadonlyArray<{
    readonly pageId: string;
    readonly pageName: string;
    readonly platform: PostPlatform;
    readonly sortOrder: number;
    readonly page: LibraryPageRecord | null;
    readonly subsheetPlanKind: QuickImportSubsheetPlanKind;
    readonly plannedSubSheetTitle?: string | null;
    readonly blockCode: string | null;
    readonly blockReason: string | null;
  }>;
}): Parameters<PostLibraryGroupImportStore['createJob']>[0] {
  const hasExecutable = params.candidates.some((c) => c.blockCode === null);
  return {
    accountScope: params.accountScope,
    directoryId: params.directory.id,
    directoryName: params.directory.name,
    masterSpreadsheetId: params.directory.spreadsheetId,
    masterSheetGid: params.masterSheetGid,
    groupId: params.groupId,
    groupNameSnapshot: params.groupNameSnapshot,
    mode: params.mode,
    status: hasExecutable ? 'previewing' : 'previewed',
    recentDays: params.recentDays,
    maxCount: params.maxCount,
    ...(params.options.dateFrom ? { dateFrom: params.options.dateFrom } : {}),
    ...(params.options.dateTo ? { dateTo: params.options.dateTo } : {}),
    ...(params.options.timeZone ? { timeZone: params.options.timeZone } : {}),
    ...(params.options.minLikes > 0 ? { minLikes: params.options.minLikes } : {}),
    ...(params.isHistoryBackfill ? { historyBackfillMode: true } : {}),
    translateWithAiOnly: params.translateWithAiOnly,
    ...(params.enrichOcr ? { enrichOcr: true } : {}),
    ...(params.enrichAudio ? { enrichAudio: true } : {}),
    ...(params.audioTranslationEngine
      ? { audioTranslationEngine: params.audioTranslationEngine }
      : {}),
    ...(params.aiStudioModelId ? { aiStudioModelId: params.aiStudioModelId } : {}),
    ...(params.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: params.aiStudioThinkingLevel }
      : {}),
    ...(params.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: params.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
    autoCreateUnlinked: params.autoCreateUnlinked !== false,
    optionsFingerprint: params.optionsFingerprint,
    waitingReason: hasExecutable ? '正在逐页读取候选贴文并生成真实计划（尚未写入）…' : null,
    nowMs: params.nowMs,
    members: params.candidates.map((c) => ({
      pageId: c.pageId,
      pageName: c.pageName,
      platform: c.platform,
      sortOrder: c.sortOrder,
      subSpreadsheetId: c.page?.subSheetSpreadsheetId ?? '',
      subSheetGid: c.page?.subSheetGid ?? null,
      subBindingSignature: c.page?.subBindingSignature ?? '',
      bindingGeneration: c.page?.bindingGeneration ?? 0,
      status: c.blockCode ? 'blocked' : 'previewing',
      subsheetPlanKind: c.subsheetPlanKind,
      plannedSubSheetTitle: c.plannedSubSheetTitle ?? null,
      blockCode: c.blockCode,
      blockReason: c.blockReason,
    })),
  };
}

export function buildJobQuickImportEnrichOptionsBridge(
  job: QuickImportJobRecord,
): QuickImportSinglePageOptions {
  return buildGroupImportEnrichOptionsBridge({
    recentDays: job.recentDays,
    maxCount: job.maxCount,
    ...(job.translateWithAiOnly ? { translateWithAiOnly: true } : {}),
    ...(job.enrichOcr ? { enrichOcr: true } : {}),
    ...(job.enrichAudio ? { enrichAudio: true } : {}),
    ...(job.audioTranslationEngine ? { audioTranslationEngine: job.audioTranslationEngine } : {}),
    ...(job.aiStudioModelId ? { aiStudioModelId: job.aiStudioModelId } : {}),
    ...(job.aiStudioThinkingLevel ? { aiStudioThinkingLevel: job.aiStudioThinkingLevel } : {}),
    ...(job.skipVideoCoverOcrWhenAudioEnabled !== undefined
      ? { skipVideoCoverOcrWhenAudioEnabled: job.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
    ...(job.dateFrom ? { dateFrom: job.dateFrom } : {}),
    ...(job.dateTo ? { dateTo: job.dateTo } : {}),
    ...(job.timeZone ? { timeZone: job.timeZone } : {}),
    ...(job.minLikes !== undefined ? { minLikes: job.minLikes } : {}),
    ...(job.historyBackfillMode ? { historyBackfillMode: true } : {}),
  });
}

export function markRemainingQueuedMembersStoppedBridge(params: {
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly accountScope: string;
  readonly jobId: string;
  readonly nowMs: number;
}): void {
  const job = params.groupImportStore.getJob(params.accountScope, params.jobId);
  if (!job) return;
  for (const m of job.members) {
    if (m.status === 'queued' || m.status === 'previewed' || m.status === 'previewing') {
      params.groupImportStore.updateMember(m.id, {
        status: 'stopped',
        waitingReason: null,
        lastError: '因整组停止未派发',
        nowMs: params.nowMs,
      });
    }
  }
}
