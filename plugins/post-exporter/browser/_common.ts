export type PostPlatform = 'facebook' | 'instagram' | 'tiktok' | 'youtube';
export type GateStatus = 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';

export type JsonRecord = Record<string, unknown>;
export type WorkerCallFn = (method: string, params?: unknown) => Promise<unknown>;

export interface WindowWithWorkers extends Window {
  __WB_WORKERS__?: Record<string, { version: string; call: WorkerCallFn } | undefined>;
}

export class WorkerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkerError';
    this.code = code;
  }
}

export const asRecord = (value: unknown): JsonRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const strVal = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

export const numVal = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let fetchInterceptSuppressed = false;

export function isFetchInterceptSuppressed(): boolean {
  return fetchInterceptSuppressed;
}

export function fetchWithoutIntercept(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  fetchInterceptSuppressed = true;
  try {
    const fetchFn = typeof window.fetch === 'function' ? window.fetch.bind(window) : fetch;
    return fetchFn(input, init);
  } finally {
    fetchInterceptSuppressed = false;
  }
}

export function parsePlatform(value: unknown): PostPlatform {
  if (value === 'facebook' || value === 'instagram' || value === 'tiktok' || value === 'youtube') {
    return value;
  }
  throw new WorkerError(
    'INVALID_PLATFORM',
    `Unsupported platform: ${typeof value === 'string' ? value : String(value)}`,
  );
}

export function pingResult() {
  return {
    ok: true as const,
    url: window.location.href,
    title: document.title,
    readyState: document.readyState,
  };
}

export function registerPageWorker(workerKey: string, version: string, call: WorkerCallFn): void {
  const win = window as WindowWithWorkers;
  win.__WB_WORKERS__ = win.__WB_WORKERS__ || {};
  win.__WB_WORKERS__[workerKey] = { version, call };
}
