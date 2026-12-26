import type { BrowserServiceId, PluginHostSdk } from '../../src/shared/plugin-sdk.js';

export interface DynamicCarrierWorkerContext {
  readonly signal: AbortSignal;
  /**
   * 0-based pipeline slot index on this carrier profile (0 when slotsPerCarrier === 1).
   */
  readonly slotIndex: number;
  /**
   * Returns true while this profile is still enabled & ready in the service matrix,
   * within the active per-carrier slot limit, and has not been excluded
   * (e.g., due to rate limit / login / verification).
   * Workers should check this between items/batches to drain gracefully when unchecked.
   */
  readonly isStillReady: () => boolean;
}

export interface RunDynamicCarrierPoolOptions {
  readonly serviceId: BrowserServiceId;
  readonly host: PluginHostSdk;
  readonly hasRemainingWork: () => boolean;
  readonly getMaxConcurrency: () => number;
  /**
   * Optional per-carrier pipeline slot count (default 1, clamped 1..4).
   * Distinct active carriers remain capped by `getMaxConcurrency()`, while each
   * active carrier can run up to `getSlotsPerCarrier()` concurrent pull-model loops
   * (e.g. 2 slots per Colab node to overlap video extraction with Desktop Gyazo upload).
   */
  readonly getSlotsPerCarrier?: () => number;
  readonly signal: AbortSignal;
  readonly initialProfileIds?: readonly string[];
  readonly excludedProfileIds?: ReadonlySet<string>;
  readonly fixedProfileIds?: readonly string[];
  readonly isPaused?: () => boolean;
  readonly pollIntervalMs?: number;
  readonly onCarrierJoined?: (profileId: string, activeCount: number) => void;
  readonly onWorkerError?: (profileId: string, err: unknown) => void;
  readonly runWorker: (profileId: string, ctx: DynamicCarrierWorkerContext) => Promise<void>;
}

/**
 * Pull-model dynamic carrier pool that hot-joins newly ready service browsers while a job runs.
 * - Starts immediately with currently ready profiles.
 * - While work remains and at least one worker is running (or paused), polls `host.services.getReadyProfileIds`
 *   every `pollIntervalMs` (default 2s) and spawns additional workers for newly ready profiles up to `getMaxConcurrency()`.
 * - Supports optional multi-slot pipelining per carrier (`getSlotsPerCarrier`), while keeping distinct active
 *   browsers strictly bounded by `getMaxConcurrency()`.
 * - When a user unchecks a profile mid-run, `ctx.isStillReady()` returns `false` so that worker exits gracefully
 *   after finishing its current item/batch without aborting in-flight writes.
 */
export async function runDynamicCarrierPool(
  options: RunDynamicCarrierPoolOptions,
): Promise<{ readonly joinedProfileIds: readonly string[] }> {
  const pollMs = Math.max(250, options.pollIntervalMs ?? 2_000);
  const activeWorkers = new Map<string, Promise<void>>();
  const activeSlotsByProfile = new Map<string, Set<number>>();
  const joinedOrder: string[] = [];
  const joinedSet = new Set<string>();
  let latestReadySet = new Set<string>(options.initialProfileIds ?? []);
  let initialRoundDone = false;

  const fixedSet =
    options.fixedProfileIds && options.fixedProfileIds.length > 0
      ? new Set(options.fixedProfileIds)
      : null;

  let wakeResolve: (() => void) | null = null;
  const wake = (): void => {
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const onAbort = (): void => wake();
  options.signal.addEventListener('abort', onAbort, { once: true });

  const resolveSlotsLimit = (): number =>
    Math.max(1, Math.min(4, Math.trunc(options.getSlotsPerCarrier?.() ?? 1)));

  const resolveReadyCandidates = async (): Promise<string[]> => {
    if (fixedSet) {
      const ids = [...fixedSet];
      latestReadySet = new Set(ids);
      return ids;
    }
    const fromServices = options.host.services
      ? await options.host.services.getReadyProfileIds(options.serviceId).catch(() => null)
      : null;
    if (Array.isArray(fromServices) && fromServices.length > 0) {
      latestReadySet = new Set(fromServices);
      return fromServices;
    }
    if (!initialRoundDone && options.initialProfileIds && options.initialProfileIds.length > 0) {
      latestReadySet = new Set(options.initialProfileIds);
      return [...options.initialProfileIds];
    }
    if (Array.isArray(fromServices)) {
      latestReadySet = new Set(fromServices);
      return [];
    }
    const fallback = options.initialProfileIds ?? [];
    latestReadySet = new Set(fallback);
    return [...fallback];
  };

  const trySpawnAvailable = async (): Promise<void> => {
    if (options.signal.aborted || !options.hasRemainingWork()) return;
    if (options.isPaused?.()) return;

    const candidates = await resolveReadyCandidates();
    initialRoundDone = true;
    const maxConcurrency = Math.max(1, Math.trunc(options.getMaxConcurrency()));
    const slotsLimit = resolveSlotsLimit();

    for (const profileId of candidates) {
      if (options.signal.aborted || !options.hasRemainingWork()) break;
      if (options.excludedProfileIds?.has(profileId)) continue;

      let profileSlots = activeSlotsByProfile.get(profileId);
      const isNewActiveCarrier = !profileSlots || profileSlots.size === 0;
      if (isNewActiveCarrier && activeSlotsByProfile.size >= maxConcurrency) {
        continue;
      }

      if (!profileSlots) {
        profileSlots = new Set<number>();
      }

      let spawnedForCarrier = false;
      for (let slotIndex = 0; slotIndex < slotsLimit; slotIndex += 1) {
        if (options.signal.aborted || !options.hasRemainingWork()) break;
        if (profileSlots.has(slotIndex)) continue;

        if (!activeSlotsByProfile.has(profileId)) {
          activeSlotsByProfile.set(profileId, profileSlots);
        }
        profileSlots.add(slotIndex);
        spawnedForCarrier = true;

        const slotKey = `${profileId}#${slotIndex}`;
        const isStillReady = (): boolean =>
          !options.signal.aborted &&
          latestReadySet.has(profileId) &&
          !(options.excludedProfileIds?.has(profileId) ?? false) &&
          slotIndex < resolveSlotsLimit();

        if (!joinedSet.has(profileId)) {
          joinedSet.add(profileId);
          joinedOrder.push(profileId);
        }

        const workerPromise = Promise.resolve()
          .then(() =>
            options.runWorker(profileId, {
              signal: options.signal,
              slotIndex,
              isStillReady,
            }),
          )
          .catch((err) => {
            options.onWorkerError?.(profileId, err);
          })
          .finally(() => {
            activeWorkers.delete(slotKey);
            const cur = activeSlotsByProfile.get(profileId);
            if (cur) {
              cur.delete(slotIndex);
              if (cur.size === 0) {
                activeSlotsByProfile.delete(profileId);
              }
            }
            wake();
          });

        activeWorkers.set(slotKey, workerPromise);
      }

      if (isNewActiveCarrier && spawnedForCarrier) {
        options.onCarrierJoined?.(profileId, activeSlotsByProfile.size);
      }
    }
  };

  try {
    await trySpawnAvailable();

    while (!options.signal.aborted) {
      if (activeWorkers.size === 0) {
        if (!options.hasRemainingWork()) break;
        if (options.isPaused?.()) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (wakeResolve === onWake) wakeResolve = null;
              resolve();
            }, pollMs);
            const onWake = (): void => {
              clearTimeout(timer);
              resolve();
            };
            wakeResolve = onWake;
          });
          await trySpawnAvailable();
          continue;
        }
        // Final check in case a new carrier became ready right as the last worker exited
        await trySpawnAvailable();
        if (activeWorkers.size === 0) break;
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (wakeResolve === onWake) wakeResolve = null;
          resolve();
        }, pollMs);
        const onWake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        wakeResolve = onWake;
      });

      await trySpawnAvailable();
    }

    if (activeWorkers.size > 0) {
      await Promise.allSettled([...activeWorkers.values()]);
    }
  } finally {
    options.signal.removeEventListener('abort', onAbort);
  }

  return { joinedProfileIds: joinedOrder };
}
