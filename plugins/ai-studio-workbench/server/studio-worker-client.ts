import {
  PluginTaskError,
  type PluginErrorCode,
  type PluginHostSdk,
  type PluginTabWorkerHandle,
} from '../../../src/shared/plugin-sdk.js';
import type { StudioModelOption, ThinkingLevel } from './types.js';

export const AI_STUDIO_WORKER_KEY = 'ai-studio-workbench--studio';
export const EXPECTED_STUDIO_WORKER_VERSION = '1.3.3';
export const AI_STUDIO_NEW_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
export const AI_STUDIO_URL_PREFIX = 'https://aistudio.google.com';
export const AI_STUDIO_TAB_URL_RE = /^https:\/\/aistudio\.google\.com(\/|$|\?)/i;

export interface StudioCheckReadyResult {
  readonly ok: boolean;
  readonly ready: boolean;
  readonly googleEmail: string;
  readonly currentModelId: string;
  readonly tabId: number;
  readonly url: string;
  readonly reason?: string;
}

export interface StudioDiscoverResult {
  readonly currentModelId: string;
  readonly models: StudioModelOption[];
  readonly googleEmail?: string;
  readonly tabId: number;
  readonly url: string;
}

export interface StudioImageAttachment {
  readonly base64: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly stampLabel?: string;
}

interface WorkerSubmitPromptResult {
  readonly ok: boolean;
  readonly previousTurnCount: number;
  readonly attachedImageCount?: number;
  readonly submittedAtMs: number;
  readonly actualThinkingLevel?: string | null;
  readonly thinkingFallbackUsed?: boolean;
}

interface WorkerPollResponseResult {
  readonly generating: boolean;
  readonly hasTurn: boolean;
  readonly responseText: string;
  readonly errorText: string;
  readonly rendered: boolean;
  readonly hasTurnActions: boolean;
  readonly stopActive: boolean;
  readonly visibilityState: string;
  readonly rawOuterText?: string;
  readonly turnContentHtml?: string;
}

export interface StudioWorkerPromptResult {
  readonly ok: boolean;
  readonly text: string;
  readonly error: string;
  readonly elapsedMs: number;
  readonly tabId: number;
  readonly attachedImageCount?: number;
  readonly actualThinkingLevel?: string | null;
  readonly thinkingFallbackUsed?: boolean;
}

/**
 * Detects truncated/mid-stream JSON fragments (such as `{"ca`, `{"categor`, or `{"results":[{"index":1`)
 * that occur when a hidden/occluded Chrome tab throttles Angular's DOM flush mid-stream.
 */
export function isLikelyIncompleteJsonFragment(rawText: string): boolean {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/^code\s+json\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return false;
  const first = cleaned[0];
  if (first !== '{' && first !== '[') return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) return false;
      }
    }
  }
  return inString || depth > 0;
}

async function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function classifyStudioWorkerError(err: unknown): {
  code: PluginErrorCode;
  message: string;
} {
  const msg = err instanceof Error ? err.message : String(err ?? 'AI Studio worker error');
  const rawCode =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').toUpperCase()
      : '';

  if (
    rawCode === 'VERIFICATION_REQUIRED' ||
    msg.includes('VERIFICATION_REQUIRED') ||
    /\/sorry\/index|google\.com\/sorry|recaptcha|\/checkpoint|\/challenge\//i.test(msg)
  ) {
    return {
      code: 'VERIFICATION_REQUIRED',
      message: msg.startsWith('VERIFICATION_REQUIRED:') ? msg : `VERIFICATION_REQUIRED:${msg}`,
    };
  }
  if (
    rawCode === 'LOGIN_REQUIRED' ||
    msg.includes('LOGIN_REQUIRED') ||
    /accounts\.google\.com/i.test(msg)
  ) {
    return {
      code: 'LOGIN_REQUIRED',
      message: msg.startsWith('LOGIN_REQUIRED:') ? msg : `LOGIN_REQUIRED:${msg}`,
    };
  }
  if (rawCode === 'TAB_CLOSED' || /TAB_CLOSED|NO TAB WITH ID/i.test(msg)) {
    return { code: 'TAB_CLOSED', message: msg };
  }
  if (rawCode === 'BROWSER_OFFLINE' || /BROWSER_OFFLINE|PEER_OFFLINE/i.test(msg)) {
    return { code: 'BROWSER_OFFLINE', message: msg };
  }
  if (rawCode === 'CAPABILITY_MISSING' || /CAPABILITY_MISSING/i.test(msg)) {
    return { code: 'CAPABILITY_MISSING', message: msg };
  }
  if (rawCode === 'WORKER_TIMEOUT' || /TIMEOUT|TIMED OUT/i.test(msg)) {
    return { code: 'WORKER_TIMEOUT', message: msg };
  }
  return { code: 'BUSINESS_ERROR', message: msg };
}

function reportWorkerGateError(
  host: PluginHostSdk,
  profileId: string,
  code: PluginErrorCode,
  message: string,
  tabId?: number,
): void {
  if (code !== 'LOGIN_REQUIRED' && code !== 'VERIFICATION_REQUIRED' && code !== 'TAB_CLOSED') {
    return;
  }
  host.services?.reportStatus({
    profileId,
    serviceId: 'ai-studio',
    status: 'error',
    errorCode: code,
    message,
    ...(typeof tabId === 'number' && tabId > 0 ? { tabId } : {}),
  });
}

async function normalizeEnsureFailure(
  host: PluginHostSdk,
  profileId: string,
  err: unknown,
  onManagedTabInvalidated?: (profileId: string) => void,
): Promise<never> {
  const classified = classifyStudioWorkerError(err);
  const errTabId =
    err instanceof PluginTaskError && typeof err.tabId === 'number' && err.tabId > 0
      ? err.tabId
      : undefined;
  if (classified.code === 'TAB_CLOSED') {
    onManagedTabInvalidated?.(profileId);
  }
  if (
    classified.code === 'BUSINESS_ERROR' ||
    classified.code === 'WORKER_TIMEOUT' ||
    classified.code === 'TRANSPORT_ERROR'
  ) {
    const tabs = (await host.browser?.listTabs?.(profileId).catch(() => [])) ?? [];
    const gateTab = tabs.find((t) =>
      /accounts\.google\.com|\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//i.test(t.url),
    );
    if (gateTab) {
      const lower = gateTab.url.toLowerCase();
      if (lower.includes('accounts.google.com')) {
        const msg =
          'LOGIN_REQUIRED: 检测到 Google 登录拦截页，请在该 Chrome 配置文件中登录 Google 账号后重试。';
        reportWorkerGateError(host, profileId, 'LOGIN_REQUIRED', msg, gateTab.tabId);
        throw new PluginTaskError('LOGIN_REQUIRED', msg, { profileId, tabId: gateTab.tabId });
      }
      const msg =
        'VERIFICATION_REQUIRED: 检测到 Google / AI Studio 验证码或异常流量验证，按风控规范立即终止。';
      reportWorkerGateError(host, profileId, 'VERIFICATION_REQUIRED', msg, gateTab.tabId);
      throw new PluginTaskError('VERIFICATION_REQUIRED', msg, {
        profileId,
        tabId: gateTab.tabId,
      });
    }
  }
  let resolvedTabId = errTabId;
  if (classified.code === 'LOGIN_REQUIRED' && resolvedTabId === undefined) {
    const tabs = (await host.browser?.listTabs?.(profileId).catch(() => [])) ?? [];
    const authTab = tabs.find((t) => t.url.toLowerCase().includes('accounts.google.com'));
    if (authTab) resolvedTabId = authTab.tabId;
  }
  reportWorkerGateError(host, profileId, classified.code, classified.message, resolvedTabId);
  throw new PluginTaskError(classified.code, classified.message, {
    profileId,
    ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
    cause: err,
  });
}

export async function ensureStudioWorkerHandle(
  host: PluginHostSdk,
  profileId: string,
  options: {
    readonly signal: AbortSignal;
    readonly managedTabId?: number;
    readonly preferredTabId?: number;
    readonly active?: boolean;
    readonly navigateUrl?: string;
    readonly onManagedTabCreated?: (profileId: string, tabId: number) => void;
    readonly onManagedTabInvalidated?: (profileId: string) => void;
  },
): Promise<PluginTabWorkerHandle> {
  const workers = host.workers;
  if (!workers) {
    throw new PluginTaskError('CAPABILITY_MISSING', 'TabWorker 服务不可用', { profileId });
  }

  let matchedTabId: number | undefined = options.preferredTabId;
  if (matchedTabId === undefined && host.browser?.listTabs) {
    const tabs = await host.browser.listTabs(profileId).catch(() => []);
    const studioTabs = tabs.filter((t) => AI_STUDIO_TAB_URL_RE.test(t.url));
    if (
      options.managedTabId !== undefined &&
      !studioTabs.some((t) => t.tabId === options.managedTabId)
    ) {
      options.onManagedTabInvalidated?.(profileId);
    }
    const matched =
      (options.managedTabId !== undefined
        ? studioTabs.find((t) => t.tabId === options.managedTabId)
        : undefined) ?? studioTabs[0];
    matchedTabId = matched?.tabId;
  }

  try {
    let handle = await workers.ensure({
      profileId,
      workerKey: AI_STUDIO_WORKER_KEY,
      ...(matchedTabId !== undefined
        ? { tabId: matchedTabId }
        : { url: AI_STUDIO_NEW_CHAT_URL, matchUrlPrefix: AI_STUDIO_URL_PREFIX }),
      ...(options.navigateUrl ? { navigateUrl: options.navigateUrl } : {}),
      reuseExisting: true,
      openIfMissing: true,
      active: Boolean(options.active),
      preventDiscard: true,
      loadTimeoutMs: 40_000,
      allowAutoLaunch: false,
      signal: options.signal,
    });
    if (
      !options.navigateUrl &&
      handle.workerVersion &&
      handle.workerVersion !== EXPECTED_STUDIO_WORKER_VERSION
    ) {
      handle = await workers.ensure({
        profileId,
        workerKey: AI_STUDIO_WORKER_KEY,
        tabId: handle.tabId,
        navigateUrl: `${AI_STUDIO_NEW_CHAT_URL}?wb_w=${EXPECTED_STUDIO_WORKER_VERSION}`,
        reuseExisting: true,
        openIfMissing: false,
        active: Boolean(options.active),
        preventDiscard: true,
        loadTimeoutMs: 40_000,
        allowAutoLaunch: false,
        signal: options.signal,
      });
    }
    if (handle.created && handle.tabId > 0) {
      options.onManagedTabCreated?.(profileId, handle.tabId);
    }
    return handle;
  } catch (err) {
    return normalizeEnsureFailure(host, profileId, err, options.onManagedTabInvalidated);
  }
}

async function callStudioWorker<T>(
  host: PluginHostSdk,
  handle: PluginTabWorkerHandle,
  method: string,
  params: unknown,
  timeoutMs: number,
  signal: AbortSignal,
  onManagedTabInvalidated?: (profileId: string) => void,
): Promise<T> {
  try {
    return await handle.call<T>(method, params, { timeoutMs, signal });
  } catch (err) {
    const classified = classifyStudioWorkerError(err);
    if (classified.code === 'TAB_CLOSED') {
      onManagedTabInvalidated?.(handle.profileId);
    }
    reportWorkerGateError(
      host,
      handle.profileId,
      classified.code,
      classified.message,
      handle.tabId,
    );
    throw new PluginTaskError(classified.code, classified.message, {
      profileId: handle.profileId,
      tabId: handle.tabId,
      cause: err,
    });
  }
}

export async function checkStudioReadyViaWorker(
  host: PluginHostSdk,
  profileId: string,
  options: {
    readonly signal: AbortSignal;
    readonly active?: boolean;
    readonly managedTabId?: number;
    readonly onManagedTabCreated?: (profileId: string, tabId: number) => void;
    readonly onManagedTabInvalidated?: (profileId: string) => void;
  },
): Promise<StudioCheckReadyResult> {
  const handle = await ensureStudioWorkerHandle(host, profileId, {
    ...options,
    active: options.active ?? true,
  });
  const res = await callStudioWorker<{
    ok: boolean;
    ready: boolean;
    googleEmail?: string;
    currentModelId?: string;
    url?: string;
    reason?: string;
  }>(
    host,
    handle,
    'checkReady',
    { waitMs: 8_000 },
    20_000,
    options.signal,
    options.onManagedTabInvalidated,
  );
  return {
    ok: Boolean(res.ok),
    ready: Boolean(res.ready),
    googleEmail: typeof res.googleEmail === 'string' ? res.googleEmail : '',
    currentModelId: typeof res.currentModelId === 'string' ? res.currentModelId : '',
    tabId: handle.tabId,
    url: typeof res.url === 'string' && res.url ? res.url : handle.url,
    ...(typeof res.reason === 'string' && res.reason ? { reason: res.reason } : {}),
  };
}

export async function discoverStudioModelsViaWorker(
  host: PluginHostSdk,
  profileId: string,
  options: {
    readonly signal: AbortSignal;
    readonly managedTabId?: number;
    readonly onManagedTabCreated?: (profileId: string, tabId: number) => void;
    readonly onManagedTabInvalidated?: (profileId: string) => void;
  },
): Promise<StudioDiscoverResult> {
  const handle = await ensureStudioWorkerHandle(host, profileId, options);
  const res = await callStudioWorker<{
    currentModelId: string;
    models: StudioModelOption[];
    googleEmail?: string;
  }>(host, handle, 'discoverModels', {}, 35_000, options.signal, options.onManagedTabInvalidated);
  return {
    currentModelId: res.currentModelId,
    models: res.models,
    ...(res.googleEmail ? { googleEmail: res.googleEmail } : {}),
    tabId: handle.tabId,
    url: handle.url,
  };
}

export async function runStudioPromptViaWorker(
  host: PluginHostSdk,
  profileId: string,
  input: {
    readonly prompt: string;
    readonly images?: readonly StudioImageAttachment[];
    readonly modelId: string;
    readonly thinkingLevel: ThinkingLevel;
    readonly temperature?: number;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly managedTabId?: number;
    readonly onManagedTabCreated?: (profileId: string, tabId: number) => void;
    readonly onManagedTabInvalidated?: (profileId: string) => void;
  },
): Promise<StudioWorkerPromptResult> {
  const startedAt = Date.now();
  const hasImages = Boolean(input.images && input.images.length > 0);
  let handle = await ensureStudioWorkerHandle(host, profileId, input);
  const submitArgs = {
    prompt: input.prompt,
    ...(hasImages ? { images: input.images } : {}),
    modelId: input.modelId,
    thinkingLevel: input.thinkingLevel,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    resetChat: true,
  };

  const submitRpcTimeoutMs = hasImages
    ? Math.max(60_000, (input.images?.length ?? 1) * 12_000)
    : 35_000;
  let submitted: WorkerSubmitPromptResult;
  try {
    submitted = await callStudioWorker<WorkerSubmitPromptResult>(
      host,
      handle,
      'submitPrompt',
      submitArgs,
      submitRpcTimeoutMs,
      input.signal,
      input.onManagedTabInvalidated,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('RESET_CHAT_REQUIRED')) {
      throw err;
    }
    handle = await ensureStudioWorkerHandle(host, profileId, {
      ...input,
      navigateUrl: AI_STUDIO_NEW_CHAT_URL,
    });
    submitted = await callStudioWorker<WorkerSubmitPromptResult>(
      host,
      handle,
      'submitPrompt',
      { ...submitArgs, resetChat: false },
      submitRpcTimeoutMs,
      input.signal,
      input.onManagedTabInvalidated,
    );
  }

  let attachedImageCount = submitted.attachedImageCount ?? 0;
  if (hasImages && submitted.attachedImageCount === undefined) {
    // Stale pre-update worker script in an already-open tab; bust URL match so tab-worker-host reloads & re-injects latest worker.
    handle = await ensureStudioWorkerHandle(host, profileId, {
      ...input,
      preferredTabId: handle.tabId,
      navigateUrl: `${AI_STUDIO_NEW_CHAT_URL}?wb_reload=${Date.now()}`,
    });
    submitted = await callStudioWorker<WorkerSubmitPromptResult>(
      host,
      handle,
      'submitPrompt',
      { ...submitArgs, resetChat: false },
      submitRpcTimeoutMs,
      input.signal,
      input.onManagedTabInvalidated,
    );
    if (submitted.attachedImageCount === undefined) {
      return {
        ok: false,
        text: '',
        error:
          'AI_STUDIO_WORKER_OUTDATED: 当前 AI Studio 扩展脚本版本较旧，不支持图片上传，请重载浏览器扩展后重试',
        elapsedMs: Date.now() - startedAt,
        tabId: handle.tabId,
        attachedImageCount: 0,
      };
    }
    attachedImageCount = submitted.attachedImageCount;
  }
  const thinkingMeta = {
    ...(submitted.actualThinkingLevel
      ? { actualThinkingLevel: submitted.actualThinkingLevel }
      : {}),
    ...(submitted.thinkingFallbackUsed ? { thinkingFallbackUsed: true } : {}),
  };
  if (hasImages && attachedImageCount !== (input.images?.length ?? 0)) {
    return {
      ok: false,
      text: '',
      error: `IMAGE_ATTACH_MISMATCH: 预期上传 ${input.images?.length ?? 0} 张图片，实际确认 ${attachedImageCount} 张`,
      elapsedMs: Date.now() - startedAt,
      tabId: handle.tabId,
      attachedImageCount,
      ...thinkingMeta,
    };
  }

  const deadline = Date.now() + input.timeoutMs;
  let lastText = '';
  let stableSince = Date.now();
  let emptyFinishedSince: number | null = null;
  let incompleteJsonSince: number | null = null;
  let nudgedHiddenTab = false;
  let hiddenWakeCount = 0;
  let lastDiag: Record<string, unknown> | null = null;

  const triggerHiddenRenderWake = async (): Promise<void> => {
    if (!host.browser) return;
    hiddenWakeCount += 1;
    await host.browser
      .withSession(
        {
          profileId,
          initialUrl: AI_STUDIO_NEW_CHAT_URL,
          reuseTabId: handle.tabId,
          skipInitialGotoIfReused: true,
          keepTabOpen: true,
          foreground: false,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal: input.signal,
          purpose: 'ai-studio-workbench:wake-hidden-render',
        },
        async (session) => {
          await session.captureScreenshot({ quality: 25 }).catch(() => {});
        },
      )
      .catch(() => {});
  };

  while (Date.now() < deadline && !input.signal.aborted) {
    const snapshot = await callStudioWorker<WorkerPollResponseResult>(
      host,
      handle,
      'pollResponse',
      { previousTurnCount: submitted.previousTurnCount },
      15_000,
      input.signal,
      input.onManagedTabInvalidated,
    );

    lastDiag = {
      hasTurn: snapshot.hasTurn,
      lastTextLen: snapshot.responseText.length,
      lastTextHead: snapshot.responseText.slice(0, 120),
      rendered: snapshot.rendered,
      hasTurnActions: snapshot.hasTurnActions,
      stopActive: snapshot.stopActive,
      generating: snapshot.generating,
      visibilityState: snapshot.visibilityState,
    };

    if (snapshot.errorText) {
      return {
        ok: false,
        text: '',
        error: snapshot.errorText,
        elapsedMs: Date.now() - startedAt,
        tabId: handle.tabId,
        attachedImageCount,
        ...thinkingMeta,
      };
    }

    if (snapshot.responseText !== lastText) {
      lastText = snapshot.responseText;
      stableSince = Date.now();
      incompleteJsonSince = null;
    }

    if (snapshot.hasTurn && lastText.length === 0 && !snapshot.generating && !snapshot.stopActive) {
      if (
        (snapshot.rendered || snapshot.hasTurnActions) &&
        snapshot.visibilityState === 'hidden' &&
        !nudgedHiddenTab
      ) {
        nudgedHiddenTab = true;
        emptyFinishedSince = null;
        handle = await ensureStudioWorkerHandle(host, profileId, {
          ...input,
          preferredTabId: handle.tabId,
          active: true,
        }).catch(() => handle);
        await delayAbortable(350, input.signal);
        continue;
      }
      // Occluded/minimized Chrome windows keep visibilityState='hidden'
      // and throttle/unmount Angular .turn-content paint frames until a paint wake is triggered.
      if (
        (snapshot.rendered || snapshot.hasTurnActions) &&
        snapshot.visibilityState === 'hidden' &&
        nudgedHiddenTab &&
        hiddenWakeCount < 2 &&
        Boolean(host.browser)
      ) {
        emptyFinishedSince = null;
        await triggerHiddenRenderWake();
        await delayAbortable(350, input.signal);
        continue;
      }
      if (emptyFinishedSince === null) {
        emptyFinishedSince = Date.now();
      } else if (Date.now() - emptyFinishedSince >= 6_000) {
        return {
          ok: false,
          text: '',
          error: `AI Studio 回合已渲染但未提取到正文 (${JSON.stringify({
            ...lastDiag,
            rawOuterText: snapshot.rawOuterText ?? '',
            turnContentHtml: snapshot.turnContentHtml ?? '',
          })})`,
          elapsedMs: Date.now() - startedAt,
          tabId: handle.tabId,
          attachedImageCount,
          ...thinkingMeta,
        };
      }
    } else {
      emptyFinishedSince = null;
    }

    const stableMs = Date.now() - stableSince;
    const incompleteJson = lastText.length > 0 && isLikelyIncompleteJsonFragment(lastText);

    if (incompleteJson) {
      // Partial JSON (e.g. `{"ca` / `{"categor`) means streaming or background paint flush is NOT done!
      if (
        !snapshot.stopActive &&
        snapshot.visibilityState === 'hidden' &&
        stableMs >= 1_000 &&
        hiddenWakeCount < 3
      ) {
        if (!nudgedHiddenTab) {
          nudgedHiddenTab = true;
          handle = await ensureStudioWorkerHandle(host, profileId, {
            ...input,
            preferredTabId: handle.tabId,
            active: true,
          }).catch(() => handle);
        }
        await triggerHiddenRenderWake();
        await delayAbortable(450, input.signal);
        continue;
      }
      if (!snapshot.stopActive) {
        if (incompleteJsonSince === null) {
          incompleteJsonSince = Date.now();
        } else if (Date.now() - incompleteJsonSince >= 12_000) {
          return {
            ok: false,
            text: lastText,
            error: `TRUNCATED_RESPONSE: AI Studio 回复截断（仅输出不完整 JSON：${lastText.slice(0, 60)}）`,
            elapsedMs: Date.now() - startedAt,
            tabId: handle.tabId,
            attachedImageCount,
            ...thinkingMeta,
          };
        }
      } else {
        incompleteJsonSince = null;
      }
      await delayAbortable(350, input.signal);
      continue;
    }

    incompleteJsonSince = null;
    if (
      lastText.length > 0 &&
      !snapshot.stopActive &&
      (((!snapshot.generating || snapshot.hasTurnActions) && stableMs >= 1_500) ||
        (snapshot.rendered && stableMs >= 4_500) ||
        stableMs >= 6_000)
    ) {
      return {
        ok: true,
        text: lastText,
        error: '',
        elapsedMs: Date.now() - startedAt,
        tabId: handle.tabId,
        attachedImageCount,
        ...thinkingMeta,
      };
    }

    await delayAbortable(350, input.signal);
  }

  if (input.signal.aborted) {
    throw new PluginTaskError(
      'TRANSPORT_ERROR',
      typeof input.signal.reason === 'string' && input.signal.reason
        ? input.signal.reason
        : 'AI Studio 请求已中止',
      { profileId, tabId: handle.tabId, retryable: false },
    );
  }

  return {
    ok: false,
    text: lastText,
    error: `等待 AI Studio 回复超时（${Math.round(input.timeoutMs / 1000)} 秒）(${JSON.stringify(lastDiag)})`,
    elapsedMs: Date.now() - startedAt,
    tabId: handle.tabId,
    attachedImageCount,
    ...thinkingMeta,
  };
}
