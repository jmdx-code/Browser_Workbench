import {
  detectColabBlockingDialog,
  detectColabLoginRequired,
  dismissRunAnywayDialogs,
  findRunButton,
  getMonacoModelCount,
  injectColabCode,
  isRunButtonRunning,
  readColabDiagnosticsSummary,
  waitForColabEditor,
} from './_colab-dom.js';
import {
  type JsonRecord,
  type WindowWithWorkers,
  WorkerError,
  asRecord,
  assertGooglePageAllowed,
  numVal,
  pingResult,
  readGoogleEmailFromPage,
  registerPageWorker,
  sleep,
  strVal,
} from './_common.js';

const WORKER_KEY = 'notebooklm-transcriber--colab';
const WORKER_VERSION = '1.0.1';
const CHANNEL = 'nlm-colab-rpc';
const KERNEL_CALLBACK_FN = 'nlm_rpc';

interface PendingRpcEntry {
  resolve: (value: JsonRecord) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  t0: number;
}

interface ColabBridgeState {
  sessionId: string;
  bridgeToken: string;
  readyInfo: JsonRecord | null;
  readySource: MessageEventSource | null;
  readyOrigin: string;
  fatalError: string;
  pending: Map<string, PendingRpcEntry>;
  listenerAttached: boolean;
  beforeUnloadDisabled: boolean;
  visibilityLog: Array<{ ts: number; visibilityState: DocumentVisibilityState; hidden: boolean }>;
}

interface ColabKernelLike {
  unassignCurrentVm?: () => unknown;
  disconnect?: () => unknown;
}

interface WindowWithColabBridge extends WindowWithWorkers {
  __NLM_COLAB_STATE__?: ColabBridgeState;
  __NLM_ORIG_PREVENT_DEFAULT__?: typeof Event.prototype.preventDefault;
  colab?: {
    global?: {
      notebook?: {
        kernel?: ColabKernelLike;
      };
    };
  };
}

const assertColabAllowed = (): void => {
  assertGooglePageAllowed('Colab', 'colab.research.google.com');
  detectColabLoginRequired();
};

function getState(): ColabBridgeState {
  const win = window as WindowWithColabBridge;
  if (!win.__NLM_COLAB_STATE__) {
    win.__NLM_COLAB_STATE__ = {
      sessionId: '',
      bridgeToken: '',
      readyInfo: null,
      readySource: null,
      readyOrigin: '*',
      fatalError: '',
      pending: new Map<string, PendingRpcEntry>(),
      listenerAttached: false,
      beforeUnloadDisabled: false,
      visibilityLog: [],
    };
  }
  return win.__NLM_COLAB_STATE__;
}

function isTrustedOrigin(origin: string, data: JsonRecord, state: ColabBridgeState): boolean {
  if (origin === 'null') {
    const token = strVal(data['bridgeToken']);
    return (
      Boolean(state.sessionId) &&
      Boolean(state.bridgeToken) &&
      strVal(data['sessionId']) === state.sessionId &&
      token === state.bridgeToken
    );
  }
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && u.hostname.endsWith('.googleusercontent.com');
  } catch {
    return false;
  }
}

function attachListeners(state: ColabBridgeState): void {
  if (state.listenerAttached) return;
  state.listenerAttached = true;
  const recordVisibility = (): void => {
    state.visibilityLog.push({
      ts: Date.now(),
      visibilityState: document.visibilityState,
      hidden: document.hidden,
    });
    if (state.visibilityLog.length > 50) state.visibilityLog.shift();
  };
  document.addEventListener('visibilitychange', recordVisibility);
  recordVisibility();

  window.addEventListener('message', (evt: MessageEvent<unknown>) => {
    const data = asRecord(evt.data);
    if (strVal(data['channel']) !== CHANNEL || !isTrustedOrigin(evt.origin, data, state)) return;
    const msgType = strVal(data['type']);
    if (msgType === 'ready' && strVal(data['sessionId']) === state.sessionId) {
      state.readyInfo = data;
      state.readySource = evt.source;
      state.readyOrigin = evt.origin && evt.origin !== 'null' ? evt.origin : '*';
    } else if (msgType === 'fatal' && strVal(data['sessionId']) === state.sessionId) {
      const errText = strVal(data['error']).trim();
      if (errText) state.fatalError = errText;
    } else if (msgType === 'rpc_result') {
      const requestId = strVal(data['requestId']);
      const entry = requestId ? state.pending.get(requestId) : undefined;
      if (!entry) return;
      clearTimeout(entry.timer);
      state.pending.delete(requestId);
      entry.resolve({
        ...data,
        parentRoundTripMs: Math.round((performance.now() - entry.t0) * 100) / 100,
      });
    }
  });
}

function clearInlineBeforeUnload(): void {
  try {
    window.onbeforeunload = null;
  } catch {
    // Ignore non-writable onbeforeunload
  }
  try {
    if (document.body instanceof HTMLBodyElement) document.body.onbeforeunload = null;
  } catch {
    // Ignore non-writable body.onbeforeunload
  }
  try {
    if (window.top && window.top === window) {
      window.top.onbeforeunload = null;
    }
  } catch {
    // Ignore cross-origin top access
  }
}

function disableBeforeUnload(state: ColabBridgeState): void {
  clearInlineBeforeUnload();
  if (state.beforeUnloadDisabled) return;
  state.beforeUnloadDisabled = true;
  try {
    const win = window as WindowWithColabBridge;
    if (!win.__NLM_ORIG_PREVENT_DEFAULT__) {
      const origPreventDefault = Event.prototype.preventDefault;
      win.__NLM_ORIG_PREVENT_DEFAULT__ = origPreventDefault;
      Object.defineProperty(Event.prototype, 'preventDefault', {
        configurable: true,
        writable: true,
        value(this: Event) {
          if (this && this.type === 'beforeunload') return;
          return origPreventDefault.call(this);
        },
      });
    }
  } catch {
    // Ignore non-configurable Event.prototype
  }
  try {
    if (typeof BeforeUnloadEvent !== 'undefined') {
      Object.defineProperty(BeforeUnloadEvent.prototype, 'preventDefault', {
        configurable: true,
        writable: true,
        value: () => {},
      });
      Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', {
        configurable: true,
        get: () => '',
        set: () => {},
      });
    }
  } catch {
    // Ignore non-configurable BeforeUnloadEvent.prototype
  }
  try {
    Object.defineProperty(window, 'onbeforeunload', {
      configurable: true,
      get: () => null,
      set: () => {},
    });
  } catch {
    // Ignore non-configurable window.onbeforeunload
  }
  try {
    const suppressBeforeUnload = (e: Event): void => {
      e.stopImmediatePropagation();
    };
    window.addEventListener('beforeunload', suppressBeforeUnload, true);
    document.addEventListener('beforeunload', suppressBeforeUnload, true);
    const origAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      if (type === 'beforeunload' || !listener) return;
      origAddEventListener(type, listener, options);
    }) as typeof window.addEventListener;
  } catch {
    // Ignore listener override errors
  }
}

async function waitForReady(state: ColabBridgeState, timeoutMs: number) {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assertColabAllowed();
    const blocking = detectColabBlockingDialog();
    if (blocking) throw new WorkerError(blocking.code, blocking.message);
    dismissRunAnywayDialogs();
    if (state.fatalError) throw new WorkerError('COLAB_REMOTE_ERROR', state.fatalError);
    if (state.readyInfo && strVal(state.readyInfo['sessionId']) === state.sessionId) {
      return {
        waitMs: Math.round((performance.now() - t0) * 100) / 100,
        readyInfo: state.readyInfo,
      };
    }
    await sleep(200);
  }
  throw new WorkerError(
    'COLAB_BRIDGE_TIMEOUT',
    `Colab outputframe ${timeoutMs}ms 内未发送 ready 信号 (${readColabDiagnosticsSummary()})`,
  );
}

function postToOutputFrame(state: ColabBridgeState, payload: JsonRecord): boolean {
  if (state.readySource && 'postMessage' in state.readySource) {
    try {
      (state.readySource as Window).postMessage(payload, state.readyOrigin || '*');
      return true;
    } catch {
      // Fallback to iframe scan below
    }
  }
  for (const frame of Array.from(document.querySelectorAll('iframe'))) {
    try {
      if (frame.contentWindow && /googleusercontent\.com/.test(frame.src || '')) {
        frame.contentWindow.postMessage(payload, '*');
        return true;
      }
    } catch {
      // Ignore cross-frame access error
    }
  }
  return false;
}

async function callKernelRpc(
  state: ColabBridgeState,
  op: string,
  payload: JsonRecord,
  timeoutMs: number,
): Promise<JsonRecord> {
  assertColabAllowed();
  if (!state.sessionId || !state.bridgeToken) {
    throw new WorkerError(
      'COLAB_NOT_READY',
      'Colab 浏览器桥尚未初始化 (缺少 sessionId/bridgeToken)',
    );
  }
  const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const rawReply = await new Promise<JsonRecord>((resolve, reject) => {
    const t0 = performance.now();
    const timer = setTimeout(() => {
      state.pending.delete(requestId);
      reject(new WorkerError('COLAB_RPC_TIMEOUT', `Colab RPC 超时 (${op}, ${timeoutMs}ms)`));
    }, timeoutMs);
    state.pending.set(requestId, { resolve, reject, timer, t0 });
    const msg: JsonRecord = {
      channel: CHANNEL,
      type: 'rpc',
      requestId,
      sessionId: state.sessionId,
      bridgeToken: state.bridgeToken,
      fnName: KERNEL_CALLBACK_FN,
      args: [state.bridgeToken, op, JSON.stringify(payload)],
    };
    if (!postToOutputFrame(state, msg)) {
      clearTimeout(timer);
      state.pending.delete(requestId);
      reject(new WorkerError('COLAB_NO_OUTPUT_FRAME', '未找到 Colab outputframe，请重新启动节点'));
    }
  });
  if (rawReply['ok'] === false) {
    throw new WorkerError(
      'COLAB_KERNEL_ERROR',
      strVal(rawReply['error']) || `Colab invokeFunction(${op}) 失败`,
    );
  }
  const result = asRecord(rawReply['result']);
  if (result['ok'] === false) {
    throw new WorkerError(
      strVal(result['code']).trim() || 'COLAB_ACTION_ERROR',
      strVal(result['error']).trim() || `Colab ${op} 返回失败`,
    );
  }
  return result;
}

const formatHealthResult = (res: JsonRecord, fallbackSessionId: string): JsonRecord => ({
  ok: true,
  protocol: strVal(res['protocol'], 'colab-callback-v1'),
  ...(strVal(res['script_version'] ?? res['scriptVersion']).trim()
    ? { scriptVersion: strVal(res['script_version'] ?? res['scriptVersion']).trim() }
    : {}),
  sessionId: strVal(res['session_id'] ?? res['sessionId'], fallbackSessionId),
  ytdlpReady: Boolean(res['ytdlp_ready'] ?? res['ytdlpReady']),
  ytdlpError: strVal(res['ytdlp_error'] ?? res['ytdlpError']),
  ffmpeg: Boolean(res['ffmpeg']),
  activeJobs: numVal(res['active_jobs'] ?? res['activeJobs'], 0),
  uptimeS: numVal(res['uptime_s'] ?? res['uptimeS'], 0),
  ts: numVal(res['ts'], Date.now()),
  ...(Array.isArray(res['supported_actions'])
    ? { supportedActions: res['supported_actions'] }
    : Array.isArray(res['supportedActions'])
      ? { supportedActions: res['supportedActions'] }
      : {}),
  ...(Array.isArray(res['supported_features'])
    ? { supportedFeatures: res['supported_features'] }
    : Array.isArray(res['supportedFeatures'])
      ? { supportedFeatures: res['supportedFeatures'] }
      : {}),
});

function syncSessionParams(state: ColabBridgeState, params: JsonRecord): void {
  const sid = strVal(params['sessionId']).trim();
  const tok = strVal(params['bridgeToken']).trim();
  if (sid) state.sessionId = sid;
  if (tok) state.bridgeToken = tok;
}

async function handleBootstrap(state: ColabBridgeState, params: JsonRecord): Promise<JsonRecord> {
  assertColabAllowed();
  const bootT0 = performance.now();
  const sessionId = strVal(params['sessionId']).trim();
  const bridgeToken = strVal(params['bridgeToken']).trim();
  const code = strVal(params['code']);
  if (!sessionId || !bridgeToken || !code.trim()) {
    throw new WorkerError('INVALID_PARAMS', 'bootstrap 缺少 sessionId、bridgeToken 或 code');
  }
  Object.assign(state, {
    sessionId,
    bridgeToken,
    readyInfo: null,
    readySource: null,
    readyOrigin: '*',
    fatalError: '',
  });

  const editorMs = Math.max(2000, Math.min(120_000, numVal(params['editorTimeoutMs'], 35_000)));
  const readyMs = Math.max(5000, Math.min(180_000, numVal(params['readyTimeoutMs'], 90_000)));
  await waitForColabEditor(editorMs, assertColabAllowed);
  const inject = injectColabCode(code, strVal(params['marker']));
  await sleep(150);
  const runBtn = findRunButton();
  if (!runBtn) throw new WorkerError('COLAB_RUN_BUTTON_MISSING', '未找到 Colab 运行按钮');
  if (isRunButtonRunning(runBtn)) {
    const idleDeadline = Date.now() + 2500;
    while (Date.now() < idleDeadline) {
      assertColabAllowed();
      const blocking = detectColabBlockingDialog();
      if (blocking) throw new WorkerError(blocking.code, blocking.message);
      const liveBtn = findRunButton();
      if (!liveBtn || !isRunButtonRunning(liveBtn)) break;
      await sleep(200);
    }
  }
  const activeBtn = findRunButton();
  if (!activeBtn) throw new WorkerError('COLAB_RUN_BUTTON_MISSING', '未找到 Colab 运行按钮');
  if (isRunButtonRunning(activeBtn)) {
    activeBtn.click();
    await sleep(600);
  }
  const clickBtn = findRunButton();
  if (!clickBtn) throw new WorkerError('COLAB_RUN_BUTTON_MISSING', '未找到 Colab 运行按钮');
  if (!isRunButtonRunning(clickBtn)) {
    clickBtn.click();
  }
  await sleep(300);
  assertColabAllowed();
  dismissRunAnywayDialogs();

  const ready = await waitForReady(state, readyMs);
  const healthRaw = await callKernelRpc(state, 'health', {}, 15_000);
  return {
    ok: true,
    sessionId,
    totalColdStartMs: Math.round((performance.now() - bootT0) * 100) / 100,
    inject,
    readyWaitMs: ready.waitMs,
    readyInfo: ready.readyInfo,
    health: formatHealthResult(healthRaw, sessionId),
    email: readGoogleEmailFromPage(),
  };
}

async function call(method: string, rawParams?: unknown): Promise<unknown> {
  const state = getState();
  attachListeners(state);
  disableBeforeUnload(state);
  const params = asRecord(rawParams);

  switch (method) {
    case 'ping':
      return pingResult();
    case 'bootstrap':
      return handleBootstrap(state, params);
    case 'health': {
      syncSessionParams(state, params);
      const res = await callKernelRpc(state, 'health', {}, numVal(params['timeoutMs'], 15_000));
      return formatHealthResult(res, state.sessionId);
    }
    case 'submitJob': {
      syncSessionParams(state, params);
      const action = strVal(params['action']).trim();
      if (!action) throw new WorkerError('INVALID_PARAMS', 'submitJob 缺少 action');
      const res = await callKernelRpc(
        state,
        'submit',
        { action, payload: asRecord(params['payload']) },
        numVal(params['timeoutMs'], 20_000),
      );
      return {
        ok: true,
        jobId: strVal(res['job_id'] ?? res['jobId']),
        status: strVal(res['status'], 'pending'),
      };
    }
    case 'pollJob': {
      syncSessionParams(state, params);
      const jobId = strVal(params['jobId']).trim();
      if (!jobId) throw new WorkerError('INVALID_PARAMS', 'pollJob 缺少 jobId');
      const res = await callKernelRpc(
        state,
        'poll',
        { jobId },
        numVal(params['timeoutMs'], 20_000),
      );
      return {
        ok: true,
        jobId: strVal(res['job_id'] ?? res['jobId'], jobId),
        action: strVal(res['action']),
        status: strVal(res['status']),
        ...(res['result'] !== undefined ? { result: res['result'] } : {}),
        ...(typeof res['code'] === 'string' ? { code: res['code'] } : {}),
        ...(typeof res['error'] === 'string' ? { error: res['error'] } : {}),
        ...(typeof res['duration_ms'] === 'number' ? { durationMs: res['duration_ms'] } : {}),
      };
    }
    case 'discardPrepared': {
      syncSessionParams(state, params);
      const taskId = strVal(params['taskId']).trim();
      if (!taskId) throw new WorkerError('INVALID_PARAMS', 'discardPrepared 缺少 taskId');
      const res = await callKernelRpc(
        state,
        'discard_prepared',
        { taskId },
        numVal(params['timeoutMs'], 10_000),
      );
      return { ok: true, discarded: Boolean(res['discarded'] ?? true) };
    }
    case 'shutdown': {
      syncSessionParams(state, params);
      disableBeforeUnload(state);
      const res = await callKernelRpc(state, 'shutdown', {}, numVal(params['timeoutMs'], 10_000));
      let frontendUnassigned = false;
      try {
        const kernel = (window as WindowWithColabBridge).colab?.global?.notebook?.kernel;
        if (typeof kernel?.unassignCurrentVm === 'function') {
          frontendUnassigned = true;
          await Promise.race([
            Promise.resolve(kernel.unassignCurrentVm()).catch(() => {}),
            sleep(1_500),
          ]);
        } else if (typeof kernel?.disconnect === 'function') {
          await Promise.race([Promise.resolve(kernel.disconnect()).catch(() => {}), sleep(1_000)]);
        }
      } catch {
        // Ignore frontend kernel unassign errors
      }
      clearInlineBeforeUnload();
      return { ok: true, accepted: Boolean(res['accepted'] ?? true), frontendUnassigned };
    }
    case 'diagnostics':
      return {
        ok: true,
        url: window.location.href,
        title: document.title,
        sessionId: state.sessionId,
        hasReadyInfo: Boolean(state.readyInfo),
        readyOrigin: state.readyOrigin,
        fatalError: state.fatalError,
        visibilityState: document.visibilityState,
        hidden: document.hidden,
        iframeCount: document.querySelectorAll('iframe').length,
        monacoModels: getMonacoModelCount(),
        email: readGoogleEmailFromPage(),
        visibilityLog: state.visibilityLog.slice(-15),
        bodyTail: (document.body?.textContent ?? '').slice(-400),
      };
    default:
      throw new WorkerError('UNKNOWN_METHOD', `未知 Colab worker 方法: ${method}`);
  }
}

registerPageWorker(WORKER_KEY, WORKER_VERSION, call);
