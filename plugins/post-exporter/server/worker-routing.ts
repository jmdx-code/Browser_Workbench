import type {
  PluginBrowserSessionHandle,
  PluginHostSdk,
  PluginTabWorkerHandle,
  PostPlatform,
} from '../../../src/shared/plugin-sdk.js';
import type {
  AdapterCheckpointSnapshot,
  AdapterExtractResult,
  PlatformPostAdapter,
  TabWorkerAdapterExtractInput,
} from './adapters/adapter.js';
import { isRiskGateStopSignal, type CrawlRiskLedgerStore } from './crawl-risk-limits.js';
import type { PostExporterStore } from './store.js';
import {
  DEFAULT_PLATFORM_COOLDOWN_MS,
  DEFAULT_PLATFORM_MICRO_BREAK,
  computeInterTargetCooldownMs,
  computeMicroBreakMs,
  resolveWarmOriginUrlForPlatform,
  runTabWorkerSessionLoop,
  sleepWithSignal,
  type PlatformCooldownRange,
  type PlatformMicroBreakPolicy,
} from './tab-worker-session-loop.js';
import type { CarrierCapabilityRule, ExportMode } from './types.js';
import { runWorkerSessionLoop } from './worker-session-loop.js';

export {
  DEFAULT_PLATFORM_COOLDOWN_MS,
  DEFAULT_PLATFORM_MICRO_BREAK,
  computeInterTargetCooldownMs,
  computeMicroBreakMs,
  resolveWarmOriginUrlForPlatform,
  sleepWithSignal,
  type PlatformCooldownRange,
  type PlatformMicroBreakPolicy,
};

export const ALL_PLATFORMS: readonly PostPlatform[] = [
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
];

export interface WorkerDispatchPlan {
  readonly workerProfiles: string[];
  readonly reservedLegacyProfiles: string[];
}

export async function prepareWorkerProfiles(
  host: PluginHostSdk,
  candidates: readonly string[],
): Promise<WorkerDispatchPlan> {
  const tabWorkerIds: string[] = [];
  const legacyIds: string[] = [];
  for (const id of candidates) {
    if (host.workers?.isSupported(id)) {
      tabWorkerIds.push(id);
    } else {
      legacyIds.push(id);
    }
  }

  let reservedLegacyProfiles: string[] = [];
  if (legacyIds.length > 0) {
    const reservation = await host.workboard.tryReserve(legacyIds);
    reservedLegacyProfiles = reservation.reservedIds;
  }

  const allowedSet = new Set([...tabWorkerIds, ...reservedLegacyProfiles]);
  const ordered = candidates.filter((id) => allowedSet.has(id));
  const concurrency = Math.max(1, Math.min(ordered.length, host.workboard.getBrowserConcurrency()));
  return {
    workerProfiles: ordered.slice(0, concurrency),
    reservedLegacyProfiles,
  };
}

export async function resolveServiceReadyByPlatform(
  host: PluginHostSdk,
): Promise<ReadonlyMap<PostPlatform, readonly string[]>> {
  const out = new Map<PostPlatform, readonly string[]>();
  if (!host.services) return out;
  const snapshot = host.services.getSnapshot
    ? await host.services.getSnapshot(ALL_PLATFORMS).catch(() => null)
    : null;
  await Promise.all(
    ALL_PLATFORMS.map(async (platform) => {
      const readyIds = await host.services?.getReadyProfileIds(platform).catch((): string[] => []);
      if (readyIds && readyIds.length > 0) {
        out.set(platform, readyIds);
        return;
      }
      // Strict platform isolation after restart: if profiles explicitly enabled this platform in browser-services.json,
      // route to those enabled online profiles (never leak YouTube onto Facebook-only profiles)
      if (snapshot) {
        const enabledIds = snapshot.browsers
          .filter((b) => {
            const entry = b.services[platform];
            return b.online && entry?.enabled && entry.status !== 'error';
          })
          .map((b) => b.profileId);
        if (enabledIds.length > 0) {
          out.set(platform, enabledIds);
        }
      }
    }),
  );
  return out;
}

export interface ProfileTripInfo {
  readonly profileId: string;
  readonly reason: string;
  readonly gateStatus?: 'verification_required' | 'login_required';
}

export interface BuildPlatformRoutingOptions {
  readonly allowDeferredPlatformCarriers?: boolean;
}

export interface PlatformRoutingPlan<
  T extends { readonly itemId: string; readonly platform: PostPlatform },
> {
  readonly dispatchable: T[];
  readonly blocked: T[];
  readonly neededProfiles: string[];
  readonly setActiveWorkers: (workerProfiles: readonly string[]) => void;
  readonly addActiveWorker: (
    profileId: string,
    eligiblePlatforms: ReadonlySet<PostPlatform>,
  ) => { readonly added: boolean; readonly assignedPlatforms: readonly PostPlatform[] };
  readonly updateWorkerPlatforms: (
    profileId: string,
    eligiblePlatforms: ReadonlySet<PostPlatform>,
  ) => readonly PostPlatform[];
  readonly getPlatformsWithPendingWork: () => readonly PostPlatform[];
  readonly hasPendingWork: () => boolean;
  readonly hasAnyPendingOrInFlightWork: () => boolean;
  readonly getUnclaimedPendingCount: () => number;
  readonly drainUnservedPendingItems: () => readonly T[];
  readonly claimNextForProfile: (profileId: string) => T | undefined;
  readonly requeue: (
    item: T,
    opts?: { readonly countAsProfileRetry?: boolean; readonly fromProfileId?: string },
  ) => boolean;
  readonly markItemSettled: (itemId: string, profileId?: string) => void;
  readonly markWorkerExited: (profileId: string) => void;
  readonly isProfileTripped: (profileId: string) => boolean;
  readonly hasOtherHealthyProfileForPlatform: (
    platform: PostPlatform,
    excludeProfileId?: string,
  ) => boolean;
  readonly hasAnyHealthyWorkerWithPendingWork: () => boolean;
  readonly tripProfile: (
    profileId: string,
    reason: string,
    gateStatus?: 'verification_required' | 'login_required',
  ) => { readonly tripped: boolean; readonly orphanedItems: T[] };
  readonly waitForNextItem: (profileId: string, signal: AbortSignal) => Promise<boolean>;
  readonly getTrippedProfiles: () => ReadonlyMap<string, ProfileTripInfo>;
}

export function buildPlatformRoutingPlan<
  T extends { readonly itemId: string; readonly platform: PostPlatform },
>(
  specs: readonly T[],
  rules: readonly CarrierCapabilityRule[],
  onlineCandidates: readonly string[],
  requestedIds: readonly string[],
  serviceReadyByPlatform?: ReadonlyMap<PostPlatform, readonly string[]>,
  options?: BuildPlatformRoutingOptions,
): PlatformRoutingPlan<T> {
  const allowDeferred = Boolean(options?.allowDeferredPlatformCarriers);
  const hasActiveServiceReadiness = Boolean(
    serviceReadyByPlatform && [...serviceReadyByPlatform.values()].some((ids) => ids.length > 0),
  );
  const requestedSet = requestedIds.length > 0 ? new Set(requestedIds) : null;

  const allowedByPlatform = new Map<PostPlatform, Set<string>>();
  for (const platform of ALL_PLATFORMS) {
    if (requestedSet) {
      if (allowDeferred && hasActiveServiceReadiness) {
        const serviceReady = serviceReadyByPlatform?.get(platform) ?? [];
        allowedByPlatform.set(
          platform,
          new Set(serviceReady.filter((pid) => requestedSet.has(pid))),
        );
      } else {
        allowedByPlatform.set(platform, new Set(onlineCandidates));
      }
      continue;
    }
    const serviceReady = serviceReadyByPlatform?.get(platform);
    if (serviceReady && serviceReady.length > 0) {
      allowedByPlatform.set(platform, new Set(serviceReady));
      continue;
    }
    if (allowDeferred && hasActiveServiceReadiness) {
      allowedByPlatform.set(platform, new Set());
      continue;
    }
    const configured = rules.filter((r) => r.platforms[platform]).map((r) => r.profileId);
    if (configured.length > 0) {
      allowedByPlatform.set(platform, new Set(configured));
    } else {
      allowedByPlatform.set(platform, new Set(onlineCandidates));
    }
  }

  const dispatchable: T[] = [];
  const blocked: T[] = [];
  const pendingByPlatform = new Map<PostPlatform, T[]>();
  for (const spec of specs) {
    const allowed = allowedByPlatform.get(spec.platform);
    const hasOnlineCarrier = Boolean(allowed && onlineCandidates.some((pid) => allowed.has(pid)));
    if (hasOnlineCarrier) {
      dispatchable.push(spec);
    } else if (allowDeferred) {
      const list = pendingByPlatform.get(spec.platform) ?? [];
      list.push(spec);
      pendingByPlatform.set(spec.platform, list);
    } else {
      blocked.push(spec);
    }
  }

  const neededProfiles = onlineCandidates.filter((pid) =>
    dispatchable.some((s) => allowedByPlatform.get(s.platform)?.has(pid)),
  );
  const activeWorkers = new Set<string>(neededProfiles);
  const trippedProfiles = new Map<string, ProfileTripInfo>();
  const queue = [...dispatchable];
  const inFlightIds = new Map<
    string,
    { readonly platform: PostPlatform; readonly profileId: string }
  >();
  const requeuedItemIds = new Set<string>();
  const lastPlatformByProfile = new Map<string, PostPlatform>();
  const waiters = new Set<() => void>();

  const notifyWaiters = (): void => {
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const resolvePlatformsWithPending = (): Set<PostPlatform> => {
    const pendingPlats = new Set<PostPlatform>();
    for (const item of queue) {
      pendingPlats.add(item.platform);
    }
    for (const [plat, list] of pendingByPlatform.entries()) {
      if (list.length > 0) pendingPlats.add(plat);
    }
    return pendingPlats;
  };

  const movePendingPlatformItemsToQueue = (platforms: ReadonlySet<PostPlatform>): void => {
    for (const plat of platforms) {
      const deferred = pendingByPlatform.get(plat);
      if (!deferred || deferred.length === 0) continue;
      pendingByPlatform.delete(plat);
      for (const item of deferred) {
        if (!queue.some((existing) => existing.itemId === item.itemId)) {
          queue.push(item);
        }
      }
    }
  };

  const hasOtherHealthyProfileForPlatform = (
    platform: PostPlatform,
    excludeProfileId?: string,
  ): boolean => {
    const allowed = allowedByPlatform.get(platform);
    if (!allowed) return false;
    for (const pid of activeWorkers) {
      if (pid === excludeProfileId) continue;
      if (trippedProfiles.has(pid)) continue;
      if (allowed.has(pid)) return true;
    }
    return false;
  };

  const setActiveWorkers = (workerProfiles: readonly string[]): void => {
    activeWorkers.clear();
    for (const pid of workerProfiles) {
      if (!trippedProfiles.has(pid)) {
        activeWorkers.add(pid);
      }
    }
    notifyWaiters();
  };

  const addActiveWorker = (
    profileId: string,
    eligiblePlatforms: ReadonlySet<PostPlatform>,
  ): { readonly added: boolean; readonly assignedPlatforms: readonly PostPlatform[] } => {
    if (trippedProfiles.has(profileId) || activeWorkers.has(profileId)) {
      return { added: false, assignedPlatforms: [] };
    }
    if (requestedSet && !requestedSet.has(profileId)) {
      return { added: false, assignedPlatforms: [] };
    }
    const pendingPlats = resolvePlatformsWithPending();
    const assignedPlatforms = ALL_PLATFORMS.filter(
      (plat) => eligiblePlatforms.has(plat) && pendingPlats.has(plat),
    );
    if (assignedPlatforms.length === 0) {
      return { added: false, assignedPlatforms: [] };
    }
    for (const plat of assignedPlatforms) {
      let allowed = allowedByPlatform.get(plat);
      if (!allowed) {
        allowed = new Set<string>();
        allowedByPlatform.set(plat, allowed);
      }
      allowed.add(profileId);
    }
    activeWorkers.add(profileId);
    movePendingPlatformItemsToQueue(new Set(assignedPlatforms));
    notifyWaiters();
    return { added: true, assignedPlatforms };
  };

  const updateWorkerPlatforms = (
    profileId: string,
    eligiblePlatforms: ReadonlySet<PostPlatform>,
  ): readonly PostPlatform[] => {
    if (trippedProfiles.has(profileId) || !activeWorkers.has(profileId)) {
      return [];
    }
    const newlyAssigned: PostPlatform[] = [];
    const pendingToMove = new Set<PostPlatform>();
    for (const plat of ALL_PLATFORMS) {
      if (!eligiblePlatforms.has(plat)) continue;
      let allowed = allowedByPlatform.get(plat);
      if (!allowed) {
        allowed = new Set<string>();
        allowedByPlatform.set(plat, allowed);
      }
      if (!allowed.has(profileId)) {
        allowed.add(profileId);
        newlyAssigned.push(plat);
      }
      const deferred = pendingByPlatform.get(plat);
      if (deferred && deferred.length > 0) {
        pendingToMove.add(plat);
      }
    }
    if (pendingToMove.size > 0) {
      movePendingPlatformItemsToQueue(pendingToMove);
    }
    if (newlyAssigned.length > 0 || pendingToMove.size > 0) {
      notifyWaiters();
    }
    return newlyAssigned;
  };

  const getPlatformsWithPendingWork = (): readonly PostPlatform[] => {
    const seen = resolvePlatformsWithPending();
    return ALL_PLATFORMS.filter((plat) => seen.has(plat));
  };

  const hasPendingWork = (): boolean => {
    if (queue.length > 0) return true;
    for (const list of pendingByPlatform.values()) {
      if (list.length > 0) return true;
    }
    return false;
  };

  const hasAnyPendingOrInFlightWork = (): boolean => hasPendingWork() || inFlightIds.size > 0;

  const getUnclaimedPendingCount = (): number => {
    let total = queue.length;
    for (const list of pendingByPlatform.values()) {
      total += list.length;
    }
    return total;
  };

  const drainUnservedPendingItems = (): readonly T[] => {
    const drained: T[] = [];
    for (const plat of ALL_PLATFORMS) {
      const list = pendingByPlatform.get(plat);
      if (list && list.length > 0) {
        drained.push(...list);
      }
    }
    pendingByPlatform.clear();
    if (queue.length > 0) {
      drained.push(...queue.splice(0, queue.length));
    }
    notifyWaiters();
    return drained;
  };

  const claimNextForProfile = (profileId: string): T | undefined => {
    if (trippedProfiles.has(profileId)) return undefined;
    const lastPlatform = lastPlatformByProfile.get(profileId);
    let idx = -1;
    if (lastPlatform) {
      idx = queue.findIndex(
        (s) => s.platform === lastPlatform && allowedByPlatform.get(s.platform)?.has(profileId),
      );
    }
    if (idx < 0) {
      idx = queue.findIndex((s) => allowedByPlatform.get(s.platform)?.has(profileId));
    }
    if (idx < 0) return undefined;
    const [picked] = queue.splice(idx, 1);
    if (picked) {
      lastPlatformByProfile.set(profileId, picked.platform);
      inFlightIds.set(picked.itemId, { platform: picked.platform, profileId });
    }
    return picked;
  };

  const requeue = (
    item: T,
    opts?: { readonly countAsProfileRetry?: boolean; readonly fromProfileId?: string },
  ): boolean => {
    const cur = inFlightIds.get(item.itemId);
    if (cur && (!opts?.fromProfileId || cur.profileId === opts.fromProfileId)) {
      inFlightIds.delete(item.itemId);
    }
    if (opts?.countAsProfileRetry) {
      if (requeuedItemIds.has(item.itemId)) {
        notifyWaiters();
        return false;
      }
      requeuedItemIds.add(item.itemId);
    }
    if (!queue.some((existing) => existing.itemId === item.itemId)) {
      queue.unshift(item);
    }
    notifyWaiters();
    return true;
  };

  const markItemSettled = (itemId: string, profileId?: string): void => {
    const cur = inFlightIds.get(itemId);
    if (!cur) return;
    if (profileId && cur.profileId !== profileId) return;
    inFlightIds.delete(itemId);
    notifyWaiters();
  };

  const markWorkerExited = (profileId: string): void => {
    if (activeWorkers.delete(profileId)) {
      notifyWaiters();
    }
  };

  const isProfileTripped = (profileId: string): boolean => trippedProfiles.has(profileId);

  const hasAnyHealthyWorkerWithPendingWork = (): boolean => {
    for (const item of queue) {
      if (hasOtherHealthyProfileForPlatform(item.platform)) return true;
    }
    for (const entry of inFlightIds.values()) {
      if (hasOtherHealthyProfileForPlatform(entry.platform)) return true;
    }
    return false;
  };

  const tripProfile = (
    profileId: string,
    reason: string,
    gateStatus?: 'verification_required' | 'login_required',
  ): { readonly tripped: boolean; readonly orphanedItems: T[] } => {
    if (trippedProfiles.has(profileId)) {
      return { tripped: false, orphanedItems: [] };
    }
    trippedProfiles.set(profileId, {
      profileId,
      reason,
      ...(gateStatus ? { gateStatus } : {}),
    });
    activeWorkers.delete(profileId);

    const orphanedItems: T[] = [];
    if (!allowDeferred) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const candidate = queue[i];
        if (!candidate) continue;
        if (!hasOtherHealthyProfileForPlatform(candidate.platform)) {
          queue.splice(i, 1);
          orphanedItems.unshift(candidate);
        }
      }
    }
    notifyWaiters();
    return { tripped: true, orphanedItems };
  };

  const waitForNextItem = async (profileId: string, signal: AbortSignal): Promise<boolean> => {
    while (!signal.aborted && !trippedProfiles.has(profileId)) {
      if (queue.some((s) => allowedByPlatform.get(s.platform)?.has(profileId))) {
        return true;
      }
      let hasEligibleInFlight = false;
      for (const entry of inFlightIds.values()) {
        if (allowedByPlatform.get(entry.platform)?.has(profileId)) {
          hasEligibleInFlight = true;
          break;
        }
      }
      if (!hasEligibleInFlight) {
        return false;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          waiters.delete(wake);
          resolve();
        };
        const onAbort = () => wake();
        waiters.add(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    return false;
  };

  const getTrippedProfiles = (): ReadonlyMap<string, ProfileTripInfo> => trippedProfiles;

  return {
    dispatchable,
    blocked,
    neededProfiles,
    setActiveWorkers,
    addActiveWorker,
    updateWorkerPlatforms,
    getPlatformsWithPendingWork,
    hasPendingWork,
    hasAnyPendingOrInFlightWork,
    getUnclaimedPendingCount,
    drainUnservedPendingItems,
    claimNextForProfile,
    requeue,
    markItemSettled,
    markWorkerExited,
    isProfileTripped,
    hasOtherHealthyProfileForPlatform,
    hasAnyHealthyWorkerWithPendingWork,
    tripProfile,
    waitForNextItem,
    getTrippedProfiles,
  };
}

function createCompatSessionForMockAdapter(
  profileId: string,
  handle: PluginTabWorkerHandle,
  signal: AbortSignal,
): PluginBrowserSessionHandle {
  const emptyPage = {} as PluginBrowserSessionHandle['page'];
  return {
    profileId,
    tabId: handle.tabId,
    reusedExistingTab: handle.reused,
    signal,
    page: emptyPage,
    guard: () => {
      if (signal.aborted) {
        throw Error(typeof signal.reason === 'string' ? signal.reason : 'ABORTED');
      }
    },
    onResponse: () => () => {},
    captureScreenshot: async () => new Uint8Array(),
  };
}

export interface TabWorkerPageOutcome {
  readonly pagesDelta: number;
  readonly postsCapturedDelta: number;
  readonly isEmpty200: boolean;
  readonly throttleReason?: string;
}

export interface RiskLedgerExtractionTracker {
  readonly onPageOutcome: (outcome: TabWorkerPageOutcome) => void;
  readonly recordFinalResult: (
    extractRes: AdapterExtractResult,
    effectivePostsCount?: number,
  ) => void;
}

export function createRiskLedgerExtractionTracker(
  riskLedger: CrawlRiskLedgerStore | undefined,
  profileId: string,
  platform: PostPlatform,
): RiskLedgerExtractionTracker {
  let streamedOutcomes = 0;
  return {
    onPageOutcome: (outcome) => {
      if (!riskLedger) return;
      streamedOutcomes += 1;
      riskLedger.recordPageResult({
        profileId,
        platform,
        pagesDelta: outcome.pagesDelta,
        postsCapturedDelta: outcome.postsCapturedDelta,
        isEmpty200: outcome.isEmpty200,
        ...(outcome.throttleReason ? { throttleReason: outcome.throttleReason } : {}),
      });
    },
    recordFinalResult: (extractRes, effectivePostsCount) => {
      if (!riskLedger) return;
      if (extractRes.status === 'VERIFICATION_REQUIRED' || extractRes.status === 'LOGIN_REQUIRED') {
        riskLedger.recordRateLimitOrThrottle({
          profileId,
          platform,
          reason: extractRes.status,
        });
        return;
      }
      if (extractRes.status !== 'OK') {
        const errorReason = extractRes.errorMessage ?? extractRes.status;
        if (isRiskGateStopSignal(errorReason)) {
          riskLedger.recordRateLimitOrThrottle({
            profileId,
            platform,
            reason: errorReason,
          });
        }
        return;
      }
      if (streamedOutcomes === 0) {
        const postsCount = effectivePostsCount ?? extractRes.posts.length;
        const seenOnPage = extractRes.coverage?.seenPostCount ?? 0;
        const isEmpty200 =
          postsCount === 0 && seenOnPage === 0 && extractRes.stopReason !== 'stopped';
        riskLedger.recordPageResult({
          profileId,
          platform,
          pagesDelta: 1,
          postsCapturedDelta: postsCount,
          isEmpty200,
        });
      }
    },
  };
}

export function filterEligibleCandidatesWithRiskLedger(
  riskLedger: CrawlRiskLedgerStore | undefined,
  candidates: readonly string[],
  platform: PostPlatform,
): readonly string[] {
  if (!riskLedger || candidates.length === 0) return candidates;
  const { eligible, skipped } = riskLedger.filterEligibleCarriers(candidates, platform);
  if (eligible.length === 0) {
    throw Error(
      `CRAWL_THROTTLED: ${skipped[0]?.message ?? `${platform} 可用载体均处于风控冷却或每日软上限`}`,
    );
  }
  return eligible;
}

export async function extractViaTabWorkerOrMockAdapter(params: {
  readonly adapter: PlatformPostAdapter;
  readonly profileId: string;
  readonly handle: PluginTabWorkerHandle;
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly minLikes?: number;
  readonly onlyReels?: boolean;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number) => void;
  readonly onCheckpoint?: (snapshot: AdapterCheckpointSnapshot) => void;
  readonly navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>;
  readonly knownPostIds?: ReadonlySet<string>;
  readonly knownStopThreshold?: number;
  readonly onPageOutcome?: (outcome: TabWorkerPageOutcome) => void;
}): Promise<AdapterExtractResult> {
  const {
    adapter,
    profileId,
    handle,
    mode,
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    minLikes,
    onlyReels,
    signal,
    onProgress,
    onCheckpoint,
    navigateToTarget,
    knownPostIds,
    knownStopThreshold,
    onPageOutcome,
  } = params;
  if (adapter.extractWithTabWorker) {
    const baseInput: TabWorkerAdapterExtractInput = {
      mode,
      targetUrl,
      dateFromMs,
      dateToMs,
      maxCount,
      ...(minLikes !== undefined ? { minLikes } : {}),
      ...(onlyReels !== undefined ? { onlyReels } : {}),
      handle,
      signal,
      onProgress,
      ...(onCheckpoint ? { onCheckpoint } : {}),
      ...(navigateToTarget ? { navigateToTarget } : {}),
    };
    const extendedInput: TabWorkerAdapterExtractInput & {
      readonly knownPostIds?: ReadonlySet<string>;
      readonly knownStopThreshold?: number;
      readonly onPageOutcome?: (outcome: TabWorkerPageOutcome) => void;
    } = {
      ...baseInput,
      ...(knownPostIds ? { knownPostIds } : {}),
      ...(knownStopThreshold !== undefined ? { knownStopThreshold } : {}),
      ...(onPageOutcome ? { onPageOutcome } : {}),
    };
    return adapter.extractWithTabWorker(extendedInput);
  }
  return adapter.extract({
    mode,
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    ...(onlyReels !== undefined ? { onlyReels } : {}),
    session: createCompatSessionForMockAdapter(profileId, handle, signal),
    signal,
    onProgress,
    ...(onCheckpoint ? { onCheckpoint } : {}),
  });
}

export async function runHybridProfileWorker<Item>(params: {
  readonly host: PluginHostSdk;
  readonly profileId: string;
  readonly purpose: string;
  readonly jobSignal: AbortSignal;
  readonly isStopped: () => boolean;
  readonly claimNext: () => Item | undefined;
  readonly getTimeoutMs: (item: Item) => number;
  readonly getMaxTotalTimeoutMs?: (item: Item) => number;
  readonly canClaimOnProfile?: (
    profileId: string,
    item: Item,
  ) => { readonly allowed: boolean; readonly reason?: string; readonly cooldownMs?: number };
  readonly getTargetSpec: (item: Item) => {
    readonly platform: PostPlatform;
    readonly mode: ExportMode;
    readonly targetUrl: string;
  };
  readonly getInterTargetDelayMs?: (platform: PostPlatform, item: Item) => number;
  readonly getMicroBreakDelayMs?: (platform: PostPlatform, completedOnPlatform: number) => number;
  readonly tiktokWarmupSettleMs?: number;
  readonly workerNotRegisteredRetryMs?: number;
  readonly requeueItem?: (item: Item) => void;
  readonly waitForNextItem?: (signal: AbortSignal) => Promise<boolean>;
  readonly onCooldownStart?: (platform: PostPlatform, delayMs: number, item: Item) => void;
  readonly onWorkerStart: () => void;
  readonly onWorkerEnd: () => void;
  readonly onItemStart: (item: Item) => void;
  readonly runWithTabWorker: (
    item: Item,
    handle: PluginTabWorkerHandle,
    itemSignal: AbortSignal,
    navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>,
    reportProgress?: (progressValue?: number | string) => boolean,
  ) => Promise<void>;
  readonly runWithLegacySession: (
    item: Item,
    session: PluginBrowserSessionHandle,
    itemSignal: AbortSignal,
    reportProgress?: (progressValue?: number | string) => boolean,
  ) => Promise<void>;
  readonly onItemAbortedByJob: (item: Item, message: string) => void;
  readonly onItemFailed: (item: Item, message: string) => void;
  readonly onItemFinally: (item: Item) => void;
}): Promise<void> {
  const { host, profileId } = params;
  if (host.workers?.isSupported(profileId)) {
    await runTabWorkerSessionLoop({
      host,
      profileId,
      jobSignal: params.jobSignal,
      isStopped: params.isStopped,
      claimNext: params.claimNext,
      getTimeoutMs: params.getTimeoutMs,
      ...(params.getMaxTotalTimeoutMs ? { getMaxTotalTimeoutMs: params.getMaxTotalTimeoutMs } : {}),
      ...(params.canClaimOnProfile ? { canClaimOnProfile: params.canClaimOnProfile } : {}),
      getTargetSpec: params.getTargetSpec,
      ...(params.getInterTargetDelayMs
        ? { getInterTargetDelayMs: params.getInterTargetDelayMs }
        : {}),
      ...(params.getMicroBreakDelayMs ? { getMicroBreakDelayMs: params.getMicroBreakDelayMs } : {}),
      ...(params.tiktokWarmupSettleMs !== undefined
        ? { tiktokWarmupSettleMs: params.tiktokWarmupSettleMs }
        : {}),
      ...(params.workerNotRegisteredRetryMs !== undefined
        ? { workerNotRegisteredRetryMs: params.workerNotRegisteredRetryMs }
        : {}),
      ...(params.requeueItem ? { requeueItem: params.requeueItem } : {}),
      ...(params.waitForNextItem ? { waitForNextItem: params.waitForNextItem } : {}),
      ...(params.onCooldownStart ? { onCooldownStart: params.onCooldownStart } : {}),
      onWorkerStart: params.onWorkerStart,
      onWorkerEnd: params.onWorkerEnd,
      onItemStart: params.onItemStart,
      runItem: params.runWithTabWorker,
      onItemAbortedByJob: params.onItemAbortedByJob,
      onItemFailed: params.onItemFailed,
      onItemFinally: params.onItemFinally,
    });
    return;
  }

  await host.workboard.runSoldier(profileId, async (soldierCtx) => {
    const workerSignal = AbortSignal.any([soldierCtx.signal, params.jobSignal]);
    let processedLegacyCount = 0;
    let firstLoop = true;
    params.onWorkerStart();
    try {
      while (!workerSignal.aborted && !params.isStopped()) {
        if (!firstLoop) {
          if (!params.waitForNextItem) break;
          const hasMore = await params.waitForNextItem(workerSignal);
          if (!hasMore || workerSignal.aborted || params.isStopped()) break;
        }
        firstLoop = false;
        let claimBlockedByPolicy = false;
        await runWorkerSessionLoop({
          host,
          profileId,
          purpose: params.purpose,
          jobSignal: params.jobSignal,
          soldierSignal: soldierCtx.signal,
          isStopped: () => params.isStopped() || claimBlockedByPolicy,
          claimNext: () => {
            if (claimBlockedByPolicy) return undefined;
            const item = params.claimNext();
            if (!item || !params.canClaimOnProfile) return item;
            const eligibility = params.canClaimOnProfile(profileId, item);
            if (eligibility.allowed) return item;
            claimBlockedByPolicy = true;
            if (params.requeueItem && !params.jobSignal.aborted) {
              params.requeueItem(item);
            } else {
              params.onItemStart(item);
              params.onItemFailed(item, eligibility.reason ?? 'CRAWL_THROTTLED');
              params.onItemFinally(item);
            }
            return undefined;
          },
          getTimeoutMs: params.getTimeoutMs,
          ...(params.getMaxTotalTimeoutMs
            ? { getMaxTotalTimeoutMs: params.getMaxTotalTimeoutMs }
            : {}),
          onItemStart: params.onItemStart,
          runItem: async (item, session, itemSignal, reportProgress) => {
            const spec = params.getTargetSpec(item);
            if (processedLegacyCount > 0) {
              const delayMs = params.getInterTargetDelayMs
                ? Math.max(0, Math.trunc(params.getInterTargetDelayMs(spec.platform, item)))
                : computeInterTargetCooldownMs(spec.platform);
              if (delayMs > 0) {
                params.onCooldownStart?.(spec.platform, delayMs, item);
                const sleptOk = await sleepWithSignal(delayMs, itemSignal);
                if (!sleptOk || itemSignal.aborted || params.isStopped()) {
                  if (params.requeueItem && !params.jobSignal.aborted) {
                    params.requeueItem(item);
                    return;
                  }
                  throw Error('任务在冷却等待期间已停止');
                }
              }
            }
            processedLegacyCount += 1;
            await params.runWithLegacySession(item, session, itemSignal, reportProgress);
          },
          onItemAbortedByJob: params.onItemAbortedByJob,
          onItemFailed: params.onItemFailed,
          onItemFinally: params.onItemFinally,
        });
      }
    } finally {
      params.onWorkerEnd();
    }
  });
}

export async function resolvePlatformCandidatesWithServices(
  host: PluginHostSdk,
  store: PostExporterStore,
  platform: PostPlatform,
  baseOnline: readonly string[],
  requestedIds: readonly string[],
): Promise<{ profiles: string[]; configuredButOffline: boolean }> {
  if (requestedIds.length > 0) {
    return { profiles: [...baseOnline], configuredButOffline: false };
  }
  const serviceReady = await host.services?.getReadyProfileIds(platform).catch((): string[] => []);
  if (serviceReady && serviceReady.length > 0) {
    const allowed = new Set(serviceReady);
    const filtered = baseOnline.filter((id) => allowed.has(id));
    return { profiles: filtered, configuredButOffline: filtered.length === 0 };
  }
  if (host.services) {
    const snapshot = await host.services.getSnapshot([platform]).catch(() => null);
    if (snapshot) {
      const enabledIds = snapshot.browsers
        .filter((b) => {
          const entry = b.services[platform];
          return b.online && entry?.enabled && entry.status !== 'error';
        })
        .map((b) => b.profileId);
      if (enabledIds.length > 0) {
        const allowed = new Set(enabledIds);
        const filtered = baseOnline.filter((id) => allowed.has(id));
        return { profiles: filtered, configuredButOffline: filtered.length === 0 };
      }
    }
  }
  const rules = store.listCarrierRules();
  const allowedIds = new Set(rules.filter((r) => r.platforms[platform]).map((r) => r.profileId));
  if (allowedIds.size === 0) {
    return { profiles: [...baseOnline], configuredButOffline: false };
  }
  const filtered = baseOnline.filter((id) => allowedIds.has(id));
  return {
    profiles: filtered,
    configuredButOffline: filtered.length === 0,
  };
}
