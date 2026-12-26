import {
  asRecord,
  fetchWithoutIntercept,
  isRecord,
  numVal,
  strVal,
  WorkerError,
  type GateStatus,
  type JsonRecord,
} from './_common.js';
import { pruneJsonValue } from './_filters.js';
import { extractIgSsrScriptsFromHtml } from './_ssr.js';

const DEFAULT_IG_APP_ID = '936619743392459';
const IG_SPECIFIC_APP_ID_PATTERNS = [
  /"X-IG-App-ID"\s*:\s*"(\d{8,20})"/i,
  /"ig_app_id"\s*:\s*"(\d{8,20})"/i,
  /"igAppId"\s*:\s*"(\d{8,20})"/,
  /(?:XIGSharedData|PolarisConfig|PolarisWebDeviceId)[\s\S]{0,600}?"appId"\s*:\s*"(\d{8,20})"/,
] as const;
const IG_INLINE_CSRF_RE = /"csrf_token"\s*:\s*"([^"]{8,128})"/;

interface IgGateResult {
  readonly status: GateStatus;
  readonly reason?: string;
}

export function extractIgAppId(): string {
  const scripts = Array.from(document.querySelectorAll('script'));
  for (const el of scripts) {
    const text = el.textContent;
    if (!text) continue;
    for (const re of IG_SPECIFIC_APP_ID_PATTERNS) {
      const m = re.exec(text);
      if (m?.[1]) return m[1];
    }
  }
  return DEFAULT_IG_APP_ID;
}

function readCookieValue(name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`).exec(document.cookie || '');
  if (!m?.[1]) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function extractCsrfToken(): string {
  const fromCookie = readCookieValue('csrftoken');
  if (fromCookie) return fromCookie;
  const scripts = Array.from(document.querySelectorAll('script'));
  for (const el of scripts) {
    const text = el.textContent;
    if (!text || !text.includes('csrf_token')) continue;
    const m = IG_INLINE_CSRF_RE.exec(text);
    if (m?.[1]) return m[1];
  }
  return '';
}

function readIgWwwClaim(): string {
  try {
    return window.sessionStorage?.getItem('www-claim-v2') || '0';
  } catch {
    return '0';
  }
}

function detectIgApiGate(finalUrl: string, parsed: unknown): IgGateResult {
  const lowerUrl = finalUrl.toLowerCase();
  if (
    lowerUrl.includes('/challenge/') ||
    lowerUrl.includes('/accounts/suspended') ||
    lowerUrl.includes('two_factor')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Instagram API 安全验证重定向，按风控规范立即终止（不重试、不绕过）。',
    };
  }
  if (lowerUrl.includes('/accounts/login') || lowerUrl.includes('/accounts/onetap')) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Instagram API 登录重定向，需要人工登录后重试。',
    };
  }

  if (isRecord(parsed)) {
    const msg = strVal(parsed.message).toLowerCase();
    const errType = strVal(parsed.error_type).toLowerCase();
    if (
      msg.includes('challenge_required') ||
      msg.includes('checkpoint_required') ||
      msg.includes('consent_required') ||
      msg.includes('sentry_block') ||
      errType.includes('challenge_required') ||
      errType.includes('checkpoint_required') ||
      isRecord(parsed.challenge) ||
      strVal(parsed.checkpoint_url).trim().length > 0
    ) {
      return {
        status: 'VERIFICATION_REQUIRED',
        reason: `检测到 Instagram API 安全验证 (${strVal(parsed.message) || strVal(parsed.error_type) || 'challenge_required'})，已立即终止（不重试、不绕过）。`,
      };
    }

    if (
      msg === 'login_required' ||
      msg.includes('login_required') ||
      msg.includes('user_has_logged_out') ||
      errType === 'login_required' ||
      errType.includes('login_required')
    ) {
      return {
        status: 'LOGIN_REQUIRED',
        reason: '检测到 Instagram API 登录门禁 (login_required)，需要人工登录后重试。',
      };
    }
  }

  return { status: 'OK' };
}

export async function handleFetchIgProfileApi(rawParams: unknown) {
  const params = asRecord(rawParams);
  const username = strVal(params['username']).trim().replace(/^@+/, '');
  const userId = strVal(params['userId']).trim();
  const endpointRaw = strVal(params['endpoint']).trim();
  const endpoint: 'feed_user' | 'web_profile_info' =
    endpointRaw === 'web_profile_info' ? 'web_profile_info' : 'feed_user';
  const count = Math.max(1, Math.min(36, Math.trunc(numVal(params['count'], 12))));
  const maxId = strVal(params['maxId']).trim();

  if (!username && !userId) {
    throw new WorkerError(
      'INVALID_IG_USERNAME',
      'Missing username or userId for fetchIgProfileApi',
    );
  }

  let apiPath: string;
  if (endpoint === 'web_profile_info') {
    if (!username) {
      throw new WorkerError('INVALID_IG_USERNAME', 'web_profile_info requires username');
    }
    apiPath = `/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
  } else if (userId) {
    apiPath = `/api/v1/feed/user/${encodeURIComponent(userId)}/?count=${count}${
      maxId ? `&max_id=${encodeURIComponent(maxId)}` : ''
    }`;
  } else {
    apiPath = `/api/v1/feed/user/${encodeURIComponent(username)}/username/?count=${count}${
      maxId ? `&max_id=${encodeURIComponent(maxId)}` : ''
    }`;
  }

  const appId = extractIgAppId();
  const csrfToken = extractCsrfToken();
  const hasCsrf = csrfToken.length > 0;
  const headers: Record<string, string> = {
    'x-ig-app-id': appId,
    'x-csrftoken': csrfToken,
    'x-ig-www-claim': readIgWwwClaim(),
    'x-requested-with': 'XMLHttpRequest',
    accept: '*/*',
  };

  const resp = await fetchWithoutIntercept(apiPath, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  const finalUrl = resp.url || new URL(apiPath, window.location.origin).href;
  const rawText = await resp.text();

  let parsed: unknown = null;
  const trimmed = rawText.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      parsed = null;
    }
  }

  const gate = detectIgApiGate(finalUrl, parsed);
  if (gate.status !== 'OK') {
    return {
      ok: false as const,
      status: resp.status,
      url: finalUrl,
      gate,
      fallbackRecommended: false,
      payload: null,
      nextMaxId: null,
      moreAvailable: null,
      userId: null,
      errorCode: gate.status,
      diag: { endpoint, status: resp.status, errorCode: gate.status, hasCsrf, appId },
    };
  }

  const parsedRecord: JsonRecord | null = isRecord(parsed) ? parsed : null;
  const apiStatus = parsedRecord ? strVal(parsedRecord.status).toLowerCase() : '';
  const statusFailed = apiStatus !== '' && apiStatus !== 'ok';
  const rateOrAuthFallback = resp.status === 401 || resp.status === 403 || resp.status === 429;

  if (!resp.ok || !parsedRecord || statusFailed) {
    const errorCode = rateOrAuthFallback
      ? `HTTP_${resp.status}`
      : !resp.ok
        ? `HTTP_${resp.status}`
        : !parsedRecord
          ? 'NON_JSON'
          : 'IG_API_STATUS_FAIL';
    return {
      ok: false as const,
      status: resp.status,
      url: finalUrl,
      gate: { status: 'OK' as const },
      fallbackRecommended: true,
      payload: null,
      nextMaxId: null,
      moreAvailable: null,
      userId: null,
      errorCode,
      diag: { endpoint, status: resp.status, errorCode, hasCsrf, appId },
    };
  }

  const nextMaxId = strVal(parsedRecord.next_max_id).trim() || null;
  const moreAvailable =
    typeof parsedRecord.more_available === 'boolean' ? parsedRecord.more_available : null;
  const resolvedUserId =
    isRecord(parsedRecord.data) && isRecord(parsedRecord.data.user)
      ? strVal(parsedRecord.data.user.id).trim() || null
      : null;

  return {
    ok: true as const,
    status: resp.status,
    url: finalUrl,
    gate: { status: 'OK' as const },
    fallbackRecommended: false,
    payload: pruneJsonValue('instagram', parsedRecord),
    nextMaxId,
    moreAvailable,
    userId: resolvedUserId,
    diag: { endpoint, status: resp.status, hasCsrf, appId },
  };
}

export interface IgDomPostLink {
  readonly shortcode: string;
  readonly path: string;
  readonly url: string;
  readonly isReel: boolean;
  readonly isPinned: boolean;
}

const IG_POST_PATH_RE = /^\/(?:([^/]+)\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i;
const IG_PINNED_SELECTOR =
  'svg[aria-label*="Pinned" i], svg[aria-label*="置顶"], [aria-label*="Pinned" i], [aria-label*="置顶"]';

export function handleReadIgDomPostLinks(rawParams: unknown): {
  readonly links: IgDomPostLink[];
} {
  const params = asRecord(rawParams);
  const targetUser = strVal(params['username']).trim().replace(/^@+/, '').toLowerCase();
  const limit = Math.max(1, Math.min(200, Math.trunc(numVal(params['limit'], 80))));

  const mainRoot = document.querySelector('main');
  const root: ParentNode = mainRoot ?? document;
  const anchors = Array.from(root.querySelectorAll('a[href]'));
  const seen = new Set<string>();
  const links: IgDomPostLink[] = [];

  for (const anchor of anchors) {
    if (links.length >= limit) break;
    if (typeof anchor.closest === 'function') {
      if (anchor.closest('nav, header, footer, [role="dialog"]')) continue;
    }
    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref) continue;

    let pathname = rawHref;
    let absUrl = rawHref;
    try {
      const parsed = new URL(rawHref, window.location.origin);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) continue;
      pathname = parsed.pathname;
      absUrl = parsed.href;
    } catch {
      if (!rawHref.startsWith('/')) continue;
    }

    const m = IG_POST_PATH_RE.exec(pathname);
    if (!m?.[2] || !m[3]) continue;
    const linkUser = (m[1] ?? '').trim().toLowerCase();
    if (targetUser && linkUser && linkUser !== targetUser) continue;

    const kind = m[2].toLowerCase();
    const shortcode = m[3];
    if (seen.has(shortcode)) continue;
    seen.add(shortcode);

    const isReel = kind === 'reel' || kind === 'reels';
    const canonicalPath = isReel ? `/reel/${shortcode}/` : `/p/${shortcode}/`;
    const isPinned =
      typeof anchor.querySelector === 'function' &&
      anchor.querySelector(IG_PINNED_SELECTOR) !== null;

    links.push({
      shortcode,
      path: canonicalPath,
      url: absUrl,
      isReel,
      isPinned,
    });
  }

  return { links };
}

function detectIgHtmlGate(finalUrl: string, htmlHead: string): IgGateResult {
  const urlGate = detectIgApiGate(finalUrl, null);
  if (urlGate.status !== 'OK') return urlGate;

  const lowerHead = htmlHead.toLowerCase();
  if (
    lowerHead.includes("confirm it's you") ||
    lowerHead.includes('confirm your account') ||
    lowerHead.includes('help us confirm it') ||
    lowerHead.includes('we suspended your account') ||
    htmlHead.includes('确认这是你本人') ||
    htmlHead.includes('安全验证')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Instagram 安全验证门禁，按风控规范立即终止（不重试、不绕过）。',
    };
  }
  return { status: 'OK' };
}

export async function handleFetchIgShortcodeSsr(rawParams: unknown) {
  const params = asRecord(rawParams);
  const rawPath = strVal(params['path']).trim();
  if (!rawPath || !IG_POST_PATH_RE.test(rawPath)) {
    throw new WorkerError('INVALID_IG_POST_PATH', `Unsupported Instagram post path: ${rawPath}`);
  }

  const resp = await fetchWithoutIntercept(rawPath, {
    method: 'GET',
    credentials: 'include',
    headers: {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  const finalUrl = resp.url || new URL(rawPath, window.location.origin).href;
  const html = await resp.text();
  const gate = detectIgHtmlGate(finalUrl, html.slice(0, 6000));
  if (gate.status !== 'OK' || !resp.ok) {
    return {
      ok: false as const,
      status: resp.status,
      url: finalUrl,
      gate,
      scripts: [] as string[],
    };
  }

  const scripts = extractIgSsrScriptsFromHtml(html);
  return {
    ok: true as const,
    status: resp.status,
    url: finalUrl,
    gate: { status: 'OK' as const },
    scripts,
  };
}
