import {
  asRecord,
  fetchWithoutIntercept,
  isRecord,
  strVal,
  WorkerError,
  type GateStatus,
  type JsonRecord,
} from './_common.js';
import {
  compactCapturedText,
  extractYtBrowseContinuationTokenBrowser,
  MAX_PACKET_CHARS,
  pruneYtNextPayload,
  pruneYtReelWatchPayload,
} from './_filters.js';
import { detectPlatformGate } from './_gates.js';
import { compactYtPlayer } from './_ssr.js';

interface WindowWithYtCfg extends Window {
  ytcfg?: {
    get?: (key: string) => unknown;
    data_?: JsonRecord;
  };
}

interface YtInnertubeConfig {
  readonly apiKey: string;
  readonly context: JsonRecord;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly visitorData: string;
}

interface YtGateResult {
  readonly status: GateStatus;
  readonly reason?: string;
}

function readYtCfgField(ytcfg: NonNullable<WindowWithYtCfg['ytcfg']>, key: string): unknown {
  if (typeof ytcfg.get === 'function') {
    const val = ytcfg.get(key);
    if (val !== undefined) return val;
  }
  if (isRecord(ytcfg.data_)) {
    return ytcfg.data_[key];
  }
  return undefined;
}

function readYtInnertubeConfig(): YtInnertubeConfig | null {
  const ytcfg = (window as WindowWithYtCfg).ytcfg;
  if (!ytcfg) return null;
  const apiKey = strVal(readYtCfgField(ytcfg, 'INNERTUBE_API_KEY')).trim();
  const context = readYtCfgField(ytcfg, 'INNERTUBE_CONTEXT');
  if (!apiKey || !isRecord(context)) return null;

  const rawClientName = readYtCfgField(ytcfg, 'INNERTUBE_CLIENT_NAME');
  const clientName =
    typeof rawClientName === 'number' || typeof rawClientName === 'string'
      ? String(rawClientName)
      : '1';
  const clientVersion = strVal(readYtCfgField(ytcfg, 'INNERTUBE_CLIENT_VERSION')).trim();
  const visitorData = strVal(readYtCfgField(ytcfg, 'VISITOR_DATA')).trim();
  return { apiKey, context, clientName, clientVersion, visitorData };
}

function detectYtApiGate(finalUrl: string, rawText: string, parsed: unknown): YtGateResult {
  const lowerUrl = finalUrl.toLowerCase();
  const head = rawText.slice(0, 6000);
  const lowerHead = head.toLowerCase();

  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerHead.includes('unusual traffic from your computer') ||
    lowerHead.includes("confirm you're not a bot") ||
    lowerHead.includes('confirm you’re not a bot') ||
    head.includes('确认您不是机器人') ||
    head.includes('异常流量')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 YouTube / Google 反机器人验证门禁，已立即终止（不绕过）。',
    };
  }

  if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin')
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Google 登录拦截页，需要人工登录后重试。',
    };
  }

  if (isRecord(parsed)) {
    const playability = isRecord(parsed.playabilityStatus)
      ? parsed.playabilityStatus
      : isRecord(parsed.playerResponse) && isRecord(parsed.playerResponse.playabilityStatus)
        ? parsed.playerResponse.playabilityStatus
        : null;
    if (playability) {
      const psStatus = strVal(playability.status).toUpperCase();
      const psReason = strVal(playability.reason);
      const errScreenText = isRecord(playability.errorScreen)
        ? JSON.stringify(playability.errorScreen).slice(0, 1200)
        : '';
      const combined = `${psReason}\n${errScreenText}`;
      const lowerCombined = combined.toLowerCase();
      if (
        (psStatus === 'LOGIN_REQUIRED' || psStatus === 'UNPLAYABLE' || psStatus === 'ERROR') &&
        (lowerCombined.includes("confirm you're not a bot") ||
          lowerCombined.includes('confirm you’re not a bot') ||
          lowerCombined.includes('sign in to confirm you') ||
          combined.includes('确认您不是机器人') ||
          combined.includes('异常流量'))
      ) {
        return {
          status: 'VERIFICATION_REQUIRED',
          reason: '检测到 YouTube Innertube 反机器人验证门禁，已立即终止（不绕过）。',
        };
      }
    }
  }

  return { status: 'OK' };
}

async function postYtInnertube(
  endpointPath: string,
  bodyFields: JsonRecord,
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateResult;
  readonly parsed: JsonRecord | null;
  readonly errorCode?: string;
}> {
  const cfg = readYtInnertubeConfig();
  if (!cfg) {
    const pageGate = detectPlatformGate('youtube', true);
    return {
      ok: false,
      status: 0,
      gate: {
        status: pageGate.status,
        ...(pageGate.reason ? { reason: pageGate.reason } : {}),
      },
      parsed: null,
      errorCode: 'YTCFG_UNAVAILABLE',
    };
  }

  const reqUrl = `${endpointPath}?key=${encodeURIComponent(cfg.apiKey)}&prettyPrint=false`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: '*/*',
    'x-youtube-client-name': cfg.clientName,
  };
  if (cfg.clientVersion) {
    headers['x-youtube-client-version'] = cfg.clientVersion;
  }
  if (cfg.visitorData) {
    headers['x-goog-visitor-id'] = cfg.visitorData;
  }

  const resp = await fetchWithoutIntercept(reqUrl, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      context: cfg.context,
      ...bodyFields,
    }),
  });
  const finalUrl = resp.url || new URL(reqUrl, window.location.origin).href;
  const rawText = await resp.text();
  let parsed: unknown = null;
  if (rawText.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      parsed = null;
    }
  }

  const gate = detectYtApiGate(finalUrl, rawText, parsed);
  if (gate.status !== 'OK') {
    return {
      ok: false,
      status: resp.status,
      gate,
      parsed: null,
      errorCode: gate.status,
    };
  }

  if (!resp.ok || !isRecord(parsed)) {
    return {
      ok: false,
      status: resp.status,
      gate: { status: 'OK' },
      parsed: null,
      errorCode: !resp.ok ? `HTTP_${resp.status}` : 'INVALID_JSON',
    };
  }

  return {
    ok: true,
    status: resp.status,
    gate: { status: 'OK' },
    parsed,
  };
}

export async function handleYtInnertubeResolveUrl(rawParams: unknown) {
  const params = asRecord(rawParams);
  const url = strVal(params['url']).trim();
  if (!url) {
    throw new WorkerError('INVALID_YT_URL', 'Missing url for ytInnertubeResolveUrl');
  }
  const res = await postYtInnertube('/youtubei/v1/navigation/resolve_url', { url });
  if (!res.ok || !res.parsed) {
    return {
      ok: false as const,
      status: res.status,
      gate: res.gate,
      browseId: null,
      params: null,
      canonicalBaseUrl: null,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    };
  }
  const endpoint = isRecord(res.parsed.endpoint)
    ? res.parsed.endpoint
    : isRecord(res.parsed.command)
      ? res.parsed.command
      : null;
  const browseEndpoint =
    endpoint && isRecord(endpoint.browseEndpoint) ? endpoint.browseEndpoint : null;
  const browseId = browseEndpoint ? strVal(browseEndpoint.browseId).trim() || null : null;
  const browseParams = browseEndpoint ? strVal(browseEndpoint.params).trim() || null : null;
  const canonicalBaseUrl = browseEndpoint
    ? strVal(browseEndpoint.canonicalBaseUrl).trim() || null
    : null;
  return {
    ok: browseId !== null,
    status: res.status,
    gate: res.gate,
    browseId,
    params: browseParams,
    canonicalBaseUrl,
    ...(browseId === null ? { errorCode: 'BROWSE_ENDPOINT_MISSING' } : {}),
  };
}

export async function handleYtInnertubeBrowse(rawParams: unknown) {
  const params = asRecord(rawParams);
  const continuation = strVal(params['continuation']).trim();
  const browseId = strVal(params['browseId']).trim();
  const browseParams = strVal(params['params']).trim();
  if (!continuation && !browseId) {
    throw new WorkerError('INVALID_YT_BROWSE', 'Missing browseId or continuation');
  }

  const body: JsonRecord = continuation
    ? { continuation }
    : { browseId, ...(browseParams ? { params: browseParams } : {}) };
  const res = await postYtInnertube('/youtubei/v1/browse', body);
  if (!res.ok || !res.parsed) {
    return {
      ok: false as const,
      status: res.status,
      gate: res.gate,
      payload: null,
      continuationToken: null,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    };
  }

  const continuationToken = extractYtBrowseContinuationTokenBrowser(res.parsed);
  const compactText = compactCapturedText('youtube', JSON.stringify(res.parsed), MAX_PACKET_CHARS);
  let payload: unknown = null;
  if (compactText) {
    try {
      payload = JSON.parse(compactText) as unknown;
    } catch {
      payload = null;
    }
  }
  return {
    ok: payload !== null,
    status: res.status,
    gate: res.gate,
    payload,
    continuationToken,
    ...(payload === null ? { errorCode: 'BROWSE_PAYLOAD_EMPTY' } : {}),
  };
}

export async function handleYtInnertubePlayer(rawParams: unknown) {
  const params = asRecord(rawParams);
  const videoId = strVal(params['videoId']).trim();
  if (!videoId) {
    throw new WorkerError('INVALID_YT_VIDEO_ID', 'Missing videoId for ytInnertubePlayer');
  }
  const res = await postYtInnertube('/youtubei/v1/player', {
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  });
  if (!res.ok || !res.parsed) {
    return {
      ok: false as const,
      status: res.status,
      gate: res.gate,
      ytPlayer: null,
      hasCaptions: false,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    };
  }
  const ytPlayer = compactYtPlayer(res.parsed);
  const hasCaptions = isRecord(ytPlayer) && ytPlayer.hasCaptions === true;
  return {
    ok: ytPlayer !== null,
    status: res.status,
    gate: res.gate,
    ytPlayer,
    hasCaptions,
  };
}

export async function handleYtInnertubeNext(rawParams: unknown) {
  const params = asRecord(rawParams);
  const videoId = strVal(params['videoId']).trim();
  if (!videoId) {
    throw new WorkerError('INVALID_YT_VIDEO_ID', 'Missing videoId for ytInnertubeNext');
  }
  const res = await postYtInnertube('/youtubei/v1/next', { videoId });
  if (!res.ok || !res.parsed) {
    return {
      ok: false as const,
      status: res.status,
      gate: res.gate,
      payload: null,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    };
  }
  return {
    ok: true as const,
    status: res.status,
    gate: res.gate,
    payload: pruneYtNextPayload(res.parsed),
  };
}

export async function handleYtInnertubeReelWatch(rawParams: unknown) {
  const params = asRecord(rawParams);
  const videoId = strVal(params['videoId']).trim();
  if (!videoId) {
    throw new WorkerError('INVALID_YT_VIDEO_ID', 'Missing videoId for ytInnertubeReelWatch');
  }
  const disablePlayerResponse = params['disablePlayerResponse'] === true;
  const res = await postYtInnertube('/youtubei/v1/reel/reel_item_watch', {
    playerRequest: { videoId },
    disablePlayerResponse,
  });
  if (!res.ok || !res.parsed) {
    return {
      ok: false as const,
      status: res.status,
      gate: res.gate,
      ytPlayer: null,
      payload: null,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    };
  }
  const ytPlayer =
    !disablePlayerResponse && isRecord(res.parsed.playerResponse)
      ? compactYtPlayer(res.parsed.playerResponse)
      : null;
  return {
    ok: true as const,
    status: res.status,
    gate: res.gate,
    ytPlayer,
    payload: pruneYtReelWatchPayload(res.parsed),
  };
}
