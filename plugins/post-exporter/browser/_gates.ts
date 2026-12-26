import { classifyFacebookGate } from '../shared/fb-gate-rules.js';
import { sleep, type GateStatus, type PostPlatform } from './_common.js';

export interface GateCheckResult {
  readonly ok: boolean;
  readonly status: GateStatus;
  readonly reason?: string;
  readonly url: string;
  readonly title: string;
}

export interface GateSummary {
  readonly status: GateStatus;
  readonly reason?: string;
}

const SKIP_GATE_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'PATH',
  'FOOTER',
]);
const STRIP_LEGAL_FOOTER_RE =
  /(?:this\s+site\s+is\s+)?protected\s+by\s+recaptcha[\s\S]{0,160}?(?:privacy|terms|隐私|条款)|recaptcha\s*(?:·|-|\|)?\s*privacy\s*(?:·|-|\|)?\s*terms|google\s+privacy\s+policy\s*(?:&|and)\s*terms\s+of\s+service/gi;

function isElementHiddenForGate(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (SKIP_GATE_TAGS.has(cur.tagName)) return true;
    if (cur.hasAttribute('hidden')) return true;
    if (cur.getAttribute('aria-hidden') === 'true') return true;
    if (cur.getAttribute('role') === 'contentinfo') return true;
    if (typeof HTMLElement !== 'undefined' && cur instanceof HTMLElement) {
      if (cur.style.display === 'none') return true;
      if (cur.style.visibility === 'hidden' || cur.style.visibility === 'collapse') return true;
      if (cur.style.opacity === '0') return true;
    }
    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(cur);
      if (style.display === 'none') return true;
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
      if (style.opacity === '0') return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function hasVisibleSelector(selector: string): boolean {
  const nodes = document.querySelectorAll(selector);
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node && !isElementHiddenForGate(node)) return true;
  }
  return false;
}

function readBodyTextSample(maxChars = 4000): string {
  const root = document.body;
  if (!root) return '';
  let raw = '';
  if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const chunks: string[] = [];
    let collectedLen = 0;
    const hardCap = Math.max(maxChars * 2, 8000);
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentElement;
      if (parent && !isElementHiddenForGate(parent)) {
        const chunk = (node.textContent || '').trim();
        if (chunk) {
          chunks.push(chunk);
          collectedLen += chunk.length + 1;
          if (collectedLen >= hardCap) break;
        }
      }
      node = walker.nextNode();
    }
    raw = chunks.join(' ');
  } else {
    raw = root.innerText || root.textContent || '';
  }
  return raw.replace(STRIP_LEGAL_FOOTER_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function detectFacebookGate(url: string, title: string, bodyText: string): GateSummary {
  const hasLoginForm =
    hasVisibleSelector('form input[name="email"], input#email') &&
    hasVisibleSelector('form input[name="pass"], input#pass');
  const hasLoginDialog = hasVisibleSelector(
    '[role="dialog"] input[name="email"], [role="dialog"] input#email, [role="dialog"] input[name="pass"], [role="dialog"] input#pass, [aria-modal="true"] input[name="email"], [aria-modal="true"] input[name="pass"]',
  );
  const hasFeedContent = document.querySelector('[role="feed"], [data-pagelet*="Feed"]') !== null;

  const decision = classifyFacebookGate({
    url,
    title,
    bodyText,
    dom: { hasLoginForm, hasLoginDialog, hasFeedContent },
  });
  return {
    status: decision.status,
    ...(decision.reason ? { reason: decision.reason } : {}),
  };
}

function detectInstagramGate(
  url: string,
  title: string,
  bodyText: string,
  hasEmbeddedPosts: boolean,
): GateSummary {
  const lowerUrl = url.toLowerCase();
  const combined = `${title}\n${bodyText}`;
  const lowerCombined = combined.toLowerCase();

  if (
    lowerUrl.includes('/challenge/') ||
    lowerUrl.includes('/accounts/suspended') ||
    lowerUrl.includes('two_factor') ||
    lowerCombined.includes('g-recaptcha') ||
    lowerCombined.includes('recaptcha') ||
    lowerCombined.includes("confirm it's you") ||
    lowerCombined.includes('confirm your account') ||
    lowerCombined.includes('help us confirm it') ||
    lowerCombined.includes('we suspended your account') ||
    combined.includes('安全验证') ||
    combined.includes('确认这是你本人') ||
    combined.includes('验证码')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Instagram 安全检查 / 账号确认 / 验证码门禁，按风控规范立即终止。',
    };
  }

  const isLoginUrl = lowerUrl.includes('/accounts/login') || lowerUrl.includes('/accounts/onetap');
  const hasBlockingLoginText =
    lowerCombined.includes('log in to see photos and videos') ||
    lowerCombined.includes('sign up to see photos and videos') ||
    combined.includes('登录即可查看') ||
    combined.includes('登录 Instagram');
  const hasLoginForm =
    hasVisibleSelector('input[name="username"]') && hasVisibleSelector('input[name="password"]');

  if (isLoginUrl || hasLoginForm || (!hasEmbeddedPosts && hasBlockingLoginText)) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Instagram 登录拦截墙，需要人工登录该配置文件后重试。',
    };
  }

  return { status: 'OK' };
}

function detectTikTokGate(url: string, title: string, bodyText: string): GateSummary {
  const lowerUrl = url.toLowerCase();
  const combined = `${title}\n${bodyText}`;
  const lowerCombined = combined.toLowerCase();

  const hasCaptchaElement = hasVisibleSelector(
    '#captcha-verify-image, .captcha-verify-container, [id*="secsdk"], iframe[src*="captcha"]',
  );

  const hasUniversal = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__') !== null;
  const hasSigi = document.getElementById('SIGI_STATE') !== null;
  const scriptIds = Array.from(document.querySelectorAll('script'))
    .map((el) => el.id)
    .filter(Boolean);
  const onlySlardarShell =
    document.readyState === 'complete' &&
    !hasUniversal &&
    !hasSigi &&
    bodyText.trim().length < 40 &&
    (scriptIds.length === 0 || (scriptIds.length <= 2 && scriptIds.includes('slardar-config')));

  if (
    hasCaptchaElement ||
    onlySlardarShell ||
    lowerUrl.includes('/verify') ||
    lowerUrl.includes('captcha') ||
    lowerUrl.includes('secsdk') ||
    lowerCombined.includes('verify to continue') ||
    lowerCombined.includes('drag the slider') ||
    lowerCombined.includes('slide to complete') ||
    combined.includes('验证以继续') ||
    combined.includes('拖动滑块') ||
    combined.includes('安全验证') ||
    combined.includes('请完成验证')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 TikTok 滑块 / SlardarWAF 反爬验证门禁，按风控规范立即终止（不绕过）。',
    };
  }

  const isLoginUrl = lowerUrl.includes('/login');
  const hasBlockingLoginText =
    lowerCombined.includes('log in to tiktok') && lowerCombined.includes('manage your account');
  if (isLoginUrl || hasBlockingLoginText) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 TikTok 登录拦截页，需要人工登录该配置文件后重试。',
    };
  }

  return { status: 'OK' };
}

function detectYouTubeGate(url: string, title: string, bodyText: string): GateSummary {
  const lowerUrl = url.toLowerCase();
  const combined = `${title}\n${bodyText}`;
  const lowerCombined = combined.toLowerCase();

  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerCombined.includes('g-recaptcha') ||
    lowerCombined.includes('recaptcha') ||
    lowerCombined.includes('unusual traffic from your computer') ||
    lowerCombined.includes("confirm you're not a bot") ||
    lowerCombined.includes('confirm you’re not a bot') ||
    lowerCombined.includes('sign in to confirm you’re not a bot') ||
    lowerCombined.includes("sign in to confirm you're not a bot") ||
    combined.includes('确认您不是机器人') ||
    combined.includes('异常流量')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 YouTube / Google 反机器人验证或验证码门禁，按风控规范立即终止。',
    };
  }

  if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin') ||
    (lowerUrl.includes('accounts.google.com') &&
      /^(?:Sign in|登录)(?:\s*[-–—|]|$)/i.test(title.trim()))
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Google 登录拦截页，需要人工登录该配置文件后重试。',
    };
  }

  return { status: 'OK' };
}

export function detectPlatformGate(
  platform: PostPlatform,
  hasEmbeddedPosts = false,
): GateCheckResult {
  const url = window.location.href;
  const title = document.title || '';
  const bodyText = readBodyTextSample(4000);

  let summary: GateSummary;
  switch (platform) {
    case 'facebook':
      summary = detectFacebookGate(url, title, bodyText);
      break;
    case 'instagram':
      summary = detectInstagramGate(url, title, bodyText, hasEmbeddedPosts);
      break;
    case 'tiktok':
      summary = detectTikTokGate(url, title, bodyText);
      break;
    case 'youtube':
      summary = detectYouTubeGate(url, title, bodyText);
      break;
  }

  return {
    ok: summary.status === 'OK',
    status: summary.status,
    ...(summary.reason ? { reason: summary.reason } : {}),
    url,
    title,
  };
}

interface WindowWithYtCfg extends Window {
  ytcfg?: {
    get?: (key: string) => unknown;
  };
}

const FB_C_USER_COOKIE_RE = /(?:^|;\s*)c_user=(?!0+(?:;|$))\d{5,}/;
const FB_SCRIPT_USER_ID_RE = /"(?:USER_ID|ACCOUNT_ID)"\s*:\s*"(?!0+")\d{5,}"/;
const FB_LOGGED_IN_NAV_SELECTOR = [
  '[aria-label*="个人主页" i]',
  '[aria-label*="Your profile" i]',
  '[aria-label*="Account" i]',
  '[aria-label*="账号" i]',
  '[role="navigation"] a[href*="/me"]',
].join(', ');

const IG_DS_USER_ID_COOKIE_RE = /(?:^|;\s*)ds_user_id=(?!0+(?:;|$))\d+/;
const IG_LOGGED_IN_NAV_SELECTOR = [
  'a[href*="/direct/inbox"]',
  'a[href*="/accounts/edit"]',
  'svg[aria-label="New post"]',
  'svg[aria-label="新帖子"]',
  'svg[aria-label="Notifications"]',
  'svg[aria-label="通知"]',
  '[aria-label="New post"]',
  '[aria-label="新帖子"]',
  '[aria-label="Notifications"]',
  '[aria-label="通知"]',
].join(', ');
const IG_VIEWER_ID_RE = /"viewerId"\s*:\s*"(?!0+"|null"|undefined")[^"]+"/;
const IG_POLARIS_VIEWER_RE =
  /PolarisViewer[^}]*?"(?:id|pk|user_id|viewerId|username)"\s*:\s*"(?!0+"|null"|undefined")[^"]+"/;

const YT_SERVICE_LOGIN_SELECTOR =
  'a[href*="accounts.google.com/ServiceLogin"], ytd-button-renderer a[href*="ServiceLogin"]';

const TT_LOGIN_BTN_SELECTOR =
  '#header-login-button, [data-e2e="top-login-button"], [data-e2e="login-button"]';
const TT_LOGGED_IN_NAV_SELECTOR =
  '[data-e2e="profile-icon"], [data-e2e="nav-profile"], [data-e2e="inbox-icon"]';

function hasFbLoginInputsPresent(): boolean {
  return (
    hasVisibleSelector('input[name="email"], input#email') &&
    hasVisibleSelector('input[name="pass"], input#pass')
  );
}

function hasNonZeroFbScriptUserId(): boolean {
  const scripts = Array.from(document.querySelectorAll('script'));
  for (const el of scripts) {
    const text = el.textContent;
    if (!text) continue;
    if (FB_SCRIPT_USER_ID_RE.test(text)) return true;
  }
  return false;
}

function hasNonEmptyIgInlineViewer(): boolean {
  const scripts = Array.from(document.querySelectorAll('script'));
  for (const el of scripts) {
    const text = el.textContent;
    if (!text) continue;
    if (IG_VIEWER_ID_RE.test(text) || IG_POLARIS_VIEWER_RE.test(text)) return true;
  }
  return false;
}

function isNonEmptyTikTokUserRecord(node: unknown): boolean {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return false;
  const rec = node as Record<string, unknown>;
  const uid = typeof rec['uid'] === 'string' ? rec['uid'].trim() : '';
  const uniqueId = typeof rec['uniqueId'] === 'string' ? rec['uniqueId'].trim() : '';
  return (uid.length > 0 && uid !== '0') || uniqueId.length > 0;
}

function hasNonEmptyTikTokViewerInScripts(): boolean {
  const universalRaw = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
  if (universalRaw && universalRaw.trim().length > 2) {
    try {
      const parsed = JSON.parse(universalRaw) as Record<string, unknown>;
      const defaultScope = parsed['__DEFAULT_SCOPE__'];
      const scopeRec =
        typeof defaultScope === 'object' && defaultScope !== null && !Array.isArray(defaultScope)
          ? (defaultScope as Record<string, unknown>)
          : undefined;
      const appCtx = (scopeRec?.['webapp.app-context'] ?? parsed['webapp.app-context']) as
        Record<string, unknown> | undefined;
      if (
        isNonEmptyTikTokUserRecord(appCtx?.['user']) ||
        isNonEmptyTikTokUserRecord(parsed['user'])
      ) {
        return true;
      }
    } catch {
      // Ignore malformed JSON script
    }
  }

  const sigiRaw = document.getElementById('SIGI_STATE')?.textContent;
  if (sigiRaw && sigiRaw.trim().length > 2) {
    try {
      const parsed = JSON.parse(sigiRaw) as Record<string, unknown>;
      const appCtx = parsed['AppContext'];
      const appCtxRec =
        typeof appCtx === 'object' && appCtx !== null && !Array.isArray(appCtx)
          ? (appCtx as Record<string, unknown>)
          : undefined;
      if (
        isNonEmptyTikTokUserRecord(appCtxRec?.['user']) ||
        isNonEmptyTikTokUserRecord(parsed['user'])
      ) {
        return true;
      }
    } catch {
      // Ignore malformed JSON script
    }
  }

  return false;
}

function detectStrictLoginWall(
  platform: PostPlatform,
  url: string,
  title: string,
  bodyText: string,
): GateSummary | null {
  const lowerUrl = url.toLowerCase();
  const combined = `${title}\n${bodyText}`;
  const lowerCombined = combined.toLowerCase();

  switch (platform) {
    case 'facebook': {
      if (hasFbLoginInputsPresent()) {
        return {
          status: 'LOGIN_REQUIRED',
          reason: '检测到 Facebook 登录表单，需要人工登录该配置文件后重试。',
        };
      }
      return null;
    }
    case 'instagram': {
      const hasIgLoginUrl =
        lowerUrl.includes('/accounts/login') || lowerUrl.includes('/accounts/onetap');
      const hasIgLoginInput =
        document.querySelector('input[name="username"], input[name="password"]') !== null;
      const hasIgLoginWallText =
        lowerCombined.includes('log in to see photos and videos') ||
        lowerCombined.includes('sign up to see photos and videos') ||
        lowerCombined.includes('log in to instagram') ||
        lowerCombined.includes('sign up for instagram') ||
        lowerCombined.includes('log in with facebook') ||
        combined.includes('登录即可查看') ||
        combined.includes('登录 Instagram') ||
        lowerCombined.includes('使用 facebook 登录');
      if (hasIgLoginUrl || hasIgLoginInput || hasIgLoginWallText) {
        return {
          status: 'LOGIN_REQUIRED',
          reason: '检测到 Instagram 登录拦截墙，需要人工登录该配置文件后重试。',
        };
      }
      return null;
    }
    case 'youtube': {
      const ytLoggedIn = (window as WindowWithYtCfg).ytcfg?.get?.('LOGGED_IN');
      const hasServiceLoginBtn = document.querySelector(YT_SERVICE_LOGIN_SELECTOR) !== null;
      if (ytLoggedIn === false || hasServiceLoginBtn) {
        return {
          status: 'LOGIN_REQUIRED',
          reason:
            '检测到 YouTube 未登录状态（存在登录按钮或 LOGGED_IN=false），请先在浏览器中登录。',
        };
      }
      return null;
    }
    case 'tiktok': {
      const hasTtLoginBtn = document.querySelector(TT_LOGIN_BTN_SELECTOR) !== null;
      if (lowerUrl.includes('/login') || hasTtLoginBtn) {
        return {
          status: 'LOGIN_REQUIRED',
          reason: '检测到 TikTok 登录按钮或登录页，请先在浏览器中登录。',
        };
      }
      return null;
    }
  }
}

function hasPositiveAuthEvidence(platform: PostPlatform): boolean {
  switch (platform) {
    case 'facebook': {
      if (FB_C_USER_COOKIE_RE.test(document.cookie || '')) return true;
      if (hasNonZeroFbScriptUserId()) return true;
      return (
        !hasFbLoginInputsPresent() && document.querySelector(FB_LOGGED_IN_NAV_SELECTOR) !== null
      );
    }
    case 'instagram': {
      if (IG_DS_USER_ID_COOKIE_RE.test(document.cookie || '')) return true;
      if (document.querySelector(IG_LOGGED_IN_NAV_SELECTOR) !== null) return true;
      return hasNonEmptyIgInlineViewer();
    }
    case 'youtube': {
      if (document.querySelector(YT_SERVICE_LOGIN_SELECTOR) !== null) return false;
      const ytLoggedIn = (window as WindowWithYtCfg).ytcfg?.get?.('LOGGED_IN');
      if (ytLoggedIn === false) return false;
      return ytLoggedIn === true || document.querySelector('#avatar-btn') !== null;
    }
    case 'tiktok': {
      if (document.querySelector(TT_LOGGED_IN_NAV_SELECTOR) !== null) return true;
      return hasNonEmptyTikTokViewerInScripts();
    }
  }
}

function missingAuthReason(platform: PostPlatform): string {
  switch (platform) {
    case 'facebook':
      return '未检测到 Facebook 已登录正向证据（缺少有效 c_user / USER_ID / 已登录导航），请先在浏览器中登录。';
    case 'instagram':
      return '未检测到 Instagram 已登录正向证据（缺少 ds_user_id / 已登录导航 / viewerId），请先在浏览器中登录。';
    case 'youtube':
      return '未检测到 YouTube 已登录正向证据（缺少 LOGGED_IN=true 或 #avatar-btn），请先在浏览器中登录。';
    case 'tiktok':
      return '未检测到 TikTok 已登录正向证据（缺少已登录导航图标或有效用户信息），请先在浏览器中登录。';
  }
}

export async function checkAuthenticatedLogin(
  platform: PostPlatform,
  waitMs = 3000,
): Promise<GateCheckResult> {
  const boundedWaitMs = Math.max(0, Math.min(30_000, Number.isFinite(waitMs) ? waitMs : 3000));
  const deadline = Date.now() + boundedWaitMs;

  while (true) {
    const url = window.location.href;
    const title = document.title || '';
    const bodyText = readBodyTextSample(4000);

    const baseGate = detectPlatformGate(platform, false);
    if (!baseGate.ok) {
      return baseGate;
    }

    const strictWall = detectStrictLoginWall(platform, url, title, bodyText);
    if (strictWall) {
      return {
        ok: false,
        status: strictWall.status,
        ...(strictWall.reason ? { reason: strictWall.reason } : {}),
        url,
        title,
      };
    }

    if (hasPositiveAuthEvidence(platform)) {
      return {
        ok: true,
        status: 'OK',
        url,
        title,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        status: 'LOGIN_REQUIRED',
        reason: missingAuthReason(platform),
        url,
        title,
      };
    }

    await sleep(Math.min(200, remaining));
  }
}
