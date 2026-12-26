import { sleepAbortable, type Workboard } from '../application/workboard.js';
import type {
  BrowserTabInfo,
  Peer,
  TabWorkerCallReq,
  TabWorkerCallRes,
  TabWorkerEnsureReq,
  TabWorkerEnsureRes,
} from '../bridge/core.js';
import {
  PluginTaskError,
  type PluginBrowserTabInfo,
  type PluginErrorCode,
  type PluginTabWorkerActiveInfo,
  type PluginTabWorkerCallOptions,
  type PluginTabWorkerEnsureOptions,
  type PluginTabWorkerFacade,
  type PluginTabWorkerHandle,
} from '../shared/plugin-sdk.js';
import type { ProfileLifecyclePort } from '../shared/profile-lifecycle.js';

const TAB_WORKER_CAP = 'plugin-tab-workers-v1';

const ERROR_PATTERNS: ReadonlyArray<readonly [PluginErrorCode, RegExp]> = [
  ['BROWSER_OFFLINE', /BROWSER_OFFLINE|PEER_OFFLINE|BROWSER_CONNECTION_LOST|BROWSER_LAUNCH_FAILED/],
  ['CAPABILITY_MISSING', /CAPABILITY_MISSING|CAPABILITY_REQUIRED|EXTENSION_RELOAD_REQUIRED/],
  ['LOGIN_REQUIRED', /LOGIN_REQUIRED|TAB_REDIRECTED_NO_HOST_PERMISSION:.*ACCOUNTS\.GOOGLE\.COM/],
  ['VERIFICATION_REQUIRED', /VERIFICATION_REQUIRED|CAPTCHA|CHECKPOINT/],
  ['QUOTA_FULL', /QUOTA_FULL/],
  ['TAB_CLOSED', /TAB_CLOSED|NO TAB WITH ID|TAB_NOT_FOUND|NO_TAB/],
  ['WORKER_TIMEOUT', /TIMEOUT|TIMED OUT/],
  [
    'TRANSPORT_ERROR',
    /PLUGIN_DEACTIVATED|ABORT|TRANSPORT|WEBSOCKET|CONNECTION_CLOSED|DISCONNECTED/,
  ],
];

const KNOWN_CODES = new Set<string>([...ERROR_PATTERNS.map(([c]) => c), 'BUSINESS_ERROR']);

export type TabWorkerCorePeer = Pick<
  Peer,
  'online' | 'capabilities' | 'browserWindowCount' | 'synced' | 'phase'
>;

export interface TabWorkerCorePort {
  readonly peers: ReadonlyMap<string, TabWorkerCorePeer>;
  listBrowserTabs(profileId: string): Promise<BrowserTabInfo[]>;
  closeBrowserTab(profileId: string, tabId: number): Promise<boolean>;
  ensureTabWorker(profileId: string, req: TabWorkerEnsureReq): Promise<TabWorkerEnsureRes>;
  callTabWorker<T = unknown>(
    profileId: string,
    req: TabWorkerCallReq,
  ): Promise<TabWorkerCallRes<T>>;
}

export interface TabWorkerClusterDeps {
  readonly core: TabWorkerCorePort;
  readonly workboard?: Workboard | undefined;
  readonly profileLifecycle?: ProfileLifecyclePort | undefined;
  readonly tabsCacheTtlMs?: number | undefined;
}

type ErrCtx = { profileId: string; tabId?: number | undefined };

const isPeerOnline = (peer: TabWorkerCorePeer | undefined): peer is TabWorkerCorePeer =>
  Boolean(peer && peer.online && peer.browserWindowCount !== 0);

function abortError(signal: AbortSignal, ctx: ErrCtx): PluginTaskError {
  const r: unknown = signal.reason;
  const msg =
    typeof r === 'string' && r.trim()
      ? r.trim()
      : r instanceof Error && r.message.trim()
        ? r.message.trim()
        : 'PLUGIN_OPERATION_ABORTED';
  return new PluginTaskError('TRANSPORT_ERROR', msg, { retryable: false, ...ctx });
}

function mapCode(
  rawCode: string | undefined,
  message: string,
  fallback: PluginErrorCode,
): PluginErrorCode {
  const upper = (rawCode ?? '').trim().toUpperCase();
  if (KNOWN_CODES.has(upper)) return upper as PluginErrorCode;
  if (upper === 'OFFLINE') return 'BROWSER_OFFLINE';
  const combined = `${upper} ${message.toUpperCase()}`;
  for (const [code, pattern] of ERROR_PATTERNS) {
    if (pattern.test(combined)) return code;
  }
  return fallback;
}

function toTaskError(err: unknown, fallback: PluginErrorCode, ctx: ErrCtx): PluginTaskError {
  if (err instanceof PluginTaskError) {
    if (err.profileId !== undefined && (ctx.tabId === undefined || err.tabId !== undefined))
      return err;
    return new PluginTaskError(err.code, err.message, {
      retryable: err.retryable,
      profileId: err.profileId ?? ctx.profileId,
      tabId: err.tabId ?? ctx.tabId,
      cause: err,
    });
  }
  const message = err instanceof Error ? err.message : String(err ?? fallback);
  const rawCode =
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return new PluginTaskError(mapCode(rawCode, message, fallback), message, { ...ctx, cause: err });
}

const combineSignals = (a?: AbortSignal, b?: AbortSignal): AbortSignal =>
  a && b ? AbortSignal.any([a, b]) : (b ?? a ?? new AbortController().signal);

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  ctx: ErrCtx,
): Promise<T> {
  if (signal.aborted) throw abortError(signal, ctx);
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal, ctx));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  void promise.catch(() => {});
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function assertPeerHasCap(peer: TabWorkerCorePeer | undefined, ctx: ErrCtx): TabWorkerCorePeer {
  if (!isPeerOnline(peer))
    throw new PluginTaskError('BROWSER_OFFLINE', `浏览器 ${ctx.profileId} 未在线`, ctx);
  if (!peer.capabilities?.includes(TAB_WORKER_CAP)) {
    throw new PluginTaskError(
      'CAPABILITY_MISSING',
      `浏览器 ${ctx.profileId} 扩展缺少 ${TAB_WORKER_CAP} 能力，请重载扩展`,
      {
        retryable: false,
        ...ctx,
      },
    );
  }
  return peer;
}

export class TabWorkerCluster {
  private readonly tabsCacheTtlMs: number;
  private readonly tabCache = new Map<
    string,
    { tabs: PluginBrowserTabInfo[]; expiresAtMs: number }
  >();
  private readonly inFlightTabLists = new Map<string, Promise<PluginBrowserTabInfo[]>>();
  private readonly cacheEpoch = new Map<string, number>();
  private readonly activeCalls = new Map<string, PluginTabWorkerActiveInfo>();
  private callSeq = 0;

  constructor(private readonly deps: TabWorkerClusterDeps) {
    this.tabsCacheTtlMs = Math.max(0, deps.tabsCacheTtlMs ?? 1500);
  }

  isSupported(profileId: string): boolean {
    const peer = this.deps.core.peers.get(profileId);
    return Boolean(isPeerOnline(peer) && peer.capabilities?.includes(TAB_WORKER_CAP));
  }

  getActiveWorkers(profileId?: string): PluginTabWorkerActiveInfo[] {
    return [...this.activeCalls.values()].filter(
      (w) => profileId === undefined || w.profileId === profileId,
    );
  }

  invalidateTabsCache(profileId: string): void {
    this.tabCache.delete(profileId);
    this.inFlightTabLists.delete(profileId);
    this.cacheEpoch.set(profileId, (this.cacheEpoch.get(profileId) ?? 0) + 1);
  }

  async listTabs(profileId: string): Promise<PluginBrowserTabInfo[]> {
    const cached = this.tabCache.get(profileId);
    if (cached && cached.expiresAtMs > Date.now()) return [...cached.tabs];
    const inFlight = this.inFlightTabLists.get(profileId);
    if (inFlight) return [...(await inFlight)];

    const epoch = this.cacheEpoch.get(profileId) ?? 0;
    const req = this.deps.core
      .listBrowserTabs(profileId)
      .then((tabs) => {
        const snapshot = [...tabs];
        if (this.tabsCacheTtlMs > 0 && (this.cacheEpoch.get(profileId) ?? 0) === epoch) {
          this.tabCache.set(profileId, {
            tabs: snapshot,
            expiresAtMs: Date.now() + this.tabsCacheTtlMs,
          });
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inFlightTabLists.get(profileId) === req) this.inFlightTabLists.delete(profileId);
      });
    this.inFlightTabLists.set(profileId, req);
    return [...(await req)];
  }

  async closeTab(profileId: string, tabId: number): Promise<boolean> {
    try {
      return await this.deps.core.closeBrowserTab(profileId, tabId);
    } finally {
      this.invalidateTabsCache(profileId);
    }
  }

  forPlugin(pluginSignal: AbortSignal): PluginTabWorkerFacade {
    return {
      isSupported: (profileId) => this.isSupported(profileId),
      ensure: (options) => this.ensure(options, pluginSignal),
      call: <T = unknown>(options: PluginTabWorkerCallOptions) =>
        this.call<T>(options, pluginSignal),
      getActiveWorkers: (profileId) => this.getActiveWorkers(profileId),
    };
  }

  private async ensurePeerReady(
    profileId: string,
    signal: AbortSignal,
    allowAutoLaunch?: boolean,
    launchTimeoutMs?: number,
  ): Promise<TabWorkerCorePeer> {
    if (signal.aborted) throw abortError(signal, { profileId });
    let peer = this.deps.core.peers.get(profileId);
    if (!isPeerOnline(peer)) {
      const lifecycle = this.deps.profileLifecycle;
      if (allowAutoLaunch === false || !lifecycle) {
        throw new PluginTaskError('BROWSER_OFFLINE', `浏览器 ${profileId} 未在线`, { profileId });
      }
      const timeoutMs = launchTimeoutMs ?? 25_000;
      const launchWork = async () => {
        if (signal.aborted) throw abortError(signal, { profileId });
        const cur = this.deps.core.peers.get(profileId);
        return isPeerOnline(cur)
          ? { ok: true as const }
          : lifecycle.launchProfile(profileId, { timeoutMs });
      };
      const launched = this.deps.workboard
        ? await this.deps.workboard.runStaggeredLaunch(signal, launchWork)
        : await launchWork();
      if (signal.aborted) throw abortError(signal, { profileId });
      if (!launched.ok) {
        throw new PluginTaskError(
          'BROWSER_OFFLINE',
          launched.reason || launched.errorCode || `浏览器 ${profileId} 启动失败`,
          { profileId },
        );
      }
      peer = this.deps.core.peers.get(profileId);
    }
    if (!isPeerOnline(peer))
      throw new PluginTaskError('BROWSER_OFFLINE', `浏览器 ${profileId} 未在线`, { profileId });
    const deadline = Date.now() + 3000;
    while (peer.capabilities === undefined && Date.now() < deadline) {
      await sleepAbortable(100, signal).catch((err) => {
        throw toTaskError(err, 'TRANSPORT_ERROR', { profileId });
      });
      peer = this.deps.core.peers.get(profileId);
      if (!isPeerOnline(peer))
        throw new PluginTaskError('BROWSER_OFFLINE', `浏览器 ${profileId} 已离线`, { profileId });
    }
    return assertPeerHasCap(peer, { profileId });
  }

  async ensure(
    options: PluginTabWorkerEnsureOptions,
    pluginSignal?: AbortSignal,
  ): Promise<PluginTabWorkerHandle> {
    const { profileId, allowAutoLaunch, launchTimeoutMs, signal: callerSignal, ...req } = options;
    const signal = combineSignals(pluginSignal, callerSignal);
    const ctx: ErrCtx = { profileId, tabId: req.tabId };
    await this.ensurePeerReady(profileId, signal, allowAutoLaunch, launchTimeoutMs);
    const ensureReq: TabWorkerEnsureReq = { ...req, preventDiscard: req.preventDiscard ?? true };
    const res = await raceWithSignal(
      this.deps.core.ensureTabWorker(profileId, ensureReq),
      signal,
      ctx,
    ).catch((err) => {
      throw toTaskError(err, 'TRANSPORT_ERROR', ctx);
    });
    this.invalidateTabsCache(profileId);
    return {
      profileId,
      ...res,
      call: <T = unknown>(
        method: string,
        params?: unknown,
        callOpts?: { timeoutMs?: number; signal?: AbortSignal },
      ) =>
        this.call<T>(
          { profileId, tabId: res.tabId, workerKey: res.workerKey, method, params, ...callOpts },
          pluginSignal,
        ),
      close: () => this.closeTab(profileId, res.tabId),
    };
  }

  async call<T = unknown>(
    options: PluginTabWorkerCallOptions,
    pluginSignal?: AbortSignal,
  ): Promise<T> {
    const { profileId, signal: callerSignal, ...req } = options;
    const signal = combineSignals(pluginSignal, callerSignal);
    const ctx: ErrCtx = { profileId, tabId: req.tabId };
    const callId = `twc_${++this.callSeq}`;
    try {
      if (signal.aborted) throw abortError(signal, ctx);
      assertPeerHasCap(this.deps.core.peers.get(profileId), ctx);
      this.activeCalls.set(callId, {
        profileId,
        tabId: req.tabId,
        workerKey: req.workerKey,
        method: req.method,
        startedAtMs: Date.now(),
      });
      const res = await raceWithSignal(
        this.deps.core.callTabWorker<T>(profileId, req),
        signal,
        ctx,
      ).catch((err) => {
        const mapped = toTaskError(err, 'TRANSPORT_ERROR', ctx);
        if (mapped.code === 'TAB_CLOSED') this.invalidateTabsCache(profileId);
        throw mapped;
      });
      if (!res.ok) {
        const msg = res.error?.trim() || `TAB_WORKER_CALL_FAILED:${req.method}`;
        const code = mapCode(res.code, msg, 'BUSINESS_ERROR');
        if (code === 'TAB_CLOSED') this.invalidateTabsCache(profileId);
        throw new PluginTaskError(code, msg, ctx);
      }
      return res.result as T;
    } finally {
      this.activeCalls.delete(callId);
    }
  }
}
