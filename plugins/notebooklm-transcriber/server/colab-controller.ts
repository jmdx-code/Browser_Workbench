import { randomUUID } from 'node:crypto';
import type { PluginHostSdk, PluginTabWorkerFacade } from '../../../src/shared/plugin-sdk.js';
import {
  buildColabBootstrapBundle,
  parseBridgeControlLine,
  parseBridgeFatalLine,
} from './colab-scripts.js';
import {
  sanitizeDirectMediaHintUrl,
  shouldSkipDirectHintFallback,
} from './direct-stream-helpers.js';
import { delayAbortable } from './session-batch-ops.js';
import { type ColabRuntimeState, type TranscodeMode, normalizeMediaUrl } from './types.js';

export { parseBridgeControlLine, parseBridgeFatalLine };

export const COLAB_DOWNLOAD_CONCURRENCY_PER_NODE = 4;
export const COLAB_NODE_SLOT_CAPACITY = 4;
export const COLAB_RATE_LIMIT_COOLDOWN_MS = 20_000;
const COLAB_FRAME_SLOT_WEIGHT = 2;
const COLAB_RECOVERY_SUCCESS_STREAK = 4;

const COLAB_WORKER_KEY = 'notebooklm-transcriber--colab';
const COLAB_URL_PREFIXES = ['https://colab.research.google.com'] as const;
const TRANSPORT_ERR_RE =
  /fetch failed|econnrefused|econnreset|etimedout|enotfound|gradio endpoint unreachable|sse_http_5|http_5|http_404|colab_not_ready|colab_no_output_frame|colab_rpc_timeout|colab_kernel_error|tab_closed|worker_timeout|transport_error|browser_offline|no complete event/i;
const NON_TRANSPORT_MEDIA_ERR_RE =
  /\bDIRECT_HINT_(?:FAILED|HTTP_\d+|TIMEOUT|EMPTY)\b|\b(?:DEAD_LINK|NO_AUDIO_TRACK):/i;
const FB_RATE_LIMIT_RE =
  /fb_rate_limited|http error 429|429 too many requests|too many requests|rate[- ]limit|temporarily blocked|going too fast|try again later/i;

export const isColabTransportError = (msg: string): boolean =>
  !NON_TRANSPORT_MEDIA_ERR_RE.test(msg) && TRANSPORT_ERR_RE.test(msg);
export const isFbRateLimitError = (msg: string): boolean => FB_RATE_LIMIT_RE.test(msg);

const isAbortError = (err: unknown): boolean => {
  if (
    err &&
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /^ABORTED\b/i.test(msg.trim()) || /\bABORTED\b/.test(msg);
};

interface NodeSlotGate {
  used: number;
  capacity: number;
  cooldownUntilMs: number;
  consecutiveSuccesses: number;
  cooldownTimer: ReturnType<typeof setTimeout> | null;
  queue: Array<{
    weight: number;
    resolve: () => void;
    reject: (err: Error) => void;
    onAbort?: () => void;
    signal?: AbortSignal;
  }>;
}

const makeColabState = (
  status: ColabRuntimeState['status'],
  profileId = '',
  extra?: Partial<ColabRuntimeState>,
): ColabRuntimeState => ({
  status,
  profileId,
  tabId: null,
  tabUrl: '',
  bridgeUrl: '',
  bridgeToken: '',
  tunnelType: 'none',
  keepTabAlive: false,
  activeUploads: 0,
  ...extra,
});

function extractWorkerErrorCode(
  err: unknown,
): 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED' | 'TAB_CLOSED' | null {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').toUpperCase()
      : '';
  if (code === 'LOGIN_REQUIRED' || code === 'VERIFICATION_REQUIRED' || code === 'TAB_CLOSED') {
    return code;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('LOGIN_REQUIRED')) return 'LOGIN_REQUIRED';
  if (msg.includes('VERIFICATION_REQUIRED')) return 'VERIFICATION_REQUIRED';
  return msg.includes('TAB_CLOSED') ? 'TAB_CLOSED' : null;
}

export class ColabController {
  private readonly nodes = new Map<string, ColabRuntimeState>();
  private readonly activeCounts = new Map<string, number>();
  private readonly nodeSlotGates = new Map<string, NodeSlotGate>();
  private readonly ownedTabIds = new Map<string, number>();
  private readonly startControllers = new Map<string, AbortController>();
  private onGoogleEmail?: (profileId: string, email: string) => void;
  private readonly rateLimitCooldownMs: number;

  constructor(
    private readonly host: PluginHostSdk,
    opts?: { rateLimitCooldownMs?: number },
  ) {
    this.rateLimitCooldownMs = Math.max(
      0,
      opts?.rateLimitCooldownMs ?? COLAB_RATE_LIMIT_COOLDOWN_MS,
    );
  }

  private getSlotGate(profileId: string): NodeSlotGate {
    let gate = this.nodeSlotGates.get(profileId);
    if (!gate) {
      gate = {
        used: 0,
        capacity: COLAB_NODE_SLOT_CAPACITY,
        cooldownUntilMs: 0,
        consecutiveSuccesses: 0,
        cooldownTimer: null,
        queue: [],
      };
      this.nodeSlotGates.set(profileId, gate);
    }
    return gate;
  }

  getNodeSlotCapacity(profileId: string): number {
    return this.nodeSlotGates.get(profileId)?.capacity ?? COLAB_NODE_SLOT_CAPACITY;
  }

  getNodeCooldownRemainingMs(profileId: string): number {
    const until = this.nodeSlotGates.get(profileId)?.cooldownUntilMs ?? 0;
    return Math.max(0, until - Date.now());
  }

  private scheduleCooldownPump(profileId: string, gate: NodeSlotGate): void {
    const waitMs = gate.cooldownUntilMs - Date.now();
    if (waitMs <= 0) return;
    if (gate.cooldownTimer) {
      clearTimeout(gate.cooldownTimer);
      gate.cooldownTimer = null;
    }
    gate.cooldownTimer = setTimeout(() => {
      gate.cooldownTimer = null;
      this.pumpSlotGate(profileId);
    }, waitMs + 10);
  }

  private recordDownloadRateLimit(profileId: string, reason: string): void {
    const gate = this.getSlotGate(profileId);
    const now = Date.now();
    const alreadyCoolingDown = gate.cooldownUntilMs > now;
    const prevCapacity = gate.capacity;
    // Deduplicate concurrent failures from the same in-flight wave: halve once per cooldown window (4 -> 2 -> 1)
    const nextCapacity = alreadyCoolingDown
      ? prevCapacity
      : Math.max(1, Math.floor(prevCapacity / 2));
    gate.capacity = nextCapacity;
    gate.consecutiveSuccesses = 0;
    const cooldownUntil = now + this.rateLimitCooldownMs;
    if (cooldownUntil > gate.cooldownUntilMs) {
      gate.cooldownUntilMs = cooldownUntil;
    }
    this.scheduleCooldownPump(profileId, gate);
    if (!alreadyCoolingDown) {
      this.host.log('WARN', 'NOTEBOOKLM_COLAB_FB_RATE_LIMITED', {
        reason: reason.slice(0, 220),
        data: {
          profileId,
          prevCapacity,
          nextCapacity,
          cooldownMs: this.rateLimitCooldownMs,
        },
      });
    }
  }

  private recordDownloadSuccess(profileId: string): void {
    const gate = this.nodeSlotGates.get(profileId);
    if (!gate) return;
    if (gate.capacity >= COLAB_NODE_SLOT_CAPACITY) return;
    gate.consecutiveSuccesses += 1;
    if (gate.consecutiveSuccesses >= COLAB_RECOVERY_SUCCESS_STREAK) {
      gate.consecutiveSuccesses = 0;
      gate.capacity = Math.min(COLAB_NODE_SLOT_CAPACITY, gate.capacity * 2);
      this.pumpSlotGate(profileId);
    }
  }

  private pumpSlotGate(profileId: string): void {
    const gate = this.nodeSlotGates.get(profileId);
    if (!gate) return;
    if (gate.cooldownUntilMs > Date.now()) {
      this.scheduleCooldownPump(profileId, gate);
      return;
    }
    while (gate.queue.length > 0) {
      const head = gate.queue[0];
      if (!head) break;
      const effWeight = Math.min(gate.capacity, Math.max(1, head.weight));
      if (gate.used + effWeight > gate.capacity) break;
      gate.queue.shift();
      if (head.signal && head.onAbort) {
        head.signal.removeEventListener('abort', head.onAbort);
      }
      gate.used += effWeight;
      head.resolve();
    }
  }

  private async acquireNodeSlot(
    profileId: string,
    weight: number,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const combined = signal ? AbortSignal.any([this.host.signal, signal]) : this.host.signal;
    if (combined.aborted) {
      throw new Error('ABORTED');
    }
    const gate = this.getSlotGate(profileId);
    let grantedWeight = Math.min(gate.capacity, Math.max(1, weight));
    const inCooldown = gate.cooldownUntilMs > Date.now();
    if (!inCooldown && gate.queue.length === 0 && gate.used + grantedWeight <= gate.capacity) {
      gate.used += grantedWeight;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: NodeSlotGate['queue'][number] = {
          weight: Math.max(1, weight),
          resolve: () => {
            grantedWeight = Math.min(gate.capacity, Math.max(1, weight));
            resolve();
          },
          reject,
          signal: combined,
        };
        const onAbort = (): void => {
          const idx = gate.queue.indexOf(waiter);
          if (idx >= 0) gate.queue.splice(idx, 1);
          reject(new Error('ABORTED'));
          this.pumpSlotGate(profileId);
        };
        waiter.onAbort = onAbort;
        combined.addEventListener('abort', onAbort, { once: true });
        gate.queue.push(waiter);
        if (inCooldown) {
          this.scheduleCooldownPump(profileId, gate);
        }
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      gate.used = Math.max(0, gate.used - grantedWeight);
      this.pumpSlotGate(profileId);
    };
  }

  private rejectWaitingSlots(profileId: string, reason: string): void {
    const gate = this.nodeSlotGates.get(profileId);
    if (!gate) return;
    if (gate.cooldownTimer) {
      clearTimeout(gate.cooldownTimer);
      gate.cooldownTimer = null;
    }
    if (gate.queue.length === 0) return;
    const queued = gate.queue.splice(0, gate.queue.length);
    for (const waiter of queued) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(new Error(reason));
    }
  }

  private logStage(profileId: string, stage: string): void {
    this.host.log('INFO', 'NOTEBOOKLM_COLAB_STAGE', { data: { profileId, stage } });
  }

  private getWorkersOrThrow(profileId: string): PluginTabWorkerFacade {
    const workers = this.host.workers;
    if (!workers || !workers.isSupported(profileId)) {
      throw new Error(
        `CAPABILITY_MISSING: 浏览器 ${profileId} 不支持无 CDP TabWorker，请重载扩展后重试`,
      );
    }
    return workers;
  }

  private reportServiceError(profileId: string, err: unknown, tabId?: number | null): void {
    const code = extractWorkerErrorCode(err);
    if (!code) return;
    this.host.services?.reportStatus({
      profileId,
      serviceId: 'colab',
      status: 'error',
      errorCode: code,
      message: err instanceof Error ? err.message : String(err),
      ...(typeof tabId === 'number' && tabId > 0 ? { tabId } : {}),
    });
  }

  setEmailObserver(cb: (profileId: string, email: string) => void): void {
    this.onGoogleEmail = cb;
  }

  getNode(profileId: string): ColabRuntimeState | undefined {
    const node = this.nodes.get(profileId);
    return node ? { ...node, activeUploads: this.activeCounts.get(profileId) ?? 0 } : undefined;
  }

  listNodes(): ColabRuntimeState[] {
    return [...this.nodes.values()].map((node) => ({
      ...node,
      activeUploads: this.activeCounts.get(node.profileId) ?? 0,
    }));
  }

  getReadyProfileIds(): string[] {
    return [...this.nodes.values()]
      .filter((n) => n.status === 'ready' && Boolean(n.bridgeUrl))
      .map((n) => n.profileId);
  }

  getState(): ColabRuntimeState {
    const nodes = this.listNodes();
    return nodes.find((n) => n.status === 'ready') ?? nodes[0] ?? makeColabState('idle');
  }

  reconcileProfileTabs(profileId: string, openTabIds: ReadonlySet<number>): void {
    const node = this.nodes.get(profileId);
    if (!node || node.status !== 'ready') return;
    if (node.tabId !== null && !openTabIds.has(node.tabId)) {
      this.ownedTabIds.delete(profileId);
      this.nodes.set(profileId, {
        ...node,
        status: 'stopped',
        tabId: null,
        bridgeUrl: '',
        bridgeToken: '',
        lastError: 'Colab 标签页已关闭',
      });
    }
  }

  reconcileWithOpenTabs(openTabsByProfile: ReadonlyMap<string, ReadonlySet<number>>): void {
    for (const [profileId, node] of this.nodes.entries()) {
      if (node.status !== 'ready') continue;
      const openTabs = openTabsByProfile.get(profileId);
      if (!openTabs || (node.tabId !== null && !openTabs.has(node.tabId))) {
        if (openTabs) this.ownedTabIds.delete(profileId);
        this.nodes.set(profileId, {
          ...node,
          status: 'stopped',
          tabId: null,
          bridgeUrl: '',
          bridgeToken: '',
          lastError: openTabs ? 'Colab 标签页已关闭' : '浏览器已离线，Colab 节点已断开',
        });
      }
    }
  }

  async ensureHealthyForDispatch(profileId: string): Promise<{ healthy: boolean; error?: string }> {
    const node = this.nodes.get(profileId);
    if (!node || node.status !== 'ready' || !node.bridgeUrl) {
      return { healthy: false, error: node?.lastError || 'Colab 节点未启动' };
    }
    const lastTs = node.lastHeartbeatAt ? Date.parse(node.lastHeartbeatAt) : 0;
    if (Number.isFinite(lastTs) && lastTs > 0 && Date.now() - lastTs <= 20_000) {
      return { healthy: true };
    }
    const probe = await this.checkHealth(profileId);
    return {
      healthy: probe.healthy,
      error: typeof probe.detail['error'] === 'string' ? probe.detail['error'] : undefined,
    };
  }

  hydrate(saved: Partial<ColabRuntimeState>): void {
    const profileId = (saved.profileId ?? '').trim();
    if (!profileId) return;
    const prev = this.nodes.get(profileId) ?? makeColabState('idle', profileId);
    this.nodes.set(profileId, {
      ...prev,
      ...saved,
      profileId,
      tabId: saved.tabId ?? prev.tabId ?? null,
      activeUploads: this.activeCounts.get(profileId) ?? 0,
    });
  }

  private async stopSingle(pid: string): Promise<ColabRuntimeState> {
    this.startControllers.get(pid)?.abort('COLAB_START_CANCELLED');
    const prev = this.nodes.get(pid);
    let shutdownDispatched = false;
    if (prev && prev.tabId !== null && this.host.workers?.isSupported(pid)) {
      try {
        const res = await this.host.workers.call<{ ok?: boolean; accepted?: boolean }>({
          profileId: pid,
          tabId: prev.tabId,
          workerKey: COLAB_WORKER_KEY,
          method: 'shutdown',
          params: { bridgeToken: prev.bridgeToken },
          timeoutMs: 5_000,
        });
        shutdownDispatched = Boolean(res?.ok || res?.accepted);
      } catch {
        // Tab already gone or kernel unreachable; skip wait and clean up fast
      }
    }
    if (shutdownDispatched) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2_200));
    }
    const ownedTabId = this.ownedTabIds.get(pid);
    this.ownedTabIds.delete(pid);
    if (ownedTabId !== undefined) {
      await this.host.browser?.closeTab?.(pid, ownedTabId).catch(() => false);
    }
    const stopped = makeColabState('stopped', pid, { lastHeartbeatAt: new Date().toISOString() });
    this.nodes.set(pid, stopped);
    this.rejectWaitingSlots(pid, `COLAB_NOT_READY: Colab 节点 (${pid}) 已停止`);
    return { ...stopped };
  }

  async stop(profileId?: string): Promise<ColabRuntimeState> {
    if (profileId && profileId.trim()) {
      return this.stopSingle(profileId.trim());
    }
    await Promise.all([...this.nodes.keys()].map((pid) => this.stopSingle(pid)));
    return this.getState();
  }

  private async callIdempotentWorker<T>(
    workers: PluginTabWorkerFacade,
    req: {
      profileId: string;
      tabId: number;
      method: 'health' | 'pollJob' | 'submitJob';
      params: Record<string, unknown>;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const sig = req.signal ? AbortSignal.any([this.host.signal, req.signal]) : this.host.signal;
    const backoffMs = [400, 1_000] as const;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (sig.aborted) throw new Error('ABORTED');
      try {
        return await workers.call<T>({
          profileId: req.profileId,
          tabId: req.tabId,
          workerKey: COLAB_WORKER_KEY,
          method: req.method,
          params: req.params,
          timeoutMs: req.timeoutMs,
          signal: sig,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (attempt < 2 && msg.includes('EMPTY_INVOKE_RESULT') && !sig.aborted) {
          await delayAbortable(backoffMs[attempt] ?? 1_000, sig);
          continue;
        }
        throw err;
      }
    }
    throw new Error('EMPTY_INVOKE_RESULT');
  }

  async checkHealth(
    profileId?: string,
  ): Promise<{ healthy: boolean; detail: Record<string, unknown> }> {
    const node = profileId ? this.nodes.get(profileId) : this.getState();
    if (
      !node ||
      !node.bridgeUrl ||
      node.tabId === null ||
      node.status === 'stopped' ||
      node.status === 'idle'
    ) {
      return { healthy: false, detail: { reason: 'bridge_not_started' } };
    }
    try {
      const workers = this.getWorkersOrThrow(node.profileId);
      const parsed = await this.callIdempotentWorker<Record<string, unknown>>(workers, {
        profileId: node.profileId,
        tabId: node.tabId,
        method: 'health',
        params: { bridgeToken: node.bridgeToken, timeoutMs: 15_000 },
        timeoutMs: 18_000,
      });
      const healthy = parsed['ok'] === true;
      const latest = this.nodes.get(node.profileId);
      if (latest && latest.bridgeToken === node.bridgeToken && latest.status !== 'stopped') {
        this.nodes.set(node.profileId, {
          ...latest,
          status: healthy ? 'ready' : 'error',
          lastHeartbeatAt: new Date().toISOString(),
          lastError: healthy ? undefined : String(parsed['error'] ?? 'COLAB_HEALTH_FAILED'),
        });
      }
      return { healthy, detail: { ...parsed, profileId: node.profileId } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleJobError(node.profileId, node, err, true);
      return { healthy: false, detail: { error: msg, profileId: node.profileId } };
    }
  }

  async start(params: {
    profileId: string;
    keepTabAlive?: boolean;
    active?: boolean;
    signal?: AbortSignal;
  }): Promise<ColabRuntimeState> {
    const existing = this.nodes.get(params.profileId);
    if (existing?.status === 'starting') {
      throw new Error(
        `COLAB_START_BUSY: Colab 节点 (${params.profileId}) 正在启动中，请勿重复启动`,
      );
    }
    if (existing?.status === 'ready' && existing.bridgeUrl && existing.tabId !== null) {
      const probe = await this.checkHealth(params.profileId);
      const actions = probe.detail['supportedActions'];
      const hasFramesAction = !Array.isArray(actions) || actions.includes('extract_video_frames');
      const scriptVersion = String(
        probe.detail['script_version'] ?? probe.detail['scriptVersion'] ?? '',
      ).trim();
      const hasLatestScript = !scriptVersion || scriptVersion === '2.0.2';
      if (probe.healthy && hasFramesAction && hasLatestScript) {
        const verified = this.nodes.get(params.profileId) ?? existing;
        return { ...verified };
      }
    }

    const workers = this.getWorkersOrThrow(params.profileId);
    const keepAlive = params.keepTabAlive !== false;
    const sessionId = randomUUID().slice(0, 12);
    const bridgeToken = randomUUID().replace(/-/g, '');
    const targetUrl = `https://colab.research.google.com/notebooks/empty.ipynb?bw_nlm_session=${sessionId}&hl=zh-CN`;

    const ctrl = new AbortController();
    const onHostAbort = (): void => ctrl.abort('PLUGIN_DEACTIVATED');
    const onCallerAbort = (): void => ctrl.abort(params.signal?.reason ?? 'COLAB_START_CANCELLED');
    if (this.host.signal.aborted || params.signal?.aborted) {
      ctrl.abort('COLAB_START_CANCELLED');
    }
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });
    params.signal?.addEventListener('abort', onCallerAbort, { once: true });

    const startingState = makeColabState('starting', params.profileId, {
      tabUrl: targetUrl,
      bridgeToken,
      keepTabAlive: keepAlive,
    });
    this.nodes.set(params.profileId, startingState);
    this.startControllers.set(params.profileId, ctrl);

    let ensuredTabId: number | null = null;
    try {
      const handle = await workers.ensure({
        profileId: params.profileId,
        workerKey: COLAB_WORKER_KEY,
        url: targetUrl,
        ...(existing?.status === 'error' ? { navigateUrl: targetUrl } : {}),
        matchUrlPrefixes: [...COLAB_URL_PREFIXES],
        reuseExisting: true,
        openIfMissing: true,
        active: Boolean(params.active),
        preventDiscard: true,
        loadTimeoutMs: 45_000,
        allowAutoLaunch: false,
        signal: ctrl.signal,
      });
      ensuredTabId = handle.tabId;
      if (handle.created || handle.url.includes('bw_nlm_session=')) {
        this.ownedTabIds.set(params.profileId, handle.tabId);
      }
      this.nodes.set(params.profileId, {
        ...startingState,
        tabId: handle.tabId,
        tabUrl: handle.url || targetUrl,
      });
      this.logStage(params.profileId, 'tab_ensured');

      const bundle = buildColabBootstrapBundle(sessionId, bridgeToken);
      const bootRes = await handle.call<{
        ok?: boolean;
        email?: string;
        totalColdStartMs?: number;
        health?: Record<string, unknown>;
      }>(
        'bootstrap',
        {
          sessionId,
          bridgeToken,
          code: bundle.code,
          marker: bundle.marker,
          editorTimeoutMs: 40_000,
          readyTimeoutMs: 90_000,
        },
        { timeoutMs: 140_000, signal: ctrl.signal },
      );

      if (bootRes.email) {
        this.onGoogleEmail?.(params.profileId, bootRes.email);
      }
      this.logStage(params.profileId, 'callback_bridge_ready');

      const bridgeUrl = `native-callback://colab/${sessionId}`;
      const readyState: ColabRuntimeState = {
        status: 'ready',
        profileId: params.profileId,
        tabId: handle.tabId,
        tabUrl: handle.url || targetUrl,
        bridgeUrl,
        bridgeToken,
        tunnelType: 'native-callback',
        keepTabAlive: keepAlive,
        lastHeartbeatAt: new Date().toISOString(),
        activeUploads: 0,
        ...(bootRes.email ? { googleEmail: bootRes.email } : {}),
      };
      this.nodes.set(params.profileId, readyState);
      this.host.services?.reportStatus({
        profileId: params.profileId,
        serviceId: 'colab',
        status: 'ready',
        tabId: handle.tabId,
        url: readyState.tabUrl,
      });
      this.host.log('INFO', 'NOTEBOOKLM_COLAB_BRIDGE_READY', {
        data: {
          profileId: params.profileId,
          tunnelType: 'native-callback',
          tabId: handle.tabId,
          coldStartMs: bootRes.totalColdStartMs ?? 0,
        },
      });
      return { ...readyState };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reportServiceError(params.profileId, err, ensuredTabId);
      const ownedId = this.ownedTabIds.get(params.profileId);
      const errCode = extractWorkerErrorCode(err);
      if (
        ownedId !== undefined &&
        errCode !== 'LOGIN_REQUIRED' &&
        errCode !== 'VERIFICATION_REQUIRED'
      ) {
        this.ownedTabIds.delete(params.profileId);
        await this.host.browser?.closeTab?.(params.profileId, ownedId).catch(() => false);
      }
      const current = this.nodes.get(params.profileId) ?? startingState;
      this.nodes.set(params.profileId, {
        ...current,
        status: 'error',
        tabId:
          errCode === 'LOGIN_REQUIRED' || errCode === 'VERIFICATION_REQUIRED' ? ensuredTabId : null,
        lastError: msg,
      });
      this.host.log('WARN', 'NOTEBOOKLM_COLAB_BRIDGE_ERROR', {
        reason: msg,
        data: { profileId: params.profileId },
      });
      throw err;
    } finally {
      if (this.startControllers.get(params.profileId) === ctrl) {
        this.startControllers.delete(params.profileId);
      }
      this.host.signal.removeEventListener('abort', onHostAbort);
      params.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private async submitAndPollJob(
    node: ColabRuntimeState,
    action: 'prepare_download' | 'upload_prepared' | 'fetch_and_upload' | 'extract_video_frames',
    payload: Record<string, unknown>,
    timeoutMs = 260_000,
    callerSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (node.tabId === null) {
      throw new Error(`COLAB_NOT_READY: Colab 节点 (${node.profileId}) 缺少有效标签页`);
    }
    const sig = callerSignal ? AbortSignal.any([this.host.signal, callerSignal]) : this.host.signal;
    if (sig.aborted) {
      throw new Error('ABORTED');
    }
    const workers = this.getWorkersOrThrow(node.profileId);
    const submitRes = await this.callIdempotentWorker<{ ok?: boolean; jobId?: string }>(workers, {
      profileId: node.profileId,
      tabId: node.tabId,
      method: 'submitJob',
      params: {
        bridgeToken: node.bridgeToken,
        action,
        payload,
        timeoutMs: 25_000,
      },
      timeoutMs: 28_000,
      signal: sig,
    });
    const jobId = (submitRes.jobId ?? '').trim();
    if (!jobId) {
      throw new Error(`COLAB_SUBMIT_FAILED: 未返回有效的后台任务 ID (${action})`);
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (sig.aborted) {
        throw new Error('ABORTED');
      }
      const curNode = this.nodes.get(node.profileId);
      if (
        !curNode ||
        curNode.status === 'stopped' ||
        curNode.tabId === null ||
        curNode.bridgeToken !== node.bridgeToken
      ) {
        throw new Error(`COLAB_NOT_READY: Colab 节点 (${node.profileId}) 已停止或已重启`);
      }
      await delayAbortable(500, sig);
      if (sig.aborted) {
        throw new Error('ABORTED');
      }
      const pollRes = await this.callIdempotentWorker<{
        ok?: boolean;
        status?: string;
        result?: Record<string, unknown>;
        code?: string;
        error?: string;
      }>(workers, {
        profileId: node.profileId,
        tabId: curNode.tabId,
        method: 'pollJob',
        params: {
          bridgeToken: curNode.bridgeToken,
          jobId,
          timeoutMs: 20_000,
        },
        timeoutMs: 24_000,
        signal: sig,
      });
      if (pollRes.status === 'done') {
        return pollRes.result ?? {};
      }
      if (pollRes.status === 'error') {
        const errCode = (pollRes.code ?? '').trim();
        const errText = (pollRes.error ?? '').trim() || 'COLAB_JOB_FAILED';
        throw new Error(
          errCode && !errText.startsWith(errCode) ? `${errCode}: ${errText}` : errText,
        );
      }
    }

    throw new Error(`COLAB_JOB_TIMEOUT: Colab 任务 (${action}) 超过 ${timeoutMs}ms 未完成`);
  }

  private handleJobError(
    profileId: string,
    node: ColabRuntimeState,
    err: unknown,
    forceErrorState = false,
  ): void {
    if (isAbortError(err)) return;
    const msg = err instanceof Error ? err.message : String(err);
    const latest = this.nodes.get(profileId);
    if (!latest || latest.status === 'stopped' || latest.bridgeToken !== node.bridgeToken) {
      return;
    }
    this.reportServiceError(profileId, err, latest.tabId);
    const errCode = extractWorkerErrorCode(err);
    if (errCode === 'TAB_CLOSED') {
      this.ownedTabIds.delete(profileId);
      this.nodes.set(profileId, {
        ...latest,
        status: 'stopped',
        tabId: null,
        bridgeUrl: '',
        bridgeToken: '',
        lastError: msg,
      });
      this.rejectWaitingSlots(profileId, msg);
      return;
    }
    if (
      forceErrorState ||
      isColabTransportError(msg) ||
      errCode === 'LOGIN_REQUIRED' ||
      errCode === 'VERIFICATION_REQUIRED'
    ) {
      this.nodes.set(profileId, { ...latest, status: 'error', lastError: msg });
    }
  }

  private adjustActive(profileId: string, delta: number): void {
    this.activeCounts.set(profileId, Math.max(0, (this.activeCounts.get(profileId) ?? 0) + delta));
  }

  private async runActiveNodeJob(
    profileId: string,
    action: 'prepare_download' | 'upload_prepared' | 'fetch_and_upload' | 'extract_video_frames',
    payload: Record<string, unknown>,
    opts: {
      incrementOnStart: boolean;
      decrementOnFinally: boolean;
      slotWeight?: number;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const releaseSlot =
      opts.slotWeight && opts.slotWeight > 0
        ? await this.acquireNodeSlot(profileId, opts.slotWeight, opts.signal)
        : null;
    let adjustedStart = false;
    try {
      const node = this.nodes.get(profileId);
      if (!node || node.status !== 'ready' || !node.bridgeUrl || node.tabId === null) {
        if (!opts.incrementOnStart) this.adjustActive(profileId, -1);
        throw new Error(`COLAB_NOT_READY: Colab 节点 (${profileId}) 未就绪`);
      }
      if (opts.incrementOnStart) {
        this.adjustActive(profileId, 1);
        adjustedStart = true;
      }
      try {
        const result = await this.submitAndPollJob(node, action, payload, 260_000, opts.signal);
        if (
          action === 'prepare_download' ||
          action === 'fetch_and_upload' ||
          action === 'extract_video_frames'
        ) {
          this.recordDownloadSuccess(profileId);
        }
        const latest = this.nodes.get(profileId);
        if (latest && latest.bridgeToken === node.bridgeToken && latest.status !== 'stopped') {
          this.nodes.set(profileId, {
            ...latest,
            lastHeartbeatAt: new Date().toISOString(),
            lastError: undefined,
          });
        }
        return result;
      } catch (err) {
        if (!opts.decrementOnFinally && adjustedStart) {
          this.adjustActive(profileId, -1);
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (
          (action === 'prepare_download' ||
            action === 'fetch_and_upload' ||
            action === 'extract_video_frames') &&
          isFbRateLimitError(msg)
        ) {
          this.recordDownloadRateLimit(profileId, msg);
        } else {
          this.handleJobError(profileId, node, err);
        }
        throw err;
      } finally {
        if (opts.decrementOnFinally && (adjustedStart || !opts.incrementOnStart)) {
          this.adjustActive(profileId, -1);
        }
      }
    } finally {
      releaseSlot?.();
    }
  }

  private toUploadResult(profileId: string, result: Record<string, unknown>) {
    return {
      ok: true,
      bytes: typeof result['bytes'] === 'number' ? result['bytes'] : undefined,
      mime: typeof result['mime'] === 'string' ? result['mime'] : undefined,
      profileId,
    };
  }

  async prepareDownloadViaNode(
    profileId: string,
    params: {
      mediaUrl: string;
      mediaHintUrl?: string;
      transcodeMode: TranscodeMode;
      maxDurationSec?: number;
      maxBytes?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    taskId: string;
    fileName: string;
    mimeType: string;
    size: number;
    profileId: string;
    videoId?: string;
  }> {
    const normalizedUrl = normalizeMediaUrl(params.mediaUrl);
    const hintUrl = sanitizeDirectMediaHintUrl(params.mediaHintUrl);

    const runPrepareAttempt = async (
      targetUrl: string,
      includeHint: boolean,
    ): Promise<Record<string, unknown>> =>
      this.runActiveNodeJob(
        profileId,
        'prepare_download',
        {
          mediaUrl: targetUrl,
          ...(includeHint && hintUrl ? { mediaHintUrl: hintUrl } : {}),
          transcodeMode: params.transcodeMode,
          ...(params.maxDurationSec ? { maxDurationSec: params.maxDurationSec } : {}),
          ...(params.maxBytes ? { maxBytes: params.maxBytes } : {}),
        },
        {
          incrementOnStart: true,
          decrementOnFinally: false,
          slotWeight: 1,
          ...(params.signal ? { signal: params.signal } : {}),
        },
      );

    let result: Record<string, unknown>;
    if (hintUrl && hintUrl !== normalizedUrl) {
      try {
        result = await runPrepareAttempt(hintUrl, true);
      } catch (hintErr) {
        const msg = hintErr instanceof Error ? hintErr.message : String(hintErr);
        if (params.signal?.aborted || shouldSkipDirectHintFallback(msg)) {
          throw hintErr;
        }
        this.host.log('INFO', 'NOTEBOOKLM_COLAB_DIRECT_HINT_FALLBACK', {
          reason: msg.slice(0, 200),
          data: { profileId, mediaUrl: normalizedUrl },
        });
        result = await runPrepareAttempt(normalizedUrl, false);
      }
    } else {
      result = await runPrepareAttempt(normalizedUrl, false);
    }

    const taskId = typeof result['task_id'] === 'string' ? result['task_id'] : '';
    const size = typeof result['size'] === 'number' ? result['size'] : 0;
    if (!taskId || size <= 0) {
      this.adjustActive(profileId, -1);
      throw new Error(
        typeof result['error'] === 'string' ? result['error'] : 'COLAB_PREPARE_DOWNLOAD_FAILED',
      );
    }
    const videoId =
      typeof result['video_id'] === 'string' && result['video_id'].trim()
        ? result['video_id'].trim()
        : undefined;
    return {
      taskId,
      fileName: typeof result['file_name'] === 'string' ? result['file_name'] : 'media.m4a',
      mimeType: typeof result['mime_type'] === 'string' ? result['mime_type'] : 'audio/mp4',
      size,
      profileId,
      ...(videoId ? { videoId } : {}),
    };
  }

  async uploadPreparedViaNode(
    profileId: string,
    params: { taskId: string; uploadUrl: string },
  ): Promise<{ ok: boolean; bytes?: number; mime?: string; profileId: string }> {
    const result = await this.runActiveNodeJob(
      profileId,
      'upload_prepared',
      { taskId: params.taskId, uploadUrl: params.uploadUrl },
      { incrementOnStart: false, decrementOnFinally: true },
    );
    return this.toUploadResult(profileId, result);
  }

  async discardPreparedViaNode(profileId: string, taskId: string): Promise<void> {
    const node = this.nodes.get(profileId);
    this.adjustActive(profileId, -1);
    if (!node || node.status !== 'ready' || node.tabId === null) return;
    await this.host.workers
      ?.call({
        profileId,
        tabId: node.tabId,
        workerKey: COLAB_WORKER_KEY,
        method: 'discardPrepared',
        params: { bridgeToken: node.bridgeToken, taskId, timeoutMs: 10_000 },
        timeoutMs: 12_000,
      })
      .catch(() => {});
  }

  async uploadMediaViaNode(
    profileId: string,
    params: {
      mediaUrl: string;
      mediaHintUrl?: string;
      uploadUrl: string;
      transcodeMode: TranscodeMode;
      maxDurationSec?: number;
      maxBytes?: number;
    },
  ): Promise<{ ok: boolean; bytes?: number; mime?: string; profileId: string }> {
    const normalizedUrl = normalizeMediaUrl(params.mediaUrl);
    const hintUrl = sanitizeDirectMediaHintUrl(params.mediaHintUrl);
    const runUploadAttempt = async (targetUrl: string, includeHint: boolean) =>
      this.runActiveNodeJob(
        profileId,
        'fetch_and_upload',
        {
          mediaUrl: targetUrl,
          ...(includeHint && hintUrl ? { mediaHintUrl: hintUrl } : {}),
          uploadUrl: params.uploadUrl,
          transcodeMode: params.transcodeMode,
          ...(params.maxDurationSec ? { maxDurationSec: params.maxDurationSec } : {}),
          ...(params.maxBytes ? { maxBytes: params.maxBytes } : {}),
        },
        { incrementOnStart: true, decrementOnFinally: true, slotWeight: 1 },
      );

    if (hintUrl && hintUrl !== normalizedUrl) {
      try {
        return this.toUploadResult(profileId, await runUploadAttempt(hintUrl, true));
      } catch (hintErr) {
        const msg = hintErr instanceof Error ? hintErr.message : String(hintErr);
        if (shouldSkipDirectHintFallback(msg)) throw hintErr;
      }
    }
    const result = await runUploadAttempt(normalizedUrl, false);
    return this.toUploadResult(profileId, result);
  }

  async extractVideoFramesViaNode(
    profileId: string,
    params: {
      mediaUrl: string;
      minFrames?: number;
      maxFrames?: number;
      maxDurationSec?: number;
      tileSide?: number;
      jpegQuality?: number;
      signal?: AbortSignal;
    },
  ): Promise<
    | {
        ok: true;
        mediaKind: 'non_video';
        reason: string;
        profileId: string;
      }
    | {
        ok: true;
        mediaKind: 'video';
        cols: number;
        ms: number[];
        frameCount: number;
        durationMs: number;
        width: number;
        height: number;
        collageDataUrl: string;
        profileId: string;
      }
  > {
    let result: Record<string, unknown>;
    try {
      result = await this.runActiveNodeJob(
        profileId,
        'extract_video_frames',
        {
          mediaUrl: normalizeMediaUrl(params.mediaUrl),
          minFrames: params.minFrames ?? 1,
          maxFrames: params.maxFrames ?? 12,
          maxDurationSec: params.maxDurationSec ?? 1800,
          tileSide: params.tileSide ?? 384,
          jpegQuality: params.jpegQuality ?? 82,
        },
        {
          incrementOnStart: true,
          decrementOnFinally: true,
          slotWeight: COLAB_FRAME_SLOT_WEIGHT,
          signal: params.signal,
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (msg.includes('UNKNOWN_ACTION')) {
        throw new Error(
          'COLAB_SCRIPT_OUTDATED: 当前 Colab 节点脚本版本较旧，不支持抽帧动作，请在载体矩阵取消并重新勾选 Colab 以热更新脚本',
        );
      }
      throw err;
    }
    const mediaKind = String(result['media_kind'] ?? '');
    if (mediaKind === 'non_video') {
      return {
        ok: true,
        mediaKind: 'non_video',
        reason: String(result['reason'] ?? '非视频贴文'),
        profileId,
      };
    }
    const collageDataUrl = String(result['collage_data_url'] ?? '');
    const rawMs = Array.isArray(result['ms']) ? result['ms'] : [];
    const ms = rawMs
      .map((v) => Math.max(0, Math.round(Number(v))))
      .filter((v) => Number.isFinite(v));
    if (!collageDataUrl.startsWith('data:image/') || ms.length === 0) {
      throw new Error('COLAB_FRAME_RESULT_INVALID: Colab 未返回有效的镜头拼图或时间戳');
    }
    return {
      ok: true,
      mediaKind: 'video',
      cols: Math.max(1, Math.min(4, Math.round(Number(result['cols'] ?? 1)))),
      ms,
      frameCount: Math.max(1, Math.round(Number(result['frame_count'] ?? ms.length))),
      durationMs: Math.max(0, Math.round(Number(result['duration_ms'] ?? 0))),
      width: Math.max(0, Math.round(Number(result['width'] ?? 0))),
      height: Math.max(0, Math.round(Number(result['height'] ?? 0))),
      collageDataUrl,
      profileId,
    };
  }

  async extractVideoFramesViaColab(params: {
    mediaUrl: string;
    profileId?: string;
    minFrames?: number;
    maxFrames?: number;
    maxDurationSec?: number;
    tileSide?: number;
    jpegQuality?: number;
    signal?: AbortSignal;
  }) {
    if (params.profileId && params.profileId.trim()) {
      return this.extractVideoFramesViaNode(params.profileId.trim(), params);
    }
    const readyNodes = [...this.nodes.values()].filter(
      (n) => n.status === 'ready' && Boolean(n.bridgeUrl) && n.tabId !== null,
    );
    if (readyNodes.length === 0) {
      throw new Error('COLAB_NOT_READY: Colab 远程节点未就绪');
    }
    readyNodes.sort(
      (a, b) =>
        (this.activeCounts.get(a.profileId) ?? 0) - (this.activeCounts.get(b.profileId) ?? 0),
    );
    const chosen = readyNodes[0];
    if (!chosen) throw new Error('COLAB_NOT_READY: Colab 远程节点未就绪');
    return this.extractVideoFramesViaNode(chosen.profileId, params);
  }

  async uploadMediaViaColab(params: {
    mediaUrl: string;
    mediaHintUrl?: string;
    uploadUrl: string;
    transcodeMode: TranscodeMode;
    profileId?: string;
  }): Promise<{ ok: boolean; bytes?: number; mime?: string; profileId?: string }> {
    if (params.profileId) {
      return this.uploadMediaViaNode(params.profileId, params);
    }
    const readyNodes = [...this.nodes.values()].filter(
      (n) => n.status === 'ready' && Boolean(n.bridgeUrl) && n.tabId !== null,
    );
    if (readyNodes.length === 0) {
      throw new Error('COLAB_NOT_READY: Colab 远程节点未就绪');
    }
    readyNodes.sort(
      (a, b) =>
        (this.activeCounts.get(a.profileId) ?? 0) - (this.activeCounts.get(b.profileId) ?? 0),
    );
    const chosen = readyNodes[0];
    if (!chosen) {
      throw new Error('COLAB_NOT_READY: Colab 远程节点未就绪');
    }
    return this.uploadMediaViaNode(chosen.profileId, params);
  }
}
