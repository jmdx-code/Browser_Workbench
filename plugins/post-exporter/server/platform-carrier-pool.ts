import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { prepareWorkerProfiles, type PlatformRoutingPlan } from './worker-routing.js';

export interface PlatformCarrierPoolOptions<
  TItem extends { readonly itemId: string; readonly platform: PostPlatform },
> {
  readonly host: PluginHostSdk;
  readonly routing: PlatformRoutingPlan<TItem>;
  readonly requestedProfileIds: readonly string[];
  readonly initialWorkerProfiles: readonly string[];
  readonly jobSignal: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly isStopped: () => boolean;
  readonly isProfileActiveInPlugin?: (profileId: string) => boolean;
  readonly canProfileServePlatform?: (profileId: string, platform: PostPlatform) => boolean;
  readonly getRemainingUnservedCount?: () => number;
  readonly onWorkerJoined?: (profileId: string, platforms: readonly PostPlatform[]) => void;
  readonly createWorkerPromise: (
    profileId: string,
    opts: { readonly isHotJoined: boolean },
  ) => Promise<void>;
}

export interface PlatformCarrierPoolResult {
  readonly participatedProfiles: readonly string[];
}

export async function runDynamicPlatformCarrierPool<
  TItem extends { readonly itemId: string; readonly platform: PostPlatform },
>(options: PlatformCarrierPoolOptions<TItem>): Promise<PlatformCarrierPoolResult> {
  const pollMs = Math.max(10, Math.trunc(options.pollIntervalMs ?? 2_000));
  const activeWorkerPromises = new Map<string, Promise<void>>();
  const spawningProfiles = new Set<string>();
  const participatedProfiles: string[] = [];
  const participatedSet = new Set<string>();
  const poolReservedLegacyProfiles = new Set<string>();
  const requestedSet =
    options.requestedProfileIds.length > 0 ? new Set(options.requestedProfileIds) : null;

  let wakeResolve: (() => void) | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;

  const wake = (): void => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const onAbort = (): void => {
    wake();
  };
  options.jobSignal.addEventListener('abort', onAbort, { once: true });

  const launchWorker = (profileId: string, isHotJoined: boolean): void => {
    if (!participatedSet.has(profileId)) {
      participatedSet.add(profileId);
      participatedProfiles.push(profileId);
    }
    let workerExecPromise: Promise<void>;
    try {
      workerExecPromise = options.createWorkerPromise(profileId, { isHotJoined });
    } catch (err) {
      workerExecPromise = Promise.reject(err);
    }
    const promise = workerExecPromise
      .catch(() => {
        // Worker lifecycle errors are handled inside createWorkerPromise callbacks
      })
      .finally(() => {
        activeWorkerPromises.delete(profileId);
        if (poolReservedLegacyProfiles.has(profileId)) {
          poolReservedLegacyProfiles.delete(profileId);
          options.host.workboard.releaseReservation([profileId]);
        }
        wake();
      });
    activeWorkerPromises.set(profileId, promise);
  };

  const waitPollTick = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (options.jobSignal.aborted || options.isStopped()) {
        resolve();
        return;
      }
      const onWake = (): void => {
        if (activeTimer !== null) {
          clearTimeout(activeTimer);
          activeTimer = null;
        }
        if (wakeResolve === onWake) {
          wakeResolve = null;
        }
        resolve();
      };
      wakeResolve = onWake;
      activeTimer = setTimeout(onWake, pollMs);
    });

  const pollAndJoin = async (): Promise<void> => {
    if (options.jobSignal.aborted || options.isStopped()) return;

    const pendingPlatforms = options.routing.getPlatformsWithPendingWork();
    const initialRemaining = options.getRemainingUnservedCount
      ? options.getRemainingUnservedCount()
      : options.routing.getUnclaimedPendingCount();
    if (pendingPlatforms.length === 0 || initialRemaining <= 0) return;

    const allProfiles = await options.host.profiles.list().catch(() => []);
    if (options.jobSignal.aborted || options.isStopped()) return;

    const onlineProfiles = allProfiles.filter(
      (p) => p.online && (p.supportsTabWorkers || p.supportsAgentBrowser),
    );
    if (onlineProfiles.length === 0) return;

    const servicesFacade = options.host.services;
    const readyByPlatform = new Map<PostPlatform, Set<string>>();
    if (servicesFacade) {
      await Promise.all(
        pendingPlatforms.map(async (plat) => {
          const ids = await servicesFacade.getReadyProfileIds(plat).catch((): string[] => []);
          readyByPlatform.set(plat, new Set(ids));
        }),
      );
      if (options.jobSignal.aborted || options.isStopped()) return;
    }

    const computeEligiblePlatforms = (profileId: string): Set<PostPlatform> => {
      const eligible = new Set<PostPlatform>();
      for (const plat of pendingPlatforms) {
        if (servicesFacade && !readyByPlatform.get(plat)?.has(profileId)) {
          continue;
        }
        if (options.canProfileServePlatform && !options.canProfileServePlatform(profileId, plat)) {
          continue;
        }
        eligible.add(plat);
      }
      return eligible;
    };

    // 1. Refresh newly enabled platforms for workers already active in this job
    for (const activePid of activeWorkerPromises.keys()) {
      if (options.routing.isProfileTripped(activePid)) continue;
      const eligible = computeEligiblePlatforms(activePid);
      if (eligible.size > 0) {
        options.routing.updateWorkerPlatforms(activePid, eligible);
      }
    }

    const remainingItems = options.getRemainingUnservedCount
      ? options.getRemainingUnservedCount()
      : options.routing.getUnclaimedPendingCount();
    if (remainingItems <= 0) return;

    const maxWorkers = Math.max(1, options.host.workboard.getBrowserConcurrency());
    let availableSlots = Math.min(maxWorkers - activeWorkerPromises.size, remainingItems);
    if (availableSlots <= 0) return;

    const orderedIds = options.host.workboard.sortTargetsOnlineFirst(
      onlineProfiles.map((p) => p.id),
    );

    for (const pid of orderedIds) {
      if (availableSlots <= 0 || options.jobSignal.aborted || options.isStopped()) break;
      if (activeWorkerPromises.has(pid) || spawningProfiles.has(pid)) continue;
      if (options.isProfileActiveInPlugin?.(pid)) continue;
      if (options.routing.isProfileTripped(pid)) continue;
      if (requestedSet && !requestedSet.has(pid)) continue;

      const eligiblePlatforms = computeEligiblePlatforms(pid);
      if (eligiblePlatforms.size === 0) continue;

      spawningProfiles.add(pid);
      let reservedLegacyForPid = false;
      try {
        const dispatch = await prepareWorkerProfiles(options.host, [pid]);
        reservedLegacyForPid = dispatch.reservedLegacyProfiles.includes(pid);
        if (
          options.jobSignal.aborted ||
          options.isStopped() ||
          !dispatch.workerProfiles.includes(pid)
        ) {
          if (reservedLegacyForPid) {
            options.host.workboard.releaseReservation([pid]);
          }
          continue;
        }

        const addRes = options.routing.addActiveWorker(pid, eligiblePlatforms);
        if (!addRes.added) {
          if (reservedLegacyForPid) {
            options.host.workboard.releaseReservation([pid]);
          }
          continue;
        }

        if (reservedLegacyForPid) {
          poolReservedLegacyProfiles.add(pid);
        }
        availableSlots -= 1;
        launchWorker(pid, true);
        options.onWorkerJoined?.(pid, addRes.assignedPlatforms);
      } finally {
        spawningProfiles.delete(pid);
      }
    }
  };

  try {
    const seenInitial = new Set<string>();
    for (const pid of options.initialWorkerProfiles) {
      if (!pid || seenInitial.has(pid)) continue;
      if (options.jobSignal.aborted || options.isStopped()) break;
      seenInitial.add(pid);
      launchWorker(pid, false);
    }

    while (!options.jobSignal.aborted && !options.isStopped()) {
      if (activeWorkerPromises.size === 0) {
        await pollAndJoin();
        if (activeWorkerPromises.size === 0) break;
      }
      await waitPollTick();
      if (options.jobSignal.aborted || options.isStopped()) break;
      if (activeWorkerPromises.size > 0) {
        await pollAndJoin();
      }
    }

    if (activeWorkerPromises.size > 0) {
      await Promise.allSettled([...activeWorkerPromises.values()]);
    }
  } finally {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    wakeResolve = null;
    options.jobSignal.removeEventListener('abort', onAbort);
    if (poolReservedLegacyProfiles.size > 0) {
      options.host.workboard.releaseReservation([...poolReservedLegacyProfiles]);
      poolReservedLegacyProfiles.clear();
    }
  }

  return { participatedProfiles };
}
