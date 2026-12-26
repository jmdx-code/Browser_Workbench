import type {
  PluginHostSdk,
  PluginTabWorkerFacade,
  PluginTabWorkerHandle,
  PostPlatform,
} from '../../../src/shared/plugin-sdk.js';
import { INTERCEPTOR_WORKER_KEY } from './service-drivers.js';
import {
  resolveNavigationUrlForPlatform,
  resolveWarmOriginUrlForPlatform,
} from './tab-worker-platform-extract.js';
import type { ExportMode } from './types.js';

export { resolveWarmOriginUrlForPlatform };

export interface PlatformCooldownRange {
  readonly minMs: number;
  readonly maxMs: number;
}

export const DEFAULT_PLATFORM_COOLDOWN_MS: Readonly<Record<PostPlatform, PlatformCooldownRange>> = {
  youtube: { minMs: 3_000, maxMs: 6_000 },
  instagram: { minMs: 6_000, maxMs: 12_000 },
  facebook: { minMs: 10_000, maxMs: 20_000 },
  tiktok: { minMs: 15_000, maxMs: 26_000 },
};

export function computeInterTargetCooldownMs(
  platform: PostPlatform,
  overrides?: Partial<Record<PostPlatform, PlatformCooldownRange>>,
  randomFn: () => number = Math.random,
): number {
  const range = overrides?.[platform] ?? DEFAULT_PLATFORM_COOLDOWN_MS[platform];
  const min = Math.max(0, Math.trunc(range.minMs));
  const max = Math.max(min, Math.trunc(range.maxMs));
  if (max <= 0) return 0;
  if (max === min) return min;
  const r = Math.min(1, Math.max(0, randomFn()));
  return min + Math.floor(r * (max - min + 1));
}

export async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) return !signal.aborted;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface PlatformMicroBreakPolicy {
  readonly everyTargets: number;
  readonly minMs: number;
  readonly maxMs: number;
}

export const DEFAULT_PLATFORM_MICRO_BREAK: Readonly<
  Record<PostPlatform, PlatformMicroBreakPolicy>
> = {
  youtube: { everyTargets: 40, minMs: 20_000, maxMs: 35_000 },
  instagram: { everyTargets: 25, minMs: 20_000, maxMs: 40_000 },
  facebook: { everyTargets: 18, minMs: 30_000, maxMs: 55_000 },
  tiktok: { everyTargets: 12, minMs: 35_000, maxMs: 65_000 },
};

export function computeMicroBreakMs(
  platform: PostPlatform,
  completedOnPlatform: number,
  overrides?: Partial<Record<PostPlatform, PlatformMicroBreakPolicy>>,
  randomFn: () => number = Math.random,
): number {
  const policy = overrides?.[platform] ?? DEFAULT_PLATFORM_MICRO_BREAK[platform];
  if (policy.everyTargets <= 0 || completedOnPlatform <= 0) return 0;
  if (completedOnPlatform % policy.everyTargets !== 0) return 0;
  const min = Math.max(0, Math.trunc(policy.minMs));
  const max = Math.max(min, Math.trunc(policy.maxMs));
  if (max <= 0) return 0;
  if (max === min) return min;
  const r = Math.min(1, Math.max(0, randomFn()));
  return min + Math.floor(r * (max - min + 1));
}

function hasSameOrigin(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

export type ItemTimeoutAbortReason = 'ITEM_TIMEOUT' | 'ITEM_TOTAL_TIMEOUT';

export interface ProgressAwareTimeoutController {
  readonly signal: AbortSignal;
  readonly reportProgress: (progressValue?: number | string) => boolean;
  readonly dispose: () => void;
  readonly getAbortReason: () => ItemTimeoutAbortReason | null;
  readonly getIdleTimeoutMs: () => number;
  readonly getMaxTotalTimeoutMs: () => number;
  readonly getAcceptedProgressCount: () => number;
}

export interface ProgressAwareTimeoutOptions {
  readonly idleTimeoutMs: number;
  readonly maxTotalTimeoutMs?: number;
  readonly onAbort?: (reason: ItemTimeoutAbortReason) => void;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  readonly nowMs?: () => number;
}

/**
 * Progress-aware item timeout controller:
 * - Resets the idle timeout ONLY when genuine monotonic progress is reported:
 *   - Numeric values (e.g. extracted post count) MUST strictly increase (`value > lastNumeric`).
 *   - String tokens MUST be non-empty and differ from the previous token.
 *   - Duplicate counts, zero/empty rounds, or repeated identical callbacks NEVER extend the timer!
 * - Enforces a hard upper ceiling (`maxTotalTimeoutMs`) independently so no item runs forever.
 * - Cleanly clears both timers on `dispose()` to avoid handle leaks.
 */
export function createProgressAwareTimeoutController(
  options: ProgressAwareTimeoutOptions,
): ProgressAwareTimeoutController {
  const idleTimeoutMs = Math.max(1, Math.trunc(options.idleTimeoutMs));
  const maxTotalTimeoutMs = Math.max(
    idleTimeoutMs,
    Math.trunc(options.maxTotalTimeoutMs ?? idleTimeoutMs * 4),
  );
  const setTimerFn = options.setTimer ?? setTimeout;
  const clearTimerFn = options.clearTimer ?? clearTimeout;
  const nowFn = options.nowMs ?? Date.now;
  const startedAtMs = nowFn();

  const controller = new AbortController();
  let disposed = false;
  let abortReason: ItemTimeoutAbortReason | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let lastNumericProgress = 0;
  let lastTokenProgress: string | null = null;
  let acceptedProgressCount = 0;

  const clearAll = (): void => {
    if (idleTimer !== null) {
      clearTimerFn(idleTimer);
      idleTimer = null;
    }
    if (totalTimer !== null) {
      clearTimerFn(totalTimer);
      totalTimer = null;
    }
  };

  const triggerAbort = (reason: ItemTimeoutAbortReason): void => {
    if (disposed || abortReason !== null) return;
    abortReason = reason;
    clearAll();
    controller.abort(reason);
    options.onAbort?.(reason);
  };

  const armIdleTimer = (): void => {
    if (disposed || abortReason !== null) return;
    if (idleTimer !== null) {
      clearTimerFn(idleTimer);
      idleTimer = null;
    }
    const elapsed = Math.max(0, nowFn() - startedAtMs);
    const remainingTotal = maxTotalTimeoutMs - elapsed;
    if (remainingTotal <= 0) {
      triggerAbort('ITEM_TOTAL_TIMEOUT');
      return;
    }
    const waitMs = Math.min(idleTimeoutMs, remainingTotal);
    const reason: ItemTimeoutAbortReason =
      waitMs === remainingTotal && remainingTotal < idleTimeoutMs
        ? 'ITEM_TOTAL_TIMEOUT'
        : 'ITEM_TIMEOUT';
    idleTimer = setTimerFn(() => triggerAbort(reason), waitMs);
  };

  totalTimer = setTimerFn(() => triggerAbort('ITEM_TOTAL_TIMEOUT'), maxTotalTimeoutMs);
  armIdleTimer();

  return {
    signal: controller.signal,
    reportProgress: (progressValue?: number | string): boolean => {
      if (disposed || abortReason !== null) return false;
      if (typeof progressValue === 'number') {
        if (!Number.isFinite(progressValue) || progressValue <= lastNumericProgress) {
          return false;
        }
        lastNumericProgress = progressValue;
      } else if (typeof progressValue === 'string') {
        const trimmed = progressValue.trim();
        if (!trimmed || trimmed === lastTokenProgress) {
          return false;
        }
        lastTokenProgress = trimmed;
      }
      acceptedProgressCount += 1;
      armIdleTimer();
      return true;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearAll();
    },
    getAbortReason: () => abortReason,
    getIdleTimeoutMs: () => idleTimeoutMs,
    getMaxTotalTimeoutMs: () => maxTotalTimeoutMs,
    getAcceptedProgressCount: () => acceptedProgressCount,
  };
}

export interface TabWorkerSessionLoopOptions<Item> {
  readonly host: PluginHostSdk;
  readonly profileId: string;
  readonly jobSignal: AbortSignal;
  readonly soldierSignal?: AbortSignal;
  readonly isStopped: () => boolean;
  readonly claimNext: () => Item | undefined;
  readonly getTimeoutMs: (item: Item) => number;
  readonly getMaxTotalTimeoutMs?: (item: Item) => number;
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
  readonly onItemStart: (item: Item) => void;
  readonly runItem: (
    item: Item,
    handle: PluginTabWorkerHandle,
    itemSignal: AbortSignal,
    navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>,
    reportProgress?: (progressValue?: number | string) => boolean,
  ) => Promise<void>;
  readonly onItemAbortedByJob: (item: Item, message: string) => void;
  readonly onItemFailed: (item: Item, message: string) => void;
  readonly onItemFinally: (item: Item) => void;
  readonly onWorkerStart?: () => void;
  readonly onWorkerEnd?: () => void;
  readonly canClaimOnProfile?: (
    profileId: string,
    item: Item,
  ) => { readonly allowed: boolean; readonly reason?: string; readonly cooldownMs?: number };
}

const WORKER_DEAD_RE =
  /TAB_CLOSED|TAB_NOT_FOUND|BROWSER_OFFLINE|PEER_OFFLINE|CONNECTION_LOST|TARGET_CLOSED/i;
const WORKER_NOT_REGISTERED_RE = /TAB_WORKER_NOT_REGISTERED/i;

function isTabWorkerDead(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '').toUpperCase();
    if (code === 'TAB_CLOSED' || code === 'BROWSER_OFFLINE') return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return WORKER_DEAD_RE.test(msg);
}

function isTabWorkerNotRegistered(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '').toUpperCase();
    if (code === 'TAB_WORKER_NOT_REGISTERED') return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return WORKER_NOT_REGISTERED_RE.test(msg);
}

async function ensureEphemeralTabForItem(params: {
  readonly workers: PluginTabWorkerFacade;
  readonly profileId: string;
  readonly existingHandle: PluginTabWorkerHandle | null;
  readonly platform: PostPlatform;
  readonly targetUrl: string;
  readonly mode: ExportMode;
  readonly tiktokWarmupSettleMs: number;
  readonly signal: AbortSignal;
}): Promise<PluginTabWorkerHandle> {
  const {
    workers,
    profileId,
    existingHandle,
    platform,
    targetUrl,
    mode,
    tiktokWarmupSettleMs,
    signal,
  } = params;
  const warmOriginUrl = resolveWarmOriginUrlForPlatform(platform, mode);

  if (warmOriginUrl) {
    if (!existingHandle) {
      return workers.ensure({
        profileId,
        workerKey: INTERCEPTOR_WORKER_KEY,
        url: warmOriginUrl,
        reuseExisting: false,
        openIfMissing: true,
        active: false,
        preventDiscard: false,
        injectEarly: true,
        groupTitle: 'Workbench',
        loadTimeoutMs: 35_000,
        allowAutoLaunch: false,
        signal,
      });
    }
    const alreadyOnOrigin = hasSameOrigin(existingHandle.url, warmOriginUrl);
    return workers.ensure({
      profileId,
      workerKey: INTERCEPTOR_WORKER_KEY,
      tabId: existingHandle.tabId,
      url: warmOriginUrl,
      ...(alreadyOnOrigin ? {} : { navigateUrl: warmOriginUrl }),
      reuseExisting: true,
      openIfMissing: false,
      active: false,
      preventDiscard: false,
      injectEarly: true,
      groupTitle: 'Workbench',
      loadTimeoutMs: 35_000,
      allowAutoLaunch: false,
      signal,
    });
  }

  const navUrl = resolveNavigationUrlForPlatform(platform, targetUrl, mode);
  const requiresForegroundTab = platform === 'tiktok' || platform === 'facebook';

  // TikTok fresh-tab warmup: open /explore once per session and settle before first profile navigation
  if (!existingHandle && platform === 'tiktok' && tiktokWarmupSettleMs > 0) {
    const warmed = await workers.ensure({
      profileId,
      workerKey: INTERCEPTOR_WORKER_KEY,
      url: 'https://www.tiktok.com/explore',
      reuseExisting: false,
      openIfMissing: true,
      active: true,
      preventDiscard: false,
      injectEarly: true,
      groupTitle: 'Workbench',
      loadTimeoutMs: 35_000,
      allowAutoLaunch: false,
      signal,
    });
    const sleptOk = await sleepWithSignal(tiktokWarmupSettleMs, signal);
    if (!sleptOk || signal.aborted) {
      await warmed.close().catch(() => false);
      throw Error(typeof signal.reason === 'string' ? signal.reason : 'ABORTED');
    }
    return workers.ensure({
      profileId,
      workerKey: INTERCEPTOR_WORKER_KEY,
      tabId: warmed.tabId,
      url: navUrl,
      navigateUrl: navUrl,
      reuseExisting: true,
      openIfMissing: false,
      active: true,
      preventDiscard: false,
      injectEarly: true,
      groupTitle: 'Workbench',
      loadTimeoutMs: 35_000,
      allowAutoLaunch: false,
      signal,
    });
  }

  if (!existingHandle) {
    return workers.ensure({
      profileId,
      workerKey: INTERCEPTOR_WORKER_KEY,
      url: navUrl,
      reuseExisting: false,
      openIfMissing: true,
      active: requiresForegroundTab,
      preventDiscard: false,
      injectEarly: true,
      groupTitle: 'Workbench',
      loadTimeoutMs: 35_000,
      allowAutoLaunch: false,
      signal,
    });
  }

  return workers.ensure({
    profileId,
    workerKey: INTERCEPTOR_WORKER_KEY,
    tabId: existingHandle.tabId,
    url: navUrl,
    navigateUrl: navUrl,
    reuseExisting: true,
    openIfMissing: false,
    active: requiresForegroundTab,
    preventDiscard: false,
    injectEarly: true,
    groupTitle: 'Workbench',
    loadTimeoutMs: 35_000,
    allowAutoLaunch: false,
    signal,
  });
}

/**
 * Runs a worker's claimed items serially inside a single ephemeral non-CDP TabWorker tab
 * (`reuseExisting: false`, `preventDiscard: false`, `injectEarly: true`), reusing that single
 * tab across items for the same worker and always closing it immediately in `finally`.
 */
export async function runTabWorkerSessionLoop<Item>(
  opts: TabWorkerSessionLoopOptions<Item>,
): Promise<void> {
  const {
    host,
    profileId,
    jobSignal,
    soldierSignal,
    isStopped,
    claimNext,
    getTimeoutMs,
    getMaxTotalTimeoutMs,
    getTargetSpec,
    getInterTargetDelayMs,
    getMicroBreakDelayMs,
    tiktokWarmupSettleMs = 3_500,
    workerNotRegisteredRetryMs = 2_500,
    requeueItem,
    waitForNextItem,
    onCooldownStart,
    onItemStart,
    runItem,
    onItemAbortedByJob,
    onItemFailed,
    onItemFinally,
    onWorkerStart,
    onWorkerEnd,
  } = opts;

  const workers = host.workers;
  if (!workers) {
    throw Error('TAB_WORKER_FACADE_MISSING');
  }

  onWorkerStart?.();
  try {
    const workerSignal = soldierSignal ? AbortSignal.any([soldierSignal, jobSignal]) : jobSignal;
    let recreatesUsed = 0;
    let processedItemsOnProfile = 0;
    const processedByPlatform = new Map<PostPlatform, number>();

    const claimOrWaitNext = async (): Promise<Item | undefined> => {
      let next = claimNext();
      while (!next && !workerSignal.aborted && !isStopped() && waitForNextItem) {
        const hasMore = await waitForNextItem(workerSignal);
        if (!hasMore || workerSignal.aborted || isStopped()) return undefined;
        next = claimNext();
      }
      return next;
    };

    while (!workerSignal.aborted && !isStopped()) {
      const firstItem = await claimOrWaitNext();
      if (!firstItem) break;

      let pendingItem: Item | undefined = firstItem;
      let shouldRecreate = false;
      let cooldownWaitMs = 0;
      let handle: PluginTabWorkerHandle | null = null;

      try {
        const { canClaimOnProfile } = opts;

        while (!workerSignal.aborted && !isStopped()) {
          const current = pendingItem ?? (await claimOrWaitNext());
          pendingItem = undefined;
          if (!current) break;

          const spec = getTargetSpec(current);
          if (canClaimOnProfile) {
            const eligibility = canClaimOnProfile(profileId, current);
            if (!eligibility.allowed) {
              if (requeueItem && !jobSignal.aborted) {
                requeueItem(current);
              } else {
                onItemFailed(current, eligibility.reason ?? 'CRAWL_THROTTLED');
                onItemFinally(current);
              }
              cooldownWaitMs = Math.max(0, Math.trunc(eligibility.cooldownMs ?? 0));
              break;
            }
          }
          if (processedItemsOnProfile > 0) {
            const baseDelayMs = getInterTargetDelayMs
              ? Math.max(0, Math.trunc(getInterTargetDelayMs(spec.platform, current)))
              : computeInterTargetCooldownMs(spec.platform);
            const platformDone = processedByPlatform.get(spec.platform) ?? 0;
            const microBreakMs = getMicroBreakDelayMs
              ? Math.max(0, Math.trunc(getMicroBreakDelayMs(spec.platform, platformDone)))
              : getInterTargetDelayMs
                ? 0
                : computeMicroBreakMs(spec.platform, platformDone);
            const delayMs = baseDelayMs + microBreakMs;
            if (delayMs > 0) {
              onCooldownStart?.(spec.platform, delayMs, current);
              const sleptOk = await sleepWithSignal(delayMs, workerSignal);
              if (!sleptOk || workerSignal.aborted || isStopped()) {
                if (requeueItem && !jobSignal.aborted) {
                  requeueItem(current);
                } else {
                  onItemAbortedByJob(current, '任务在冷却等待期间已停止');
                  onItemFinally(current);
                }
                break;
              }
            }
          }
          processedItemsOnProfile += 1;
          processedByPlatform.set(spec.platform, (processedByPlatform.get(spec.platform) ?? 0) + 1);

          onItemStart(current);
          const idleTimeoutMs = getTimeoutMs(current);
          const maxTotalTimeoutMs = getMaxTotalTimeoutMs
            ? getMaxTotalTimeoutMs(current)
            : idleTimeoutMs * 4;
          const timeoutCtrl = createProgressAwareTimeoutController({
            idleTimeoutMs,
            maxTotalTimeoutMs,
          });
          const itemSignal = soldierSignal
            ? AbortSignal.any([soldierSignal, jobSignal, timeoutCtrl.signal])
            : AbortSignal.any([jobSignal, timeoutCtrl.signal]);

          const navigateToTarget = async (urlOverride?: string): Promise<PluginTabWorkerHandle> => {
            const navUrl =
              urlOverride ??
              resolveNavigationUrlForPlatform(spec.platform, spec.targetUrl, spec.mode);
            const navigated = await workers.ensure({
              profileId,
              workerKey: INTERCEPTOR_WORKER_KEY,
              ...(handle
                ? {
                    tabId: handle.tabId,
                    navigateUrl: navUrl,
                    reuseExisting: true,
                    openIfMissing: false,
                  }
                : {
                    reuseExisting: false,
                    openIfMissing: true,
                  }),
              url: navUrl,
              active: spec.platform === 'tiktok',
              preventDiscard: false,
              injectEarly: true,
              groupTitle: 'Workbench',
              loadTimeoutMs: 35_000,
              allowAutoLaunch: false,
              signal: itemSignal,
            });
            handle = navigated;
            return navigated;
          };

          try {
            handle = await ensureEphemeralTabForItem({
              workers,
              profileId,
              existingHandle: handle,
              platform: spec.platform,
              targetUrl: spec.targetUrl,
              mode: spec.mode,
              tiktokWarmupSettleMs,
              signal: itemSignal,
            });
            try {
              await runItem(
                current,
                handle,
                itemSignal,
                navigateToTarget,
                timeoutCtrl.reportProgress,
              );
            } catch (runErr) {
              if (
                isTabWorkerNotRegistered(runErr) &&
                handle &&
                !itemSignal.aborted &&
                !workerSignal.aborted &&
                !isStopped()
              ) {
                const retryWaitOk =
                  workerNotRegisteredRetryMs > 0
                    ? await sleepWithSignal(workerNotRegisteredRetryMs, itemSignal)
                    : !itemSignal.aborted;
                if (!retryWaitOk || itemSignal.aborted) {
                  throw runErr;
                }
                handle = await workers.ensure({
                  profileId,
                  workerKey: INTERCEPTOR_WORKER_KEY,
                  tabId: handle.tabId,
                  url: handle.url,
                  reuseExisting: true,
                  openIfMissing: false,
                  active: spec.platform === 'tiktok',
                  preventDiscard: false,
                  injectEarly: true,
                  groupTitle: 'Workbench',
                  loadTimeoutMs: 35_000,
                  allowAutoLaunch: false,
                  signal: itemSignal,
                });
                await runItem(
                  current,
                  handle,
                  itemSignal,
                  navigateToTarget,
                  timeoutCtrl.reportProgress,
                );
              } else {
                throw runErr;
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (itemSignal.aborted && jobSignal.aborted) {
              onItemAbortedByJob(current, msg);
            } else {
              onItemFailed(current, msg);
            }

            if (!workerSignal.aborted && !isStopped() && isTabWorkerDead(err)) {
              if (recreatesUsed < 1) {
                recreatesUsed += 1;
                shouldRecreate = true;
              }
              break;
            }
          } finally {
            timeoutCtrl.dispose();
            onItemFinally(current);
          }
        }
      } finally {
        if (handle) {
          await handle.close().catch(() => false);
          handle = null;
        }
      }

      if (cooldownWaitMs > 0 && !workerSignal.aborted && !isStopped()) {
        const waitSliceMs = Math.min(cooldownWaitMs, 60_000);
        const sleptOk = await sleepWithSignal(waitSliceMs, workerSignal);
        if (!sleptOk || workerSignal.aborted || isStopped()) {
          break;
        }
        continue;
      }

      if (!shouldRecreate) {
        break;
      }
    }
  } finally {
    onWorkerEnd?.();
  }
}
