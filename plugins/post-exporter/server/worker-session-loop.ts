import type { PluginBrowserSessionHandle, PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { createProgressAwareTimeoutController } from './tab-worker-session-loop.js';

export interface WorkerSessionLoopOptions<Item> {
  readonly host: PluginHostSdk;
  readonly profileId: string;
  readonly purpose: string;
  readonly jobSignal: AbortSignal;
  readonly soldierSignal: AbortSignal;
  readonly isStopped: () => boolean;
  readonly claimNext: () => Item | undefined;
  readonly getTimeoutMs: (item: Item) => number;
  readonly getMaxTotalTimeoutMs?: (item: Item) => number;
  readonly onItemStart: (item: Item) => void;
  readonly runItem: (
    item: Item,
    session: PluginBrowserSessionHandle,
    itemSignal: AbortSignal,
    reportProgress?: (progressValue?: number | string) => boolean,
  ) => Promise<void>;
  readonly onItemAbortedByJob: (item: Item, message: string) => void;
  readonly onItemFailed: (item: Item, message: string) => void;
  readonly onItemFinally: (item: Item) => void;
  readonly onWorkerStart?: () => void;
  readonly onWorkerEnd?: () => void;
}

const CARRIER_CONNECTION_DEAD_RE = /BROWSER_CONNECTION_LOST|KERNEL_|TARGET_CLOSED|Target closed/i;

/**
 * Determines whether an extraction failure reflects a closed tab or dead browser connection
 * rather than a target-level timeout or page-level parse error.
 */
export function isCarrierConnectionDead(
  session: PluginBrowserSessionHandle,
  err: unknown,
): boolean {
  const pageClosed =
    Boolean(session.page) && typeof session.page.isClosed === 'function' && session.page.isClosed();
  if (pageClosed) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return CARRIER_CONNECTION_DEAD_RE.test(msg);
}

/**
 * Runs a worker's claimed items serially inside a single ephemeral worker-scoped browser session.
 * Recreates the worker session at most once if the underlying tab/connection dies while the job is active.
 */
export async function runWorkerSessionLoop<Item>(
  opts: WorkerSessionLoopOptions<Item>,
): Promise<void> {
  const {
    host,
    profileId,
    purpose,
    jobSignal,
    soldierSignal,
    isStopped,
    claimNext,
    getTimeoutMs,
    getMaxTotalTimeoutMs,
    onItemStart,
    runItem,
    onItemAbortedByJob,
    onItemFailed,
    onItemFinally,
    onWorkerStart,
    onWorkerEnd,
  } = opts;

  onWorkerStart?.();
  let releasePermit: (() => void) | null = null;
  try {
    const workerSignal = AbortSignal.any([soldierSignal, jobSignal]);
    releasePermit = await host.workboard.acquireCarrierSlotAndLaunch({
      carrierId: profileId,
      signal: workerSignal,
      allowAutoLaunch: false,
      launchTimeoutMs: 25_000,
    });

    let recreatesUsed = 0;

    while (!workerSignal.aborted && !isStopped()) {
      const firstItem = claimNext();
      if (!firstItem) break;

      let pendingItem: Item | undefined = firstItem;
      let shouldRecreate = false;

      try {
        await host.browser.withSession(
          {
            profileId,
            initialUrl: 'about:blank',
            foreground: false,
            allowAutoLaunch: false,
            closeBrowserOnFinish: false,
            signal: workerSignal,
            purpose,
          },
          async (session) => {
            while (!workerSignal.aborted && !isStopped()) {
              const current = pendingItem ?? claimNext();
              pendingItem = undefined;
              if (!current) break;

              onItemStart(current);

              const idleTimeoutMs = getTimeoutMs(current);
              const maxTotalTimeoutMs = getMaxTotalTimeoutMs
                ? getMaxTotalTimeoutMs(current)
                : idleTimeoutMs * 4;
              const timeoutCtrl = createProgressAwareTimeoutController({
                idleTimeoutMs,
                maxTotalTimeoutMs,
              });
              const itemSignal = AbortSignal.any([soldierSignal, jobSignal, timeoutCtrl.signal]);

              try {
                await runItem(current, session, itemSignal, timeoutCtrl.reportProgress);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (itemSignal.aborted && jobSignal.aborted) {
                  onItemAbortedByJob(current, msg);
                } else {
                  onItemFailed(current, msg);
                }

                if (
                  !workerSignal.aborted &&
                  !isStopped() &&
                  isCarrierConnectionDead(session, err)
                ) {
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
          },
        );
      } catch (sessionErr) {
        if (pendingItem) {
          onItemStart(pendingItem);
          const msg = sessionErr instanceof Error ? sessionErr.message : String(sessionErr);
          if (jobSignal.aborted) {
            onItemAbortedByJob(pendingItem, msg);
          } else {
            onItemFailed(pendingItem, msg);
          }
          onItemFinally(pendingItem);
          pendingItem = undefined;
        }
        shouldRecreate = false;
      }

      if (!shouldRecreate) {
        break;
      }
    }
  } finally {
    onWorkerEnd?.();
    releasePermit?.();
  }
}
