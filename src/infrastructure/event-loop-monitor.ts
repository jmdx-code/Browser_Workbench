import { devDiag } from '../shared/dev-diagnostics.js';

export interface EventLoopLagSample {
  readonly lagMs: number;
  readonly thresholdMs: number;
  readonly rssMb: number;
}

export interface EventLoopMonitorOptions {
  readonly intervalMs?: number;
  readonly thresholdMs?: number;
  readonly throttleMs?: number;
  readonly now?: () => number;
  readonly onLag?: (sample: EventLoopLagSample) => void;
}

export interface EventLoopMonitorHandle {
  stop: () => void;
}

/**
 * Periodically samples timer drift to detect and log Node.js main-thread event loop stalls.
 */
export function startEventLoopMonitor(
  options: EventLoopMonitorOptions = {},
): EventLoopMonitorHandle {
  const intervalMs = Math.max(5, Math.round(options.intervalMs ?? 5_000));
  const thresholdMs = Math.max(1, Math.round(options.thresholdMs ?? 2_000));
  const throttleMs = Math.max(0, Math.round(options.throttleMs ?? 15_000));
  const now = options.now ?? Date.now;

  let stopped = false;
  let expected = now() + intervalMs;
  let lastEmittedAt = -Infinity;

  const timer = setInterval(() => {
    if (stopped) return;
    const current = now();
    const lagMs = Math.max(0, current - expected);
    expected = current + intervalMs;
    if (lagMs <= thresholdMs) return;
    if (current - lastEmittedAt < throttleMs) return;
    lastEmittedAt = current;
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    devDiag.emit('WARN', 'SYSTEM', 'EVENT_LOOP_LAG', {
      reason: `主线程事件循环延迟 ${lagMs}ms（阈值 ${thresholdMs}ms），RSS ${rssMb}MB`,
      data: { lagMs, thresholdMs, rssMb },
    });
    options.onLag?.({ lagMs, thresholdMs, rssMb });
  }, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
