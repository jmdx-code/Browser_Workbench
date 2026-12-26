export type SheetsHttpAttemptKind = 'read' | 'write';

export type SheetsHttpOperationKind =
  'meta' | 'batchGet' | 'values' | 'batchUpdate' | 'append' | 'other';

export interface SheetsHttpBeforeAttemptContext {
  readonly kind: SheetsHttpAttemptKind;
  readonly operation: SheetsHttpOperationKind;
  readonly isRetry: boolean;
  readonly signal?: AbortSignal | null;
}

export interface SheetsHttpAttemptEvent {
  readonly kind: SheetsHttpAttemptKind;
  readonly operation: SheetsHttpOperationKind;
  readonly status: number | null;
  readonly ok: boolean;
  readonly isRetry: boolean;
  readonly retryAfterSec?: number | null;
  readonly retryWaitMs?: number;
  readonly durationMs: number;
  readonly source: 'http_actual';
}

export interface SheetsHttpTraceContext {
  readonly accountScope: string;
  readonly batchId: string;
  readonly phase:
    'preview' | 'execution' | 'resume' | 'reconcile' | 'retry_master' | 'quarantine' | 'sync';
  readonly getStage: () => string;
  readonly signal?: AbortSignal | null;
  readonly assertBeforeFetch?: (ctx: SheetsHttpBeforeAttemptContext) => void;
  readonly beforeAttempt?: (ctx: SheetsHttpBeforeAttemptContext) => Promise<void> | void;
  readonly onAttempt: (event: SheetsHttpAttemptEvent) => void;
}

export class SheetsWriteAbortedBeforeSendError extends Error {
  readonly code = 'SHEETS_ABORTED_BEFORE_SEND';
  readonly abortedBeforeSend = true;
  constructor(message = 'SHEETS_ABORTED_BEFORE_SEND: 收到停止指令，已在实际发送前拦截写请求') {
    super(message);
    this.name = 'SheetsWriteAbortedBeforeSendError';
  }
}

export function isAbortedBeforeSendError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (
    'abortedBeforeSend' in err &&
    (err as { readonly abortedBeforeSend?: unknown }).abortedBeforeSend === true
  ) {
    return true;
  }
  return (
    'code' in err && (err as { readonly code?: unknown }).code === 'SHEETS_ABORTED_BEFORE_SEND'
  );
}

/**
 * Synchronous final guard immediately before invoking `fetch` (after quota & token awaits).
 * Returns the active abort signal (if any) so `fetch` also receives it alongside timeout.
 */
export function assertSheetsHttpCanSendNow(
  ctx: SheetsHttpBeforeAttemptContext,
): AbortSignal | null {
  const trace = getActiveSheetsTraceContext();
  const effectiveSignal = ctx.signal ?? trace?.signal ?? null;
  if (effectiveSignal?.aborted) {
    throw new SheetsWriteAbortedBeforeSendError();
  }
  trace?.assertBeforeFetch?.(ctx);
  return effectiveSignal;
}

export interface SheetsTraceAlsLike {
  getStore(): SheetsHttpTraceContext | undefined;
  run<T>(store: SheetsHttpTraceContext, callback: () => T): T;
}

/**
 * Process-wide singleton symbol so compiled `dist/src/...` and bundled `server.mjs`
 * share the exact same AsyncLocalStorage instance without leaking Node imports into `src/shared/`.
 */
export const SHEETS_TRACE_ALS_SYMBOL: unique symbol = Symbol.for(
  'browser_workbench.google_sheets_trace_als.v1',
) as never;

interface GlobalWithSheetsTrace {
  [SHEETS_TRACE_ALS_SYMBOL]?: SheetsTraceAlsLike;
}

export function getGlobalSheetsTraceAls(): SheetsTraceAlsLike | undefined {
  return (globalThis as GlobalWithSheetsTrace)[SHEETS_TRACE_ALS_SYMBOL];
}

export function setGlobalSheetsTraceAls(als: SheetsTraceAlsLike): void {
  (globalThis as GlobalWithSheetsTrace)[SHEETS_TRACE_ALS_SYMBOL] = als;
}

export function getActiveSheetsTraceContext(): SheetsHttpTraceContext | undefined {
  return getGlobalSheetsTraceAls()?.getStore();
}

export function classifySheetsUrlOperation(url: string, method: string): SheetsHttpOperationKind {
  if (url.includes('/values:batchGet')) return 'batchGet';
  if (url.includes('/values:batchUpdate')) return 'batchUpdate';
  if (url.includes(':append')) return 'append';
  if (url.includes('/values/')) return 'values';
  if (url.includes('/v4/spreadsheets') && method.toUpperCase() === 'GET') return 'meta';
  return 'other';
}

export function hasActiveSheetsBeforeAttempt(): boolean {
  return typeof getActiveSheetsTraceContext()?.beforeAttempt === 'function';
}

export async function awaitSheetsHttpBeforeAttempt(
  ctx: SheetsHttpBeforeAttemptContext,
): Promise<void> {
  const trace = getActiveSheetsTraceContext();
  if (!trace?.beforeAttempt) return;
  await trace.beforeAttempt(ctx);
}

export function emitSheetsHttpAttempt(event: Omit<SheetsHttpAttemptEvent, 'source'>): void {
  const ctx = getActiveSheetsTraceContext();
  if (!ctx) return;
  try {
    ctx.onAttempt({
      ...event,
      source: 'http_actual',
    });
  } catch {
    // Telemetry listeners must never break live Google Sheets transport calls.
  }
}
