import { AsyncLocalStorage } from 'node:async_hooks';
import {
  SheetsWriteAbortedBeforeSendError,
  getActiveSheetsTraceContext,
  getGlobalSheetsTraceAls,
  isAbortedBeforeSendError,
  setGlobalSheetsTraceAls,
  type PluginHostSdk,
  type SheetsHttpAttemptEvent,
  type SheetsHttpAttemptKind,
  type SheetsHttpBeforeAttemptContext,
  type SheetsHttpTraceContext,
} from '../../src/shared/plugin-sdk.js';
import { isFormulaProtectedCell, preserveExactPostId } from './sheet-batch-filter.js';
import { readSparseColumns, resolveSheetTabMeta } from './sheets-kit.js';

export type ProtectedQuotaPriority = 'normal' | 'high';

interface QuotaWaiter {
  readonly priority: ProtectedQuotaPriority;
  readonly signal: AbortSignal | null | undefined;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
  aborted: boolean;
}

interface QuotaLane {
  readonly timestamps: number[];
  readonly queue: QuotaWaiter[];
  cooldownUntilMs: number;
  cooldownGeneration: number;
  pumping: boolean;
  wakeCtrl: AbortController | null;
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? Error('ABORTED'));
    return Promise.resolve();
  }
  if (!signal) return new Promise((r) => setTimeout(r, ms));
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

function ensureTraceAls(): AsyncLocalStorage<SheetsHttpTraceContext> {
  const existing = getGlobalSheetsTraceAls();
  if (existing) return existing as AsyncLocalStorage<SheetsHttpTraceContext>;
  const created = new AsyncLocalStorage<SheetsHttpTraceContext>();
  setGlobalSheetsTraceAls(created);
  return created;
}

/**
 * Lightweight per-account sliding-window Sheets quota scheduler shared within a plugin instance.
 * Enforces 50/min normal cap and 56/min high-priority verification cap + 429 cooldown sharing.
 */
export class PluginSheetsQuotaGate {
  private readonly lanes = new Map<string, QuotaLane>();
  private readonly windowMs: number;
  private readonly normalLimit: number;
  private readonly highLimit: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal | null) => Promise<void>;

  constructor(opts?: {
    readonly windowMs?: number;
    readonly normalLimit?: number;
    readonly highLimit?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  }) {
    this.windowMs = opts?.windowMs ?? 60_000;
    this.normalLimit = opts?.normalLimit ?? 50;
    this.highLimit = opts?.highLimit ?? 56;
    this.nowFn = opts?.now ?? (() => Date.now());
    this.sleepFn = opts?.sleep ?? defaultSleepAbortable;
  }

  private laneOf(accountScope: string, kind: SheetsHttpAttemptKind): QuotaLane {
    const key = `${accountScope}:${kind}`;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = {
        timestamps: [],
        queue: [],
        cooldownUntilMs: 0,
        cooldownGeneration: 0,
        pumping: false,
        wakeCtrl: null,
      };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  private prune(lane: QuotaLane, now: number): void {
    const cutoff = now - this.windowMs;
    while (lane.timestamps.length > 0 && (lane.timestamps[0] ?? 0) <= cutoff) {
      lane.timestamps.shift();
    }
    if (lane.cooldownUntilMs > 0 && lane.cooldownUntilMs <= now) {
      lane.cooldownUntilMs = 0;
    }
  }

  private waitMsFor(lane: QuotaLane, priority: ProtectedQuotaPriority, now: number): number {
    this.prune(lane, now);
    let wait = lane.cooldownUntilMs > now ? lane.cooldownUntilMs - now : 0;
    const cap = priority === 'high' ? this.highLimit : this.normalLimit;
    if (lane.timestamps.length >= cap) {
      const oldest = lane.timestamps[0] ?? now;
      wait = Math.max(wait, Math.max(1, oldest + this.windowMs - now));
    }
    return wait;
  }

  cooldownGeneration(accountScope: string, kind: SheetsHttpAttemptKind): number {
    return this.laneOf(accountScope, kind).cooldownGeneration;
  }

  record429(accountScope: string, kind: SheetsHttpAttemptKind, waitMs: number): void {
    if (waitMs <= 0) return;
    const lane = this.laneOf(accountScope, kind);
    const until = this.nowFn() + waitMs;
    if (until > lane.cooldownUntilMs) {
      lane.cooldownUntilMs = until;
      lane.cooldownGeneration += 1;
    }
  }

  async acquire(
    accountScope: string,
    kind: SheetsHttpAttemptKind,
    priority: ProtectedQuotaPriority,
    signal?: AbortSignal | null,
    onWait?: (waitMs: number, reason: string) => void,
  ): Promise<{ readonly waited: boolean }> {
    if (signal?.aborted) throw new SheetsWriteAbortedBeforeSendError();
    const lane = this.laneOf(accountScope, kind);
    if (!lane.pumping && lane.queue.length === 0) {
      const now = this.nowFn();
      if (this.waitMsFor(lane, priority, now) === 0) {
        lane.timestamps.push(now);
        return { waited: false };
      }
    }
    let waited = false;
    await new Promise<void>((resolve, reject) => {
      const waiter: QuotaWaiter = { priority, signal, resolve, reject, aborted: false };
      if (signal) {
        const onAbort = () => {
          waiter.aborted = true;
          const idx = lane.queue.indexOf(waiter);
          if (idx >= 0) lane.queue.splice(idx, 1);
          reject(new SheetsWriteAbortedBeforeSendError());
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (priority === 'high') {
        const firstNormal = lane.queue.findIndex((w) => w.priority === 'normal');
        if (firstNormal >= 0) lane.queue.splice(firstNormal, 0, waiter);
        else lane.queue.push(waiter);
        if (firstNormal === 0 || lane.queue.length === 1) {
          lane.wakeCtrl?.abort('PRIORITY_PREEMPT');
        }
      } else {
        lane.queue.push(waiter);
      }
      waited = true;
      void this.pump(lane, kind, onWait);
    });
    return { waited };
  }

  private async pump(
    lane: QuotaLane,
    kind: SheetsHttpAttemptKind,
    onWait?: (waitMs: number, reason: string) => void,
  ): Promise<void> {
    if (lane.pumping) return;
    lane.pumping = true;
    try {
      while (lane.queue.length > 0) {
        while (lane.queue.length > 0 && lane.queue[0]?.aborted) lane.queue.shift();
        const next = lane.queue[0];
        if (!next) break;
        const now = this.nowFn();
        const waitMs = this.waitMsFor(lane, next.priority, now);
        if (waitMs === 0) {
          lane.queue.shift();
          if (!next.aborted) {
            lane.timestamps.push(now);
            next.resolve();
          }
          continue;
        }
        onWait?.(waitMs, `等待 Google Sheets ${kind === 'read' ? '读' : '写'}配额/限流冷却`);
        const wakeCtrl = new AbortController();
        lane.wakeCtrl = wakeCtrl;
        const onWaiterAbort = () => {
          if (!wakeCtrl.signal.aborted) wakeCtrl.abort('WAITER_ABORTED');
        };
        next.signal?.addEventListener('abort', onWaiterAbort, { once: true });
        try {
          await this.sleepFn(waitMs, wakeCtrl.signal);
        } catch {
          if (next.signal?.aborted && !next.aborted) {
            next.aborted = true;
            const idx = lane.queue.indexOf(next);
            if (idx >= 0) lane.queue.splice(idx, 1);
            next.reject(new SheetsWriteAbortedBeforeSendError());
          }
        } finally {
          next.signal?.removeEventListener('abort', onWaiterAbort);
          if (lane.wakeCtrl === wakeCtrl) lane.wakeCtrl = null;
        }
      }
    } finally {
      lane.pumping = false;
    }
  }

  async runManaged<T>(params: {
    readonly accountScope: string;
    readonly batchId: string;
    readonly phase: SheetsHttpTraceContext['phase'];
    readonly kind: SheetsHttpAttemptKind;
    readonly priority: ProtectedQuotaPriority;
    readonly signal?: AbortSignal | null;
    readonly onWait?: (waitMs: number, reason: string) => void;
    readonly skipInitialAcquire?: boolean;
    readonly fn: () => Promise<T>;
  }): Promise<T> {
    let initialConsumed = Boolean(params.skipInitialAcquire);
    if (!params.skipInitialAcquire) {
      await this.acquire(
        params.accountScope,
        params.kind,
        params.priority,
        params.signal,
        params.onWait,
      );
    }
    const parent = getActiveSheetsTraceContext();
    const ctx: SheetsHttpTraceContext = {
      accountScope: params.accountScope,
      batchId: params.batchId,
      phase: params.phase,
      getStage: () => params.phase,
      ...(params.signal ? { signal: params.signal } : {}),
      beforeAttempt: async (httpCtx: SheetsHttpBeforeAttemptContext) => {
        if ((httpCtx.signal ?? params.signal)?.aborted) {
          throw new SheetsWriteAbortedBeforeSendError();
        }
        if (!initialConsumed && httpCtx.kind === params.kind) {
          initialConsumed = true;
          return;
        }
        await this.acquire(
          params.accountScope,
          httpCtx.kind,
          params.priority,
          httpCtx.signal ?? params.signal,
          params.onWait,
        );
      },
      onAttempt: (event: SheetsHttpAttemptEvent) => {
        if (event.status === 429) {
          const waitMs =
            typeof event.retryWaitMs === 'number'
              ? event.retryWaitMs
              : event.retryAfterSec !== null && event.retryAfterSec !== undefined
                ? Math.min(60_000, event.retryAfterSec * 1000)
                : 1_500;
          if (waitMs > 0) this.record429(params.accountScope, event.kind, waitMs);
        }
        parent?.onAttempt(event);
      },
    };
    return ensureTraceAls().run(ctx, () => params.fn());
  }
}

export interface ProtectedWriteSourceBaseline {
  readonly colIndex: number;
  readonly formatted: string;
  readonly formula?: string;
}

export interface ProtectedWriteIntentItem {
  readonly rowNumber: number;
  readonly postId: string;
  readonly targetColIndex: number;
  readonly value: string;
  readonly baselineTargetFormatted: string;
  readonly baselineTargetFormula: string;
  readonly sourceBaselines: readonly ProtectedWriteSourceBaseline[];
  readonly allowOverwriteExisting: boolean;
  readonly allowedMachineValues?: readonly string[];
}

export interface ProtectedWriteSkipItem {
  readonly rowNumber: number;
  readonly postId: string;
  readonly code:
    | 'ACCOUNT_CHANGED'
    | 'ROW_IDENTITY_CHANGED'
    | 'DUPLICATE_POST_ID'
    | 'SOURCE_CHANGED'
    | 'FORMULA_PROTECTED'
    | 'TARGET_CHANGED'
    | 'EXISTING_VALUE_PROTECTED'
    | 'WRITE_UNVERIFIED'
    | 'ABORTED_BEFORE_SEND';
  readonly reason: string;
}

export interface ProtectedWriteBatchResult {
  readonly confirmed: ProtectedWriteIntentItem[];
  readonly blocked: ProtectedWriteSkipItem[];
  readonly readbackCount: number;
  readonly writeCount: number;
  readonly lostAckReconciled: boolean;
}

function isConfirmedPreExecRejection(err: unknown): boolean {
  const status =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 429) {
    return true;
  }
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  return (
    code === 'GOOGLE_SHEETS_UNAUTHORIZED' ||
    code === 'GOOGLE_SHEETS_RATE_LIMITED' ||
    code === 'GOOGLE_SHEETS_FORBIDDEN' ||
    code === 'GOOGLE_SHEETS_NOT_FOUND'
  );
}

/**
 * Executes a quota-coordinated, pre-write-verified, RAW, single-attempt batch update
 * followed by high-priority readback verification (including lost-ACK reconciliation).
 */
export async function executeProtectedCellWriteBatch(params: {
  readonly host: PluginHostSdk;
  readonly quota: PluginSheetsQuotaGate;
  readonly expectedAccountEmail: string | null;
  readonly spreadsheetId: string;
  readonly expectedSheetId: number;
  readonly expectedSheetTitle: string;
  readonly postIdColIndex: number;
  readonly dataStartRow: number;
  readonly items: readonly ProtectedWriteIntentItem[];
  readonly signal?: AbortSignal;
  readonly onQuotaWait?: (waitMs: number, reason: string) => void;
}): Promise<ProtectedWriteBatchResult> {
  if (params.items.length === 0) {
    return {
      confirmed: [],
      blocked: [],
      readbackCount: 0,
      writeCount: 0,
      lostAckReconciled: false,
    };
  }
  const accountScope = (params.expectedAccountEmail ?? 'default').trim().toLowerCase() || 'default';
  const targetCols = [...new Set(params.items.map((it) => it.targetColIndex))];
  const sourceCols = [
    ...new Set(params.items.flatMap((it) => it.sourceBaselines.map((s) => s.colIndex))),
  ];
  const verifyCols = [...new Set([params.postIdColIndex, ...targetCols, ...sourceCols])];
  const verifyFormulaCols = [
    ...new Set([
      ...targetCols,
      ...params.items.flatMap((it) =>
        it.sourceBaselines.filter((s) => s.formula !== undefined).map((s) => s.colIndex),
      ),
    ]),
  ];
  let readbackCount = 0;
  let writeCount = 0;
  let lostAckReconciled = false;

  const verifyPreWrite = async (): Promise<{
    sheetTitle: string;
    sheetRowCount: number;
    sheetColCount: number;
    approved: ProtectedWriteIntentItem[];
    blocked: ProtectedWriteSkipItem[];
  }> => {
    const authStatus = await params.host.googleSheets.status();
    if (!authStatus.authorized) {
      throw Error('GOOGLE_SHEETS_UNAUTHORIZED: Google Sheets 未授权');
    }
    if (
      params.expectedAccountEmail &&
      authStatus.authorizedEmail &&
      authStatus.authorizedEmail.trim().toLowerCase() !==
        params.expectedAccountEmail.trim().toLowerCase()
    ) {
      return {
        sheetTitle: params.expectedSheetTitle,
        sheetRowCount: 0,
        sheetColCount: 0,
        approved: [],
        blocked: params.items.map((it) => ({
          rowNumber: it.rowNumber,
          postId: it.postId,
          code: 'ACCOUNT_CHANGED',
          reason: `授权账号已变更为 ${authStatus.authorizedEmail}，已中止写入`,
        })),
      };
    }

    const meta = await params.quota.runManaged({
      accountScope,
      batchId: 'protected_write_meta',
      phase: 'execution',
      kind: 'read',
      priority: 'high',
      signal: params.signal,
      onWait: params.onQuotaWait,
      fn: () =>
        resolveSheetTabMeta({
          host: params.host,
          spreadsheetUrlOrId: params.spreadsheetId,
          gid: params.expectedSheetId,
          priority: 'gid-first',
          strictGid: true,
        }),
    });
    readbackCount += 1;
    if (meta.sheetId !== params.expectedSheetId) {
      throw Error(
        `SUBSHEET_GID_MISMATCH: 目标工作表 gid=${params.expectedSheetId} 已变化或不存在，已中止写入`,
      );
    }

    // Read full postId column from row 2 to tail for global duplicate detection,
    // and bound verifyCols/verifyFormulaCols strictly to [minRow, maxRow] of this batch.
    const batchMinRow = Math.min(...params.items.map((it) => it.rowNumber));
    const batchMaxRow = Math.max(...params.items.map((it) => it.rowNumber));
    const idScanStartRow = Math.min(2, params.dataStartRow);
    const idSnap = await params.quota.runManaged({
      accountScope,
      batchId: 'protected_write_id_scan',
      phase: 'execution',
      kind: 'read',
      priority: 'high',
      signal: params.signal,
      onWait: params.onQuotaWait,
      fn: () =>
        readSparseColumns({
          host: params.host,
          spreadsheetId: params.spreadsheetId,
          sheetTitle: meta.sheetTitle,
          columns: [params.postIdColIndex],
          startRow: idScanStartRow,
          maxSheetRowCount: meta.rowCount,
          maxSheetColumnCount: meta.columnCount,
        }),
    });
    readbackCount += 1;

    const snap = await params.quota.runManaged({
      accountScope,
      batchId: 'protected_write_precheck',
      phase: 'execution',
      kind: 'read',
      priority: 'high',
      signal: params.signal,
      onWait: params.onQuotaWait,
      fn: () =>
        readSparseColumns({
          host: params.host,
          spreadsheetId: params.spreadsheetId,
          sheetTitle: meta.sheetTitle,
          columns: verifyCols,
          formulaColumns: verifyFormulaCols,
          startRow: batchMinRow,
          endRow: batchMaxRow,
          maxSheetRowCount: meta.rowCount,
          maxSheetColumnCount: meta.columnCount,
        }),
    });
    readbackCount += 1;

    const idCounts = new Map<string, number>();
    for (let r = idScanStartRow; r <= idSnap.lastRow; r += 1) {
      const id = preserveExactPostId(idSnap.getFormatted(r, params.postIdColIndex));
      if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }

    const approved: ProtectedWriteIntentItem[] = [];
    const blocked: ProtectedWriteSkipItem[] = [];
    for (const item of params.items) {
      const liveId = preserveExactPostId(snap.getFormatted(item.rowNumber, params.postIdColIndex));
      if (liveId !== item.postId) {
        blocked.push({
          rowNumber: item.rowNumber,
          postId: item.postId,
          code: 'ROW_IDENTITY_CHANGED',
          reason: `第 ${item.rowNumber} 行 ID 已变更（原「${item.postId}」现「${liveId || '空'}」），可能发生了排序/插行，已跳过写入`,
        });
        continue;
      }
      if ((idCounts.get(liveId) ?? 0) > 1) {
        blocked.push({
          rowNumber: item.rowNumber,
          postId: item.postId,
          code: 'DUPLICATE_POST_ID',
          reason: `贴文 ID「${liveId}」在表中出现重复，拒绝自动回填以防错行`,
        });
        continue;
      }
      let sourceChanged = false;
      for (const src of item.sourceBaselines) {
        const liveFmt = snap.getFormatted(item.rowNumber, src.colIndex);
        if (liveFmt !== src.formatted) {
          sourceChanged = true;
          break;
        }
        if (src.formula !== undefined) {
          const liveFormula = snap.getFormula(item.rowNumber, src.colIndex);
          if (liveFormula !== src.formula) {
            sourceChanged = true;
            break;
          }
        }
      }
      if (sourceChanged) {
        blocked.push({
          rowNumber: item.rowNumber,
          postId: item.postId,
          code: 'SOURCE_CHANGED',
          reason: `第 ${item.rowNumber} 行来源列已被修改，已跳过覆盖`,
        });
        continue;
      }
      const liveTargetFormula = snap.getFormula(item.rowNumber, item.targetColIndex);
      const liveTargetFormatted = snap.getFormatted(item.rowNumber, item.targetColIndex);
      if (isFormulaProtectedCell(liveTargetFormula)) {
        blocked.push({
          rowNumber: item.rowNumber,
          postId: item.postId,
          code: 'FORMULA_PROTECTED',
          reason: `第 ${item.rowNumber} 行目标格包含公式（含返回空字符串的公式），已保护不覆盖`,
        });
        continue;
      }
      if (
        liveTargetFormatted !== item.baselineTargetFormatted ||
        liveTargetFormula !== item.baselineTargetFormula
      ) {
        blocked.push({
          rowNumber: item.rowNumber,
          postId: item.postId,
          code: 'TARGET_CHANGED',
          reason: `第 ${item.rowNumber} 行目标格在执行期间已被修改，已保护不覆盖`,
        });
        continue;
      }
      if (liveTargetFormatted.trim() !== '') {
        if (!item.allowOverwriteExisting) {
          blocked.push({
            rowNumber: item.rowNumber,
            postId: item.postId,
            code: 'EXISTING_VALUE_PROTECTED',
            reason: `第 ${item.rowNumber} 行目标格已有内容，已跳过覆盖`,
          });
          continue;
        }
        if (
          item.allowedMachineValues &&
          !item.allowedMachineValues.includes(liveTargetFormatted.trim())
        ) {
          blocked.push({
            rowNumber: item.rowNumber,
            postId: item.postId,
            code: 'EXISTING_VALUE_PROTECTED',
            reason: `第 ${item.rowNumber} 行目标格为人工填写值（非机器回执），已保护不覆盖`,
          });
          continue;
        }
      }
      approved.push(item);
    }

    return {
      sheetTitle: meta.sheetTitle,
      sheetRowCount: meta.rowCount,
      sheetColCount: meta.columnCount,
      approved,
      blocked,
    };
  };

  // Step 1: Acquire write-lane quota permit BEFORE final pre-write verification!
  try {
    await params.quota.acquire(accountScope, 'write', 'normal', params.signal, params.onQuotaWait);
  } catch (err) {
    if (isAbortedBeforeSendError(err)) {
      return {
        confirmed: [],
        blocked: params.items.map((it) => ({
          rowNumber: it.rowNumber,
          postId: it.postId,
          code: 'ABORTED_BEFORE_SEND',
          reason: '收到停止指令，未发送写入请求',
        })),
        readbackCount,
        writeCount,
        lostAckReconciled,
      };
    }
    throw err;
  }

  // Step 2: Final pre-write verification (re-verify once if wait/cooldown occurred during precheck)
  const genBefore = params.quota.cooldownGeneration(accountScope, 'write');
  let check = await verifyPreWrite();
  if (params.quota.cooldownGeneration(accountScope, 'write') !== genBefore) {
    check = await verifyPreWrite();
  }

  if (params.signal?.aborted) {
    return {
      confirmed: [],
      blocked: [
        ...check.blocked,
        ...check.approved.map((it) => ({
          rowNumber: it.rowNumber,
          postId: it.postId,
          code: 'ABORTED_BEFORE_SEND' as const,
          reason: '收到停止指令，未发送写入请求',
        })),
      ],
      readbackCount,
      writeCount,
      lostAckReconciled,
    };
  }

  if (check.approved.length === 0) {
    return {
      confirmed: [],
      blocked: check.blocked,
      readbackCount,
      writeCount,
      lostAckReconciled,
    };
  }

  // Step 3: Send single-attempt RAW batchUpdateCells (never auto-retries over concurrent edits)
  let sendError: unknown = null;
  try {
    await params.quota.runManaged({
      accountScope,
      batchId: 'protected_write_commit',
      phase: 'execution',
      kind: 'write',
      priority: 'normal',
      signal: params.signal,
      skipInitialAcquire: true,
      onWait: params.onQuotaWait,
      fn: () =>
        params.host.googleSheets.batchUpdateCells(
          params.spreadsheetId,
          check.sheetTitle,
          check.approved.map((it) => ({
            rowNumber: it.rowNumber,
            colIndex: it.targetColIndex,
            value: it.value,
          })),
          { valueInputOption: 'RAW', singleAttempt: true },
        ),
    });
    writeCount += 1;
  } catch (err) {
    if (isAbortedBeforeSendError(err)) {
      return {
        confirmed: [],
        blocked: [
          ...check.blocked,
          ...check.approved.map((it) => ({
            rowNumber: it.rowNumber,
            postId: it.postId,
            code: 'ABORTED_BEFORE_SEND' as const,
            reason: '发送前已停止，未修改表格',
          })),
        ],
        readbackCount,
        writeCount,
        lostAckReconciled,
      };
    }
    if (isConfirmedPreExecRejection(err)) {
      throw err;
    }
    // Unknown / lost-ACK outcome: MUST reconcile read-only before deciding failure!
    sendError = err;
    writeCount += 1;
    lostAckReconciled = true;
  }

  // Step 4: Mandatory high-priority readback verification (never aborted by user Stop!)
  const minRow = Math.min(...check.approved.map((i) => i.rowNumber));
  const maxRow = Math.max(...check.approved.map((i) => i.rowNumber));
  const postSnap = await params.quota.runManaged({
    accountScope,
    batchId: 'protected_write_verify',
    phase: 'reconcile',
    kind: 'read',
    priority: 'high',
    signal: null,
    onWait: params.onQuotaWait,
    fn: () =>
      readSparseColumns({
        host: params.host,
        spreadsheetId: params.spreadsheetId,
        sheetTitle: check.sheetTitle,
        columns: [params.postIdColIndex, ...targetCols],
        formulaColumns: targetCols,
        startRow: minRow,
        endRow: maxRow,
        maxSheetRowCount: check.sheetRowCount,
        maxSheetColumnCount: check.sheetColCount,
      }),
  });
  readbackCount += 1;

  const confirmed: ProtectedWriteIntentItem[] = [];
  const blocked: ProtectedWriteSkipItem[] = [...check.blocked];
  for (const item of check.approved) {
    const liveId = preserveExactPostId(
      postSnap.getFormatted(item.rowNumber, params.postIdColIndex),
    );
    const liveVal = postSnap.getFormatted(item.rowNumber, item.targetColIndex);
    const liveFormula = postSnap.getFormula(item.rowNumber, item.targetColIndex);
    if (liveId === item.postId && liveVal === item.value && !isFormulaProtectedCell(liveFormula)) {
      confirmed.push(item);
    } else {
      blocked.push({
        rowNumber: item.rowNumber,
        postId: item.postId,
        code: 'WRITE_UNVERIFIED',
        reason: sendError
          ? `写入回执丢失且回读未确认（${sendError instanceof Error ? sendError.message : String(sendError)}），请先核查表格`
          : `第 ${item.rowNumber} 行回读校验不一致（预期已写入但表格值不匹配）`,
      });
    }
  }

  return { confirmed, blocked, readbackCount, writeCount, lostAckReconciled };
}
