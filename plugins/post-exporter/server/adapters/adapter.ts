import type {
  PluginBrowserSessionHandle,
  PluginTabWorkerHandle,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../../src/shared/plugin-sdk.js';
import { DEFAULT_BUSINESS_TIMEZONE, formatBusinessCalendarYmd, type ExportMode } from '../types.js';

export type AdapterExtractStatus =
  'OK' | 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED' | 'NOT_SUPPORTED' | 'ERROR';

export type CrawlStopReason =
  | 'date_boundary'
  | 'exhausted'
  | 'no_new_early_stop'
  | 'scroll_cap'
  | 'max_count_cap'
  | 'timeout'
  | 'total_timeout'
  | 'auth_gate'
  | 'stopped'
  | 'error';

export interface CrawlCoverageSummary {
  readonly stopReason: CrawlStopReason;
  readonly coverageStatus: 'complete' | 'truncated' | 'incomplete';
  readonly earliestFoundPublishedAtIso: string | null;
  readonly requestedDateFromIso: string | null;
  readonly pendingDateGapFromIso: string | null;
  readonly pendingDateGapToIso: string | null;
  readonly seenPostCount?: number;
  readonly resumeBoundaryEpochMs?: number | null;
  readonly continueRangeHint?: {
    readonly dateFrom: string;
    readonly dateTo: string;
    readonly timeZone: string;
  } | null;
}

function toBusinessDateYmd(
  epochMs: number | null | undefined,
  timeZone: string = DEFAULT_BUSINESS_TIMEZONE,
): string | null {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return null;
  return formatBusinessCalendarYmd(epochMs, timeZone);
}

/**
 * Classifies truthful crawl coverage from the actual termination reason + found timestamps.
 * NEVER marks `complete` solely from `earliestFoundPublishedAtIso`; ONLY `date_boundary` or
 * `exhausted` qualifies as full coverage for the requested window.
 * Uses business calendar dates (`Asia/Shanghai` by default) rather than slicing UTC strings.
 */
export function evaluateCrawlCoverageSummary(params: {
  readonly stopReason: CrawlStopReason;
  readonly posts: readonly Pick<UnifiedPostRecord, 'publishedAtIso' | 'publishedAtEpochMs'>[];
  readonly requestedDateFromMs: number | null;
  readonly requestedDateToMs?: number | null;
  readonly timeZone?: string;
}): CrawlCoverageSummary {
  const { stopReason, posts, requestedDateFromMs } = params;
  const timeZone = params.timeZone ?? DEFAULT_BUSINESS_TIMEZONE;
  let earliestMs: number | null = null;
  let earliestIso: string | null = null;
  for (const p of posts) {
    const ms =
      typeof p.publishedAtEpochMs === 'number' && Number.isFinite(p.publishedAtEpochMs)
        ? p.publishedAtEpochMs
        : p.publishedAtIso
          ? Date.parse(p.publishedAtIso)
          : NaN;
    if (!Number.isFinite(ms)) continue;
    if (earliestMs === null || ms < earliestMs) {
      earliestMs = ms;
      earliestIso = p.publishedAtIso || new Date(ms).toISOString();
    }
  }

  const coverageStatus: CrawlCoverageSummary['coverageStatus'] =
    stopReason === 'date_boundary' || stopReason === 'exhausted'
      ? 'complete'
      : stopReason === 'max_count_cap'
        ? 'truncated'
        : 'incomplete';

  const requestedDateFromIso = toBusinessDateYmd(requestedDateFromMs, timeZone);
  let pendingDateGapFromIso: string | null = null;
  let pendingDateGapToIso: string | null = null;

  if (coverageStatus !== 'complete' && requestedDateFromIso) {
    pendingDateGapFromIso = requestedDateFromIso;
    if (earliestMs !== null && requestedDateFromMs !== null && earliestMs >= requestedDateFromMs) {
      pendingDateGapToIso = toBusinessDateYmd(earliestMs, timeZone);
    } else if (earliestMs === null) {
      pendingDateGapToIso = toBusinessDateYmd(params.requestedDateToMs ?? Date.now(), timeZone);
    }
  }

  const continueRangeHint =
    pendingDateGapFromIso && pendingDateGapToIso
      ? {
          dateFrom: pendingDateGapFromIso,
          dateTo: pendingDateGapToIso,
          timeZone,
        }
      : null;

  return {
    stopReason,
    coverageStatus,
    earliestFoundPublishedAtIso: earliestIso,
    requestedDateFromIso,
    pendingDateGapFromIso,
    pendingDateGapToIso,
    seenPostCount: posts.length,
    resumeBoundaryEpochMs: earliestMs,
    continueRangeHint,
  };
}

export interface AdapterCheckpointSnapshot {
  readonly round: number;
  readonly posts: readonly UnifiedPostRecord[];
  readonly attributionConflicts?: readonly UnifiedPostRecord[];
  readonly resolvedTargetOwnerId?: string | null;
  readonly converged: boolean;
  readonly stopReason?: CrawlStopReason;
  readonly coverage?: CrawlCoverageSummary;
}

export interface AdapterExtractInput {
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly onlyReels?: boolean;
  readonly session: PluginBrowserSessionHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number, progressToken?: string) => void;
  readonly onCheckpoint?: (snapshot: AdapterCheckpointSnapshot) => void;
}

export interface TabWorkerTimingOptions {
  readonly initialSettleMs?: number;
  readonly scrollWaitMs?: number;
  readonly tiktokHydrationPollIntervalMs?: number;
  readonly tiktokHydrationTimeoutMs?: number;
  readonly tiktokScrollWaitMinMs?: number;
  readonly tiktokScrollWaitMaxMs?: number;
  readonly ytRequestDelayMinMs?: number;
  readonly ytRequestDelayMaxMs?: number;
  readonly igPageDelayMinMs?: number;
  readonly igPageDelayMaxMs?: number;
}

export interface TabWorkerAdapterExtractInput {
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly minLikes?: number;
  readonly onlyReels?: boolean;
  readonly handle: PluginTabWorkerHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number, progressToken?: string) => void;
  readonly onCheckpoint?: (snapshot: AdapterCheckpointSnapshot) => void;
  readonly navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>;
  readonly useIgWebApi?: boolean;
  readonly timing?: TabWorkerTimingOptions;
  readonly knownPostIds?: ReadonlySet<string>;
  readonly knownStopThreshold?: number;
}

export interface AdapterExtractResult {
  readonly status: AdapterExtractStatus;
  readonly posts: UnifiedPostRecord[];
  readonly attributionConflicts?: UnifiedPostRecord[];
  readonly resolvedTargetOwnerId?: string | null;
  readonly partialRecoverable?: boolean;
  readonly stopReason?: CrawlStopReason;
  readonly coverage?: CrawlCoverageSummary;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly warnings: string[];
}

export interface PlatformPostAdapter {
  readonly platform: PostPlatform;
  readonly phase: 1 | 2;
  readonly enabled: boolean;
  readonly supportedModes?: readonly ExportMode[];
  readonly resolveInitialUrl?: (targetUrl: string) => string;
  extract(input: AdapterExtractInput): Promise<AdapterExtractResult>;
  extractWithTabWorker?(input: TabWorkerAdapterExtractInput): Promise<AdapterExtractResult>;
}
