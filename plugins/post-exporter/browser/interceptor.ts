import {
  asRecord,
  isFetchInterceptSuppressed,
  numVal,
  parsePlatform,
  pingResult,
  registerPageWorker,
  sleep,
  strVal,
  WorkerError,
  type PostPlatform,
} from './_common.js';
import {
  captureFbTimelineTemplateFromBody,
  handleFetchFbTimelineCursorPage,
  handleReadFbTimelineTemplate,
  type FbGraphqlFeedKind,
  type FbTimelineTemplate,
} from './_fb-graphql.js';
import {
  compactCapturedText,
  matchesInterceptUrl,
  MAX_PACKET_CHARS,
  pruneJsonValue,
} from './_filters.js';
import { checkAuthenticatedLogin, detectPlatformGate } from './_gates.js';
import {
  handleFetchIgProfileApi,
  handleFetchIgShortcodeSsr,
  handleReadIgDomPostLinks,
} from './_ig-api.js';
import { compactYtPlayer, extractAssignedJson, extractPlatformSsrScripts } from './_ssr.js';
import {
  handleYtInnertubeBrowse,
  handleYtInnertubeNext,
  handleYtInnertubePlayer,
  handleYtInnertubeReelWatch,
  handleYtInnertubeResolveUrl,
} from './_yt-innertube.js';

const WORKER_KEY = 'post-exporter--interceptor';
const WORKER_VERSION = '1.0.0';
const MAX_RING_BUFFER = 60;
const MAX_PENDING_RAW_CHARS = 2_000_000;

export interface CapturedPacket {
  readonly seq: number;
  readonly url: string;
  readonly status: number;
  readonly rawText: string;
}

interface PendingRawPacket {
  readonly url: string;
  readonly status: number;
  readonly rawText: string;
}

type InterceptorGateMode = 'pending_gate' | 'allowed' | 'blocked';

interface InterceptorState {
  patched: boolean;
  installed: boolean;
  platform: PostPlatform | null;
  gateMode: InterceptorGateMode;
  generation: number;
  nextSeq: number;
  inFlightRequests: number;
  pendingRaw: PendingRawPacket[];
  buffer: CapturedPacket[];
  fbTimelineTemplate: FbTimelineTemplate | null;
  fbTemplatesByKind: Partial<Record<FbGraphqlFeedKind, FbTimelineTemplate>>;
}

interface WindowWithInterceptorState extends Window {
  __WB_POST_EXPORTER_STATE__?: InterceptorState;
}

function getInterceptorState(): InterceptorState {
  const win = window as WindowWithInterceptorState;
  if (!win.__WB_POST_EXPORTER_STATE__) {
    win.__WB_POST_EXPORTER_STATE__ = {
      patched: false,
      installed: false,
      platform: null,
      gateMode: 'pending_gate',
      generation: 0,
      nextSeq: 0,
      inFlightRequests: 0,
      pendingRaw: [],
      buffer: [],
      fbTimelineTemplate: null,
      fbTemplatesByKind: {},
    };
  }
  return win.__WB_POST_EXPORTER_STATE__;
}

function blockInterceptorState(state: InterceptorState): void {
  state.gateMode = 'blocked';
  state.generation += 1;
  state.pendingRaw.length = 0;
  state.buffer.length = 0;
  state.fbTimelineTemplate = null;
  state.fbTemplatesByKind = {};
}

function resetInterceptorForNewTask(state: InterceptorState, platform: PostPlatform): void {
  state.generation += 1;
  state.platform = platform;
  state.gateMode = 'pending_gate';
  state.pendingRaw.length = 0;
  state.buffer.length = 0;
  state.fbTimelineTemplate = null;
  state.fbTemplatesByKind = {};
}

function recordCapturedFbTemplate(state: InterceptorState, tpl: FbTimelineTemplate | null): void {
  if (!tpl) return;
  const kind: FbGraphqlFeedKind = tpl.kind ?? 'timeline';
  state.fbTemplatesByKind[kind] = tpl;
  if (kind === 'timeline') {
    state.fbTimelineTemplate = tpl;
  }
}

function parseFbFeedKind(raw: unknown): FbGraphqlFeedKind | null {
  return raw === 'timeline' || raw === 'reels' || raw === 'group' ? raw : null;
}

function inferFbFeedKindFromLocation(): FbGraphqlFeedKind {
  const href = window.location?.href || '';
  if (/\/groups\//i.test(href)) return 'group';
  if (/\/reels(?:[/?#]|$)|[?&]sk=reels_tab\b/i.test(href)) return 'reels';
  return 'timeline';
}

function resolveFbTemplateForCall(
  state: InterceptorState,
  rawParams: unknown,
  fallbackKind: FbGraphqlFeedKind,
): FbTimelineTemplate | null {
  const params = asRecord(rawParams);
  const kind = parseFbFeedKind(params['kind']) ?? fallbackKind;
  return state.fbTemplatesByKind[kind] ?? (kind === 'timeline' ? state.fbTimelineTemplate : null);
}

function approveInterceptorState(state: InterceptorState): void {
  state.gateMode = 'allowed';
  if (state.pendingRaw.length === 0) return;
  const pending = state.pendingRaw.splice(0, state.pendingRaw.length);
  for (const item of pending) {
    pushPacket(state, item.url, item.status, item.rawText);
  }
}

function stashOrPushRawPacket(
  state: InterceptorState,
  capturedGen: number,
  url: string,
  status: number,
  rawText: string,
): void {
  if (state.generation !== capturedGen || state.gateMode === 'blocked' || !state.platform) {
    return;
  }
  if (state.gateMode === 'pending_gate') {
    if (!rawText) return;
    const bounded =
      rawText.length > MAX_PENDING_RAW_CHARS ? rawText.slice(0, MAX_PENDING_RAW_CHARS) : rawText;
    state.pendingRaw.push({ url, status, rawText: bounded });
    while (state.pendingRaw.length > MAX_RING_BUFFER) {
      state.pendingRaw.shift();
    }
    return;
  }
  pushPacket(state, url, status, rawText);
}

function pushPacket(state: InterceptorState, url: string, status: number, rawText: string): void {
  const platform = state.platform;
  if (!platform) return;
  const compact = compactCapturedText(platform, rawText, MAX_PACKET_CHARS);
  if (!compact) return;

  state.nextSeq += 1;
  state.buffer.push({
    seq: state.nextSeq,
    url,
    status,
    rawText: compact,
  });
  while (state.buffer.length > MAX_RING_BUFFER) {
    state.buffer.shift();
  }
}

function resolveFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return typeof input.url === 'string' ? input.url : '';
}

function resolveAbsoluteUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl, window.location.href).href;
  } catch {
    return rawUrl;
  }
}

function installNetworkHooks(state: InterceptorState): void {
  if (state.patched) return;
  state.patched = true;

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function wrappedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const reqUrl = resolveAbsoluteUrl(resolveFetchUrl(input));
      if (
        !isFetchInterceptSuppressed() &&
        state.platform === 'facebook' &&
        state.gateMode !== 'blocked' &&
        init?.body !== undefined
      ) {
        const tpl = captureFbTimelineTemplateFromBody(reqUrl, init.body);
        recordCapturedFbTemplate(state, tpl);
      }
      const promise = origFetch.call(this, input, init);
      const activePlatform = state.platform;
      if (
        !isFetchInterceptSuppressed() &&
        activePlatform &&
        state.gateMode !== 'blocked' &&
        matchesInterceptUrl(activePlatform, reqUrl)
      ) {
        const capturedGen = state.generation;
        state.inFlightRequests += 1;
        void promise
          .then(async (resp) => {
            if (state.generation !== capturedGen || state.gateMode === 'blocked') return;
            if (resp.status < 200 || resp.status >= 400) return;
            const currentPlatform = state.platform;
            if (!currentPlatform || !matchesInterceptUrl(currentPlatform, reqUrl)) return;
            const cloned = resp.clone();
            const text = await cloned.text();
            stashOrPushRawPacket(state, capturedGen, resp.url || reqUrl, resp.status, text);
          })
          .catch(() => {
            // Never disturb page fetch lifecycle on clone/read failure
          })
          .finally(() => {
            state.inFlightRequests = Math.max(0, state.inFlightRequests - 1);
          });
      }
      return promise;
    };
  }

  const xhrMeta = new WeakMap<
    XMLHttpRequest,
    { url: string; hooked: boolean; generation: number }
  >();
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function wrappedOpen(
    method: string,
    url: string | URL,
    asyncFlag?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    const absUrl = resolveAbsoluteUrl(typeof url === 'string' ? url : url.href);
    const prev = xhrMeta.get(this);
    xhrMeta.set(this, { url: absUrl, hooked: prev?.hooked ?? false, generation: state.generation });
    if (asyncFlag === undefined) {
      origOpen.call(this, method, url, true);
    } else {
      origOpen.call(this, method, url, asyncFlag, username ?? null, password ?? null);
    }
  };

  XMLHttpRequest.prototype.send = function wrappedSend(
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const meta = xhrMeta.get(this);
    if (
      meta &&
      state.platform === 'facebook' &&
      state.gateMode !== 'blocked' &&
      body !== undefined
    ) {
      const tpl = captureFbTimelineTemplateFromBody(meta.url, body);
      recordCapturedFbTemplate(state, tpl);
    }
    const shouldCapture =
      Boolean(meta) &&
      Boolean(state.platform) &&
      state.gateMode !== 'blocked' &&
      Boolean(meta && state.platform && matchesInterceptUrl(state.platform, meta.url));
    if (meta) {
      meta.generation = shouldCapture ? state.generation : -1;
    }
    let counted = false;
    const releaseInFlight = () => {
      if (!counted) return;
      counted = false;
      state.inFlightRequests = Math.max(0, state.inFlightRequests - 1);
    };
    if (shouldCapture) {
      state.inFlightRequests += 1;
      counted = true;
      this.addEventListener('loadend', releaseInFlight, { once: true });
    }
    if (meta && !meta.hooked) {
      meta.hooked = true;
      this.addEventListener('load', () => {
        const activePlatform = state.platform;
        if (!activePlatform || state.gateMode === 'blocked') return;
        const latestMeta = xhrMeta.get(this);
        if (!latestMeta || latestMeta.generation !== state.generation) return;
        const targetUrl = this.responseURL || latestMeta.url || '';
        if (!matchesInterceptUrl(activePlatform, targetUrl)) return;
        if (this.status < 200 || this.status >= 400) return;
        try {
          let rawText = '';
          if (this.responseType === '' || this.responseType === 'text') {
            rawText = this.responseText;
          } else if (this.responseType === 'json' && this.response !== null) {
            if (state.gateMode === 'pending_gate') {
              return;
            }
            rawText = JSON.stringify(this.response);
          }
          if (rawText) {
            stashOrPushRawPacket(state, latestMeta.generation, targetUrl, this.status, rawText);
          }
        } catch {
          // Ignore unreadable XHR response bodies
        }
      });
    }
    try {
      origSend.call(this, body ?? null);
    } catch (err) {
      releaseInFlight();
      throw err;
    }
  };
}

function handleInstallInterceptor(rawParams: unknown) {
  const params = asRecord(rawParams);
  const platform = parsePlatform(params['platform']);
  const state = getInterceptorState();
  const canPreserveInitialFacebookCapture =
    platform === 'facebook' &&
    !state.installed &&
    state.patched &&
    state.platform === 'facebook' &&
    state.gateMode === 'pending_gate' &&
    state.generation === 0;
  state.installed = true;
  if (!canPreserveInitialFacebookCapture) {
    resetInterceptorForNewTask(state, platform);
  }
  installNetworkHooks(state);
  return {
    ok: true as const,
    platform,
    patched: state.patched,
    bufferedCount: state.buffer.length,
    nextSeq: state.nextSeq,
  };
}

async function handleCheckLogin(rawParams: unknown) {
  const params = asRecord(rawParams);
  const platform = parsePlatform(params['platform']);
  if (params['requireAuthenticated'] === false) {
    const hasEmbeddedPosts =
      platform === 'instagram' ? extractPlatformSsrScripts('instagram').length > 0 : false;
    return detectPlatformGate(platform, hasEmbeddedPosts);
  }
  const rawWaitMs = params['waitMs'];
  const waitMs =
    typeof rawWaitMs === 'number' && Number.isFinite(rawWaitMs)
      ? Math.max(0, Math.min(15_000, rawWaitMs))
      : 3000;
  return checkAuthenticatedLogin(platform, waitMs);
}

function handleReadSsrAndGate(rawParams: unknown) {
  const params = asRecord(rawParams);
  const platform = parsePlatform(params['platform']);
  const includeScripts = params['includeScripts'] !== false;
  const state = getInterceptorState();

  if (platform === 'facebook') {
    const gateCheck = detectPlatformGate('facebook', false);
    if (gateCheck.status !== 'OK') {
      blockInterceptorState(state);
      return {
        url: gateCheck.url,
        title: gateCheck.title,
        gate: {
          status: gateCheck.status,
          ...(gateCheck.reason ? { reason: gateCheck.reason } : {}),
        },
        scripts: [],
      };
    }
    approveInterceptorState(state);
    const scripts = includeScripts ? extractPlatformSsrScripts('facebook') : [];
    return {
      url: gateCheck.url,
      title: gateCheck.title,
      gate: {
        status: gateCheck.status,
        ...(gateCheck.reason ? { reason: gateCheck.reason } : {}),
      },
      scripts,
    };
  }

  const scripts = includeScripts ? extractPlatformSsrScripts(platform) : [];
  const gateCheck = detectPlatformGate(platform, includeScripts ? scripts.length > 0 : true);
  if (gateCheck.status !== 'OK') {
    blockInterceptorState(state);
    return {
      url: gateCheck.url,
      title: gateCheck.title,
      gate: {
        status: gateCheck.status,
        ...(gateCheck.reason ? { reason: gateCheck.reason } : {}),
      },
      scripts: [],
      ...(platform === 'tiktok'
        ? { hasPostGrid: document.querySelector('[data-e2e="user-post-item"]') !== null }
        : {}),
    };
  }
  approveInterceptorState(state);
  return {
    url: gateCheck.url,
    title: gateCheck.title,
    gate: {
      status: gateCheck.status,
      ...(gateCheck.reason ? { reason: gateCheck.reason } : {}),
    },
    scripts,
    ...(platform === 'tiktok'
      ? { hasPostGrid: document.querySelector('[data-e2e="user-post-item"]') !== null }
      : {}),
  };
}

async function handleFetchYtWatchData(rawParams: unknown) {
  const params = asRecord(rawParams);
  const rawPath = strVal(params['path']).trim();
  if (!rawPath || (!rawPath.startsWith('/watch?') && !rawPath.startsWith('/shorts/'))) {
    throw new WorkerError('INVALID_YT_PATH', `Unsupported YouTube watch path: ${rawPath}`);
  }
  const resp = await fetch(rawPath, { credentials: 'include' });
  const finalUrl = resp.url || new URL(rawPath, window.location.origin).href;
  const html = await resp.text();
  const lowerUrl = finalUrl.toLowerCase();
  const headText = html.slice(0, 6000);
  const lowerHead = headText.toLowerCase();
  let gateStatus: 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED' = 'OK';
  let gateReason: string | undefined;
  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerHead.includes('unusual traffic from your computer') ||
    lowerHead.includes("confirm you're not a bot") ||
    lowerHead.includes('confirm you’re not a bot') ||
    headText.includes('确认您不是机器人') ||
    headText.includes('异常流量')
  ) {
    gateStatus = 'VERIFICATION_REQUIRED';
    gateReason = '检测到 YouTube / Google 反机器人验证门禁，已立即终止。';
  } else if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin')
  ) {
    gateStatus = 'LOGIN_REQUIRED';
    gateReason = '检测到 Google 登录拦截页，需要人工登录后重试。';
  }
  if (!resp.ok || gateStatus !== 'OK') {
    return {
      ok: resp.ok,
      status: resp.status,
      url: finalUrl,
      gate: { status: gateStatus, ...(gateReason ? { reason: gateReason } : {}) },
      ytPlayer: null,
      ytInitialData: null,
    };
  }
  const rawPlayer =
    extractAssignedJson(html, 'var ytInitialPlayerResponse =') ??
    extractAssignedJson(html, 'ytInitialPlayerResponse =');
  const rawInitial =
    extractAssignedJson(html, 'var ytInitialData =') ??
    extractAssignedJson(html, 'ytInitialData =');
  return {
    ok: true,
    status: resp.status,
    url: finalUrl,
    gate: { status: 'OK' as const },
    ytPlayer: rawPlayer !== null ? compactYtPlayer(rawPlayer) : null,
    ytInitialData: rawInitial !== null ? pruneJsonValue('youtube', rawInitial) : null,
  };
}

async function handleScrollStep(rawParams: unknown) {
  const params = asRecord(rawParams);
  const deltaY = numVal(params['deltaY'], 900);
  const nudgeBounce = params['nudgeBounce'] === true;
  if (nudgeBounce) {
    window.scrollBy(0, -220);
    await sleep(180);
    window.scrollBy(0, Math.max(400, deltaY));
  } else {
    // Use instant scroll so Chrome does not throttle/ignore smooth-scroll animations on active:false background tabs
    window.scrollBy(0, deltaY);
  }
  const docEl = document.documentElement;
  const scrollHeight = docEl ? docEl.scrollHeight : document.body ? document.body.scrollHeight : 0;
  const viewportHeight =
    window.innerHeight ||
    (docEl ? docEl.clientHeight : 0) ||
    (document.body ? document.body.clientHeight : 0);
  return {
    scrollY: window.scrollY,
    scrollHeight,
    viewportHeight,
    inFlightRequests: getInterceptorState().inFlightRequests,
  };
}

async function handleScrollAndDrainStep(rawParams: unknown) {
  const params = asRecord(rawParams);
  const scroll = await handleScrollStep(params);
  const ssrAndGate = handleReadSsrAndGate({
    platform: params['platform'],
    includeScripts: params['includeScripts'] === true,
  });
  const drained = handleDrainPackets({
    cursor: params['cursor'],
  });
  return {
    scroll,
    ssrAndGate,
    drained,
  };
}

function handleDrainPackets(rawParams: unknown) {
  const params = asRecord(rawParams);
  const cursor = Math.max(0, Math.trunc(numVal(params['cursor'], 0)));
  const state = getInterceptorState();
  if (state.gateMode !== 'allowed') {
    return {
      packets: [],
      nextCursor: Math.max(cursor, state.nextSeq),
    };
  }
  const packets: CapturedPacket[] = [];
  for (const pkt of state.buffer) {
    if (pkt.seq > cursor) {
      packets.push(pkt);
    }
  }
  const lastPacket = packets[packets.length - 1];
  const nextCursor = lastPacket ? lastPacket.seq : Math.max(cursor, state.nextSeq);
  // Release drained references immediately to minimize page memory footprint
  state.buffer.length = 0;
  return {
    packets,
    nextCursor,
  };
}

async function call(method: string, params?: unknown): Promise<unknown> {
  const methodName = strVal(method).trim();
  switch (methodName) {
    case 'ping':
      return pingResult();
    case 'checkLogin':
      return handleCheckLogin(params);
    case 'installInterceptor':
      return handleInstallInterceptor(params);
    case 'readSsrAndGate':
      return handleReadSsrAndGate(params);
    case 'scrollStep':
      return handleScrollStep(params);
    case 'drainPackets':
      return handleDrainPackets(params);
    case 'scrollAndDrainStep':
      return handleScrollAndDrainStep(params);
    case 'readFbTimelineTemplate':
      return handleReadFbTimelineTemplate(
        resolveFbTemplateForCall(getInterceptorState(), params, 'timeline'),
      );
    case 'fetchFbTimelineCursorPage':
      return handleFetchFbTimelineCursorPage({
        template: resolveFbTemplateForCall(getInterceptorState(), params, 'timeline'),
        rawParams: params,
      });
    case 'readFbGraphqlTemplate':
      return handleReadFbTimelineTemplate(
        resolveFbTemplateForCall(getInterceptorState(), params, inferFbFeedKindFromLocation()),
      );
    case 'fetchFbGraphqlCursorPage':
      return handleFetchFbTimelineCursorPage({
        template: resolveFbTemplateForCall(
          getInterceptorState(),
          params,
          inferFbFeedKindFromLocation(),
        ),
        rawParams: params,
      });
    case 'fetchYtWatchData':
      return handleFetchYtWatchData(params);
    case 'ytInnertubeResolveUrl':
      return handleYtInnertubeResolveUrl(params);
    case 'ytInnertubeBrowse':
      return handleYtInnertubeBrowse(params);
    case 'ytInnertubePlayer':
      return handleYtInnertubePlayer(params);
    case 'ytInnertubeNext':
      return handleYtInnertubeNext(params);
    case 'ytInnertubeReelWatch':
      return handleYtInnertubeReelWatch(params);
    case 'fetchIgProfileApi':
      return handleFetchIgProfileApi(params);
    case 'readIgDomPostLinks':
      return handleReadIgDomPostLinks(params);
    case 'fetchIgShortcodeSsr':
      return handleFetchIgShortcodeSsr(params);
    default:
      throw new WorkerError('UNKNOWN_METHOD', `Unsupported worker method: ${methodName}`);
  }
}

function inferPlatformFromHostname(hostname: string): PostPlatform | null {
  const host = hostname.toLowerCase();
  if (host === 'facebook.com' || host.endsWith('.facebook.com') || host.endsWith('.fb.com')) {
    return 'facebook';
  }
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    return 'instagram';
  }
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    return 'tiktok';
  }
  if (
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be' ||
    host.endsWith('.youtu.be')
  ) {
    return 'youtube';
  }
  return null;
}

registerPageWorker(WORKER_KEY, WORKER_VERSION, call);

const initialPlatform = inferPlatformFromHostname(window.location.hostname || '');
if (initialPlatform) {
  const state = getInterceptorState();
  if (!state.platform) {
    state.platform = initialPlatform;
  }
  installNetworkHooks(state);
}
