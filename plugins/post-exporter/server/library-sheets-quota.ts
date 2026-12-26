import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  SheetsWriteAbortedBeforeSendError,
  getActiveSheetsTraceContext,
  getGlobalSheetsTraceAls,
  isAbortedBeforeSendError,
  setGlobalSheetsTraceAls,
  type SheetsHttpAttemptEvent,
  type SheetsHttpAttemptKind,
  type SheetsHttpBeforeAttemptContext,
  type SheetsHttpTraceContext,
} from '../../../src/shared/plugin-sdk.js';
import type { WriteBatchTelemetry, WriteStageId } from './library-write-schema.js';

export type SheetsQuotaPriority = 'normal' | 'high';

export class SheetsQuotaAbortedError extends Error {
  readonly code = 'SHEETS_QUOTA_ABORTED';

  constructor(message = '配额等待期间收到暂停/停止指令，未发送远程请求') {
    super(message);
    this.name = 'SheetsQuotaAbortedError';
  }
}

export interface SheetsQuotaWaitNotice {
  readonly kind: SheetsHttpAttemptKind;
  readonly reason: string;
  readonly waitMs: number;
  readonly retryAtMs: number;
}

export interface SheetsQuotaPermit {
  readonly id: string;
  readonly accountScope: string;
  readonly kind: SheetsHttpAttemptKind;
  readonly priority: SheetsQuotaPriority;
  readonly waited: boolean;
  readonly waitMs: number;
  readonly acquiredAtMs: number;
  readonly cooldownGenerationAtAcquire: number;
  consumed: boolean;
}

export interface AccountSheetsQuotaOptions {
  readonly windowMs?: number;
  readonly readSoftLimit?: number;
  readonly readVerifyLimit?: number;
  readonly writeSoftLimit?: number;
  readonly writeVerifyLimit?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

interface QuotaWaiter {
  readonly accountScope: string;
  readonly priority: SheetsQuotaPriority;
  readonly signal: AbortSignal | null | undefined;
  readonly onWait: ((notice: SheetsQuotaWaitNotice) => void) | undefined;
  readonly resolve: (permit: SheetsQuotaPermit) => void;
  readonly reject: (err: unknown) => void;
  enqueuedAtMs: number;
  waited: boolean;
  totalWaitMs: number;
  aborted: boolean;
}

interface AccountQuotaLane {
  readonly timestamps: number[];
  readonly queue: QuotaWaiter[];
  cooldownUntilMs: number;
  cooldownReason: string | null;
  cooldownGeneration: number;
  pumping: boolean;
  wakeController: AbortController | null;
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? Error('ABORTED'));
    return Promise.resolve();
  }
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? Error('ABORTED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Error('ABORTED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function ensureSharedTraceAls(): AsyncLocalStorage<SheetsHttpTraceContext> {
  const existing = getGlobalSheetsTraceAls();
  if (existing) {
    return existing as AsyncLocalStorage<SheetsHttpTraceContext>;
  }
  const created = new AsyncLocalStorage<SheetsHttpTraceContext>();
  setGlobalSheetsTraceAls(created);
  return created;
}

export function runWithSheetsTraceContext<T>(ctx: SheetsHttpTraceContext, fn: () => T): T {
  return ensureSharedTraceAls().run(ctx, fn);
}

/**
 * Per-account Google Sheets quota scheduler with separate read and write queues,
 * sliding 60s window budgets, reserved verification headroom (`high` priority),
 * shared per-account 429 cooldowns, and abortable waits.
 */
export class AccountSheetsQuotaScheduler {
  private readonly windowMs: number;
  private readonly readSoftLimit: number;
  private readonly readVerifyLimit: number;
  private readonly writeSoftLimit: number;
  private readonly writeVerifyLimit: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  private readonly lanes = new Map<string, AccountQuotaLane>();
  private readonly waitSeqByAccount = new Map<string, number>();

  constructor(options?: AccountSheetsQuotaOptions) {
    this.windowMs = options?.windowMs ?? 60_000;
    this.readSoftLimit = options?.readSoftLimit ?? 50;
    this.readVerifyLimit = options?.readVerifyLimit ?? 56;
    this.writeSoftLimit = options?.writeSoftLimit ?? 50;
    this.writeVerifyLimit = options?.writeVerifyLimit ?? 56;
    this.nowFn = options?.now ?? (() => Date.now());
    this.sleepFn = options?.sleep ?? defaultSleepAbortable;
  }

  private getLane(accountScope: string, kind: SheetsHttpAttemptKind): AccountQuotaLane {
    const key = `${accountScope}:${kind}`;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = {
        timestamps: [],
        queue: [],
        cooldownUntilMs: 0,
        cooldownReason: null,
        cooldownGeneration: 0,
        pumping: false,
        wakeController: null,
      };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  getAccountWaitSeq(accountScope: string): number {
    return this.waitSeqByAccount.get(accountScope) ?? 0;
  }

  isPermitFresh(permit: SheetsQuotaPermit): boolean {
    if (permit.consumed) return false;
    const lane = this.getLane(permit.accountScope, permit.kind);
    const nowMs = this.nowFn();
    this.pruneWindow(lane, nowMs);
    if (lane.cooldownUntilMs > nowMs) return false;
    if (lane.cooldownGeneration !== permit.cooldownGenerationAtAcquire) return false;
    return nowMs - permit.acquiredAtMs < this.windowMs;
  }

  private limitFor(kind: SheetsHttpAttemptKind, priority: SheetsQuotaPriority): number {
    if (kind === 'read') {
      return priority === 'high' ? this.readVerifyLimit : this.readSoftLimit;
    }
    return priority === 'high' ? this.writeVerifyLimit : this.writeSoftLimit;
  }

  private pruneWindow(lane: AccountQuotaLane, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (lane.timestamps.length > 0 && (lane.timestamps[0] ?? 0) <= cutoff) {
      lane.timestamps.shift();
    }
    if (lane.cooldownUntilMs > 0 && lane.cooldownUntilMs <= nowMs) {
      lane.cooldownUntilMs = 0;
      lane.cooldownReason = null;
    }
  }

  private computeWaitMs(
    lane: AccountQuotaLane,
    kind: SheetsHttpAttemptKind,
    priority: SheetsQuotaPriority,
    nowMs: number,
  ): { readonly waitMs: number; readonly reason: string } {
    this.pruneWindow(lane, nowMs);
    let waitMs = 0;
    let reason = '';
    if (lane.cooldownUntilMs > nowMs) {
      waitMs = lane.cooldownUntilMs - nowMs;
      reason =
        lane.cooldownReason ??
        `同账号 Google Sheets ${kind === 'read' ? '读' : '写'}通道限流冷却中`;
    }
    const cap = this.limitFor(kind, priority);
    if (lane.timestamps.length >= cap) {
      const oldest = lane.timestamps[0] ?? nowMs;
      const budgetWait = Math.max(1, oldest + this.windowMs - nowMs);
      if (budgetWait > waitMs) {
        waitMs = budgetWait;
        reason =
          kind === 'read'
            ? `等待同账号 Google Sheets 读配额窗口释放（已用 ${lane.timestamps.length}/${cap}，保留核对余量）`
            : `等待同账号 Google Sheets 写配额窗口释放（已用 ${lane.timestamps.length}/${cap}）`;
      }
    }
    return { waitMs, reason };
  }

  /**
   * Records a confirmed per-account 429 cooldown so sibling concurrent tasks on the same account
   * pause cleanly instead of piling onto rate limits.
   */
  recordRateLimitCooldown(
    accountScope: string,
    kind: SheetsHttpAttemptKind,
    waitMs: number,
    reason?: string,
  ): void {
    if (waitMs <= 0) return;
    const lane = this.getLane(accountScope, kind);
    const until = this.nowFn() + waitMs;
    if (until > lane.cooldownUntilMs) {
      lane.cooldownUntilMs = until;
      lane.cooldownGeneration += 1;
      lane.cooldownReason =
        reason ?? `Google Sheets ${kind === 'read' ? '读' : '写'}通道触发限流 (429) 退避等待`;
    }
  }

  /**
   * Inspects current sliding-window usage for diagnostics and tests.
   */
  inspectLane(
    accountScope: string,
    kind: SheetsHttpAttemptKind,
  ): {
    readonly usedInWindow: number;
    readonly softLimit: number;
    readonly verifyLimit: number;
    readonly cooldownRemainingMs: number;
    readonly queuedCount: number;
  } {
    const lane = this.getLane(accountScope, kind);
    const nowMs = this.nowFn();
    this.pruneWindow(lane, nowMs);
    return {
      usedInWindow: lane.timestamps.length,
      softLimit: this.limitFor(kind, 'normal'),
      verifyLimit: this.limitFor(kind, 'high'),
      cooldownRemainingMs: Math.max(0, lane.cooldownUntilMs - nowMs),
      queuedCount: lane.queue.filter((w) => !w.aborted).length,
    };
  }

  async acquire(params: {
    readonly accountScope: string;
    readonly kind: SheetsHttpAttemptKind;
    readonly priority?: SheetsQuotaPriority;
    readonly signal?: AbortSignal | null;
    readonly onWait?: (notice: SheetsQuotaWaitNotice) => void;
  }): Promise<SheetsQuotaPermit> {
    const priority = params.priority ?? 'normal';
    if (params.signal?.aborted) {
      throw new SheetsQuotaAbortedError();
    }
    const lane = this.getLane(params.accountScope, params.kind);

    // Fast path: empty queue and immediately available within budget & cooldown -> 0ms overhead!
    if (!lane.pumping && lane.queue.length === 0) {
      const nowMs = this.nowFn();
      const { waitMs } = this.computeWaitMs(lane, params.kind, priority, nowMs);
      if (waitMs === 0) {
        lane.timestamps.push(nowMs);
        return {
          id: randomUUID(),
          accountScope: params.accountScope,
          kind: params.kind,
          priority,
          waited: false,
          waitMs: 0,
          acquiredAtMs: nowMs,
          cooldownGenerationAtAcquire: lane.cooldownGeneration,
          consumed: false,
        };
      }
    }

    return await new Promise<SheetsQuotaPermit>((resolve, reject) => {
      const waiter: QuotaWaiter = {
        accountScope: params.accountScope,
        priority,
        signal: params.signal,
        onWait: params.onWait,
        resolve,
        reject,
        enqueuedAtMs: this.nowFn(),
        waited: false,
        totalWaitMs: 0,
        aborted: false,
      };
      if (params.signal) {
        const onAbort = () => {
          waiter.aborted = true;
          const idx = lane.queue.indexOf(waiter);
          if (idx >= 0) lane.queue.splice(idx, 1);
          reject(new SheetsQuotaAbortedError());
        };
        if (params.signal.aborted) {
          onAbort();
          return;
        }
        params.signal.addEventListener('abort', onAbort, { once: true });
      }
      // Insert `high` priority waiters ahead of `normal` waiters (FIFO within each priority).
      let insertedAtHead = false;
      if (priority === 'high') {
        const firstNormalIdx = lane.queue.findIndex((w) => w.priority === 'normal');
        if (firstNormalIdx >= 0) {
          lane.queue.splice(firstNormalIdx, 0, waiter);
          insertedAtHead = firstNormalIdx === 0;
        } else {
          lane.queue.push(waiter);
          insertedAtHead = lane.queue.length === 1;
        }
      } else {
        lane.queue.push(waiter);
        insertedAtHead = lane.queue.length === 1;
      }
      if (insertedAtHead && lane.wakeController && !lane.wakeController.signal.aborted) {
        lane.wakeController.abort('PRIORITY_PREEMPT');
      }
      void this.pumpLane(lane, params.kind);
    });
  }

  private async pumpLane(lane: AccountQuotaLane, kind: SheetsHttpAttemptKind): Promise<void> {
    if (lane.pumping) return;
    lane.pumping = true;
    try {
      while (lane.queue.length > 0) {
        // Drop aborted waiters first
        while (lane.queue.length > 0 && lane.queue[0]?.aborted) {
          lane.queue.shift();
        }
        const next = lane.queue[0];
        if (!next) break;
        const nowMs = this.nowFn();
        const { waitMs, reason } = this.computeWaitMs(lane, kind, next.priority, nowMs);
        if (waitMs === 0) {
          lane.queue.shift();
          if (!next.aborted) {
            lane.timestamps.push(nowMs);
            next.resolve({
              id: randomUUID(),
              accountScope: next.accountScope,
              kind,
              priority: next.priority,
              waited: next.waited,
              waitMs: Math.max(next.totalWaitMs, Math.max(0, nowMs - next.enqueuedAtMs)),
              acquiredAtMs: nowMs,
              cooldownGenerationAtAcquire: lane.cooldownGeneration,
              consumed: false,
            });
          }
          continue;
        }
        const retryAtMs = nowMs + waitMs;
        next.waited = true;
        next.totalWaitMs += waitMs;
        this.waitSeqByAccount.set(
          next.accountScope,
          (this.waitSeqByAccount.get(next.accountScope) ?? 0) + 1,
        );
        next.onWait?.({ kind, reason, waitMs, retryAtMs });
        const wakeCtrl = new AbortController();
        lane.wakeController = wakeCtrl;
        const onWaiterAbort = () => {
          if (!wakeCtrl.signal.aborted) wakeCtrl.abort('WAITER_ABORTED');
        };
        if (next.signal) {
          if (next.signal.aborted) {
            onWaiterAbort();
          } else {
            next.signal.addEventListener('abort', onWaiterAbort, { once: true });
          }
        }
        try {
          await this.sleepFn(waitMs, wakeCtrl.signal);
        } catch {
          // Only reject if the waiter itself was aborted; priority preemption simply loops & serves head!
          if (next.signal?.aborted && !next.aborted) {
            next.aborted = true;
            const idx = lane.queue.indexOf(next);
            if (idx >= 0) lane.queue.splice(idx, 1);
            next.reject(new SheetsQuotaAbortedError());
          }
        } finally {
          if (next.signal) next.signal.removeEventListener('abort', onWaiterAbort);
          if (lane.wakeController === wakeCtrl) lane.wakeController = null;
        }
      }
    } finally {
      lane.pumping = false;
    }
  }
}

export interface BatchMetricsSnapshot {
  readonly readCount: number;
  readonly writeCount: number;
  readonly metricsSource: 'http_actual' | 'estimated' | 'unavailable';
  readonly httpRetryCount: number;
  readonly quotaWaitCount: number;
  readonly quotaWaitMs: number;
  readonly cacheHitCount: number;
  readonly exportReadCount: number;
  readonly externalVerifyReadCount: number;
  readonly stageReadCounts: Readonly<Partial<Record<WriteStageId, number>>>;
  readonly stageWriteCounts: Readonly<Partial<Record<WriteStageId, number>>>;
}

/**
 * Single-source per-batch request metrics collector.
 * Attributes every actual HTTP attempt emitted by GoogleSheetsRestClient strictly to this batch's
 * AsyncLocalStorage context — never subtracts global counters across parallel batches!
 */
export class BatchSheetsMetricsCollector {
  readonly accountScope: string;
  readonly batchId: string;
  readonly phase: SheetsHttpTraceContext['phase'];
  private currentStage: WriteStageId;
  private httpReadCount = 0;
  private httpWriteCount = 0;
  private estimatedReadCount = 0;
  private estimatedWriteCount = 0;
  private httpAttemptSeq = 0;
  private httpRetryCount = 0;
  private quotaWaitCount = 0;
  private quotaWaitMs = 0;
  private cacheHitCount = 0;
  private exportReadCount = 0;
  private externalVerifyReadCount = 0;
  private readonly stageReads: Partial<Record<WriteStageId, number>> = {};
  private readonly stageWrites: Partial<Record<WriteStageId, number>> = {};
  private readonly onChange: (() => void) | undefined;

  constructor(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly phase: SheetsHttpTraceContext['phase'];
    readonly initialStage?: WriteStageId;
    readonly onChange?: () => void;
  }) {
    this.accountScope = params.accountScope;
    this.batchId = params.batchId;
    this.phase = params.phase;
    this.currentStage = params.initialStage ?? 'check_sheet';
    this.onChange = params.onChange;
  }

  setStage(stage: WriteStageId): void {
    this.currentStage = stage;
  }

  getStage(): WriteStageId {
    return this.currentStage;
  }

  run<T>(fn: () => T): T {
    const ctx: SheetsHttpTraceContext = {
      accountScope: this.accountScope,
      batchId: this.batchId,
      phase: this.phase,
      getStage: () => this.currentStage,
      onAttempt: (event) => this.recordHttpAttempt(event),
    };
    return runWithSheetsTraceContext(ctx, fn);
  }

  recordHttpAttempt(event: SheetsHttpAttemptEvent): void {
    this.httpAttemptSeq += 1;
    const stage = this.currentStage;
    if (event.kind === 'read') {
      this.httpReadCount += 1;
      this.stageReads[stage] = (this.stageReads[stage] ?? 0) + 1;
    } else {
      this.httpWriteCount += 1;
      this.stageWrites[stage] = (this.stageWrites[stage] ?? 0) + 1;
    }
    if (event.isRetry) {
      this.httpRetryCount += 1;
    }
    this.onChange?.();
  }

  /**
   * Wraps a host SDK Sheets call: if GoogleSheetsRestClient emitted real HTTP attempts inside `fn`,
   * uses those exact HTTP counts without double-counting; otherwise records an explicitly labeled
   * `estimated` count (for pure in-memory mock facades in unit tests).
   */
  async trackHostCall<T>(
    kind: SheetsHttpAttemptKind,
    estimatedHttpCount: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const seqBefore = this.httpAttemptSeq;
    let abortedBeforeSend = false;
    try {
      return await fn();
    } catch (err) {
      if (isAbortedBeforeSendError(err) || err instanceof SheetsQuotaAbortedError) {
        abortedBeforeSend = true;
      }
      throw err;
    } finally {
      if (!abortedBeforeSend && this.httpAttemptSeq === seqBefore && estimatedHttpCount > 0) {
        const stage = this.currentStage;
        if (kind === 'read') {
          this.estimatedReadCount += estimatedHttpCount;
          this.stageReads[stage] = (this.stageReads[stage] ?? 0) + estimatedHttpCount;
        } else {
          this.estimatedWriteCount += estimatedHttpCount;
          this.stageWrites[stage] = (this.stageWrites[stage] ?? 0) + estimatedHttpCount;
        }
        this.onChange?.();
      }
    }
  }

  recordQuotaWait(waitMs: number): void {
    this.quotaWaitCount += 1;
    this.quotaWaitMs += Math.max(0, Math.round(waitMs));
    this.onChange?.();
  }

  recordCacheHit(count = 1): void {
    this.cacheHitCount += count;
  }

  recordExportRead(count = 1): void {
    this.exportReadCount += count;
  }

  recordExternalVerifyRead(count = 1): void {
    this.externalVerifyReadCount += count;
  }

  snapshot(): BatchMetricsSnapshot {
    const hasActual = this.httpReadCount > 0 || this.httpWriteCount > 0;
    const hasEstimated = this.estimatedReadCount > 0 || this.estimatedWriteCount > 0;
    const metricsSource: BatchMetricsSnapshot['metricsSource'] =
      hasActual && !hasEstimated
        ? 'http_actual'
        : hasActual || hasEstimated
          ? 'estimated'
          : 'unavailable';
    return {
      readCount: this.httpReadCount + this.estimatedReadCount,
      writeCount: this.httpWriteCount + this.estimatedWriteCount,
      metricsSource,
      httpRetryCount: this.httpRetryCount,
      quotaWaitCount: this.quotaWaitCount,
      quotaWaitMs: this.quotaWaitMs,
      cacheHitCount: this.cacheHitCount,
      exportReadCount: this.exportReadCount,
      externalVerifyReadCount: this.externalVerifyReadCount,
      stageReadCounts: { ...this.stageReads },
      stageWriteCounts: { ...this.stageWrites },
    };
  }

  applyToTelemetry(
    telemetry: WriteBatchTelemetry,
    options?: {
      readonly baseReadCount?: number;
      readonly baseWriteCount?: number;
      readonly previewReadCount?: number;
      readonly previewWriteCount?: number;
    },
  ): WriteBatchTelemetry {
    const snap = this.snapshot();
    const baseRead = options?.baseReadCount ?? 0;
    const baseWrite = options?.baseWriteCount ?? 0;
    const execReads = baseRead + snap.readCount;
    const execWrites = baseWrite + snap.writeCount;
    const previewReads = options?.previewReadCount ?? telemetry.previewSheetsReadCount ?? 0;
    const previewWrites = options?.previewWriteCount ?? telemetry.previewSheetsWriteCount ?? 0;
    const isPreviewPhase = this.phase === 'preview';
    return {
      ...telemetry,
      sheetsReadCount: execReads,
      sheetsWriteCount: execWrites,
      metricsSource:
        snap.metricsSource !== 'unavailable'
          ? snap.metricsSource
          : (telemetry.metricsSource ?? 'unavailable'),
      previewSheetsReadCount: isPreviewPhase ? execReads : previewReads,
      previewSheetsWriteCount: isPreviewPhase ? execWrites : previewWrites,
      totalOperationReadCount: isPreviewPhase ? execReads : previewReads + execReads,
      totalOperationWriteCount: isPreviewPhase ? execWrites : previewWrites + execWrites,
      httpRetryCount:
        (telemetry.httpRetryCount ?? 0) > snap.httpRetryCount
          ? telemetry.httpRetryCount
          : snap.httpRetryCount,
      quotaWaitCount: snap.quotaWaitCount,
      quotaWaitMs: snap.quotaWaitMs,
      cacheHitCount: snap.cacheHitCount,
      exportReadCount: snap.exportReadCount,
      externalVerifyReadCount: snap.externalVerifyReadCount,
      stageReadCounts: snap.stageReadCounts,
      stageWriteCounts: snap.stageWriteCounts,
    };
  }
}

const preAcquiredWritePermitAls = new AsyncLocalStorage<SheetsQuotaPermit>();

export function runWithPreAcquiredWritePermit<T>(
  permit: SheetsQuotaPermit | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!permit) return fn();
  return preAcquiredWritePermitAls.run(permit, fn);
}

export function getActivePreAcquiredWritePermit(): SheetsQuotaPermit | undefined {
  return preAcquiredWritePermitAls.getStore();
}

/**
 * Runs a single managed Google Sheets SDK call so that:
 * 1. The 1st HTTP attempt reuses a single acquired (or pre-acquired) quota permit without double-charging.
 * 2. Every additional real HTTP attempt inside the SDK call (e.g. `readRanges` >40-range split,
 *    `readSheetValues` dual read, or 429/5xx/401 retry) acquires its own quota permit BEFORE `fetch`.
 * 3. Any structured HTTP 429 immediately notifies the per-account lane cooldown for sibling tasks.
 * 4. Pure in-memory mock facades (which never invoke `beforeAttempt`) still charge 1 permit cleanly.
 */
export async function runWithManagedSheetsQuotaCall<T>(params: {
  readonly accountScope?: string;
  readonly kind: SheetsHttpAttemptKind;
  readonly priority: SheetsQuotaPriority;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly signal?: AbortSignal | null;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
  readonly preAcquiredPermit?: SheetsQuotaPermit | null;
  readonly fn: () => Promise<T>;
}): Promise<T> {
  const {
    accountScope,
    kind,
    priority,
    quota,
    collector,
    signal,
    onQuotaWait,
    preAcquiredPermit,
    fn,
  } = params;

  if (!quota || !accountScope) {
    if (!signal) return fn();
    const parent = getActiveSheetsTraceContext();
    const signalOnlyCtx: SheetsHttpTraceContext = {
      accountScope: parent?.accountScope ?? accountScope ?? 'unmanaged',
      batchId: parent?.batchId ?? collector?.batchId ?? 'managed_call',
      phase: parent?.phase ?? collector?.phase ?? 'execution',
      getStage: parent?.getStage ?? (() => collector?.getStage() ?? 'check_sheet'),
      signal,
      ...(parent?.beforeAttempt ? { beforeAttempt: parent.beforeAttempt } : {}),
      onAttempt: (event) => {
        if (parent) parent.onAttempt(event);
        else collector?.recordHttpAttempt(event);
      },
    };
    return runWithSheetsTraceContext(signalOnlyCtx, () => fn());
  }

  const handleWait = (notice: SheetsQuotaWaitNotice): void => {
    collector?.recordQuotaWait(notice.waitMs);
    onQuotaWait?.(notice);
  };

  let initialPermit: SheetsQuotaPermit;
  if (
    preAcquiredPermit &&
    !preAcquiredPermit.consumed &&
    preAcquiredPermit.accountScope === accountScope &&
    preAcquiredPermit.kind === kind
  ) {
    initialPermit = preAcquiredPermit;
  } else {
    initialPermit = await quota.acquire({
      accountScope,
      kind,
      priority,
      signal: signal ?? null,
      onWait: handleWait,
    });
  }

  const parentCtx = getActiveSheetsTraceContext();
  const effectiveSignal = signal ?? parentCtx?.signal ?? null;
  const childCtx: SheetsHttpTraceContext = {
    accountScope: parentCtx?.accountScope ?? accountScope,
    batchId: parentCtx?.batchId ?? collector?.batchId ?? 'managed_call',
    phase: parentCtx?.phase ?? collector?.phase ?? 'execution',
    getStage: parentCtx?.getStage ?? (() => collector?.getStage() ?? 'check_sheet'),
    ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    beforeAttempt: async (httpCtx: SheetsHttpBeforeAttemptContext) => {
      if ((httpCtx.signal ?? effectiveSignal)?.aborted) {
        throw new SheetsWriteAbortedBeforeSendError();
      }
      if (!initialPermit.consumed && httpCtx.kind === initialPermit.kind) {
        initialPermit.consumed = true;
        return;
      }
      await quota.acquire({
        accountScope,
        kind: httpCtx.kind,
        priority,
        signal: httpCtx.signal ?? effectiveSignal ?? null,
        onWait: handleWait,
      });
    },
    onAttempt: (event: SheetsHttpAttemptEvent) => {
      if (event.status === 429) {
        const cooldownMs =
          typeof event.retryWaitMs === 'number'
            ? event.retryWaitMs
            : event.retryAfterSec === 0
              ? 0
              : event.retryAfterSec !== null && event.retryAfterSec !== undefined
                ? Math.min(60_000, event.retryAfterSec * 1000)
                : 1_000;
        if (cooldownMs > 0) {
          quota.recordRateLimitCooldown(
            accountScope,
            event.kind,
            cooldownMs,
            `Google Sheets ${event.kind === 'read' ? '读' : '写'}通道收到 HTTP 429，同账号队列协同退避`,
          );
        }
      }
      if (parentCtx) {
        parentCtx.onAttempt(event);
      } else {
        collector?.recordHttpAttempt(event);
      }
    },
  };

  try {
    return await runWithSheetsTraceContext(childCtx, () => fn());
  } finally {
    initialPermit.consumed = true;
  }
}

export type WriteQuotaPrepareResult<T> =
  | { readonly aborted: true; readonly writePermit: null }
  | { readonly aborted: false; readonly writePermit: SheetsQuotaPermit | null; readonly result: T };

/**
 * Acquires the write-lane quota permit BEFORE running final pre-write target verification so that
 * any write-lane cooldown/window wait completes BEFORE inspecting live remote evidence.
 * If the final verification itself crosses a read-lane quota wait (or a new write cooldown arrives),
 * re-verifies affected evidence and ensures the carried write permit is still fresh before sending.
 */
export async function prepareWriteWithQuotaRevalidation<T>(params: {
  readonly accountScope: string;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly signal?: AbortSignal | null;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
  readonly isControlAborted?: () => boolean;
  readonly beforeEachVerify?: () => Promise<void> | void;
  readonly runVerify: (ctx: {
    readonly waitedForWritePermit: boolean;
    readonly attempt: number;
  }) => Promise<T>;
  readonly shouldStopVerify?: (result: T) => boolean;
  readonly maxRounds?: number;
}): Promise<WriteQuotaPrepareResult<T>> {
  const {
    accountScope,
    quota,
    collector,
    signal,
    onQuotaWait,
    isControlAborted,
    beforeEachVerify,
    runVerify,
    shouldStopVerify,
    maxRounds = 3,
  } = params;

  const acquireWritePermit = async (): Promise<SheetsQuotaPermit | null> => {
    if (!quota) return null;
    return quota.acquire({
      accountScope,
      kind: 'write',
      priority: 'high',
      signal: signal ?? null,
      onWait: (notice) => {
        collector?.recordQuotaWait(notice.waitMs);
        onQuotaWait?.(notice);
      },
    });
  };

  if (isControlAborted?.()) {
    return { aborted: true, writePermit: null };
  }

  let writePermit = await acquireWritePermit();
  let waitedForWritePermit = writePermit?.waited ?? false;

  for (let attempt = 0; attempt < maxRounds; attempt += 1) {
    if (isControlAborted?.()) {
      return { aborted: true, writePermit: null };
    }
    if (writePermit && quota && !quota.isPermitFresh(writePermit)) {
      writePermit = await acquireWritePermit();
      if (writePermit?.waited) waitedForWritePermit = true;
      if (isControlAborted?.()) {
        return { aborted: true, writePermit: null };
      }
    }

    await beforeEachVerify?.();
    if (isControlAborted?.()) {
      return { aborted: true, writePermit: null };
    }

    const waitSeqBefore = quota?.getAccountWaitSeq(accountScope) ?? 0;
    const result = await runVerify({ waitedForWritePermit, attempt });
    if (isControlAborted?.()) {
      return { aborted: true, writePermit: null };
    }
    if (shouldStopVerify?.(result)) {
      return { aborted: false, writePermit, result };
    }

    const waitSeqAfter = quota?.getAccountWaitSeq(accountScope) ?? 0;
    const crossedWaitDuringVerify = waitSeqAfter > waitSeqBefore;
    const permitStillFresh = !writePermit || !quota || quota.isPermitFresh(writePermit);

    if (!crossedWaitDuringVerify && permitStillFresh) {
      await beforeEachVerify?.();
      if (isControlAborted?.()) {
        return { aborted: true, writePermit: null };
      }
      return { aborted: false, writePermit, result };
    }

    // Final verification itself crossed a quota wait or write cooldown changed -> re-verify!
    waitedForWritePermit = true;
  }

  throw Error(
    'WRITE_PRECHECK_QUOTA_CHURN: 写入前核验连续跨过配额等待，已停止本次发送以避免使用过期基线',
  );
}
