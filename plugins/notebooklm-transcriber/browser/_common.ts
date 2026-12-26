export type JsonRecord = Record<string, unknown>;
export type WorkerCallFn = (method: string, params?: unknown) => Promise<unknown>;

export interface WindowWithWorkers extends Window {
  __WB_WORKERS__?: Record<string, { version: string; call: WorkerCallFn } | undefined>;
  WIZ_global_data?: Record<string, unknown>;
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

export const strVal = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

export const numVal = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const pingResult = () => ({
  ok: true as const,
  url: window.location.href,
  title: document.title,
  readyState: document.readyState,
});

const NOTEBOOK_LANDING_PATH_RE = /(?:^|\/)(?:trynow|welcome|about|promo)(?:\/|$)/i;
const GOOGLE_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const GOOGLE_LOGIN_LINK_SEL = [
  'a[href*="accounts.google.com/ServiceLogin" i]',
  'a[href*="accounts.google.com/v3/signin" i]',
  'a[href*="accounts.google.com/InteractiveLogin" i]',
  'a.gb_Ua',
].join(', ');
const GOOGLE_SIGNIN_BTN_SEL =
  'a, button, mwc-button, md-text-button, md-filled-button, md-outlined-button, paper-button, [role="button"]';
const GOOGLE_SIGNIN_LABEL_RE =
  /^(?:sign\s*in|log\s*in|登录|立即登录|登录\s*google|sign\s*in\s*with\s*google)$/i;
const GOOGLE_ACCOUNT_AVATAR_SEL =
  'a[aria-label*="Google Account" i], a[aria-label*="Google 账号"], img[src*="lh3.googleusercontent.com/a/"]';

export function isNotebookLandingUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'notebook.google.com' && host !== 'notebooklm.google.com') {
      return false;
    }
    if (parsed.pathname.toLowerCase().includes('/notebook/')) return false;
    return NOTEBOOK_LANDING_PATH_RE.test(parsed.pathname);
  } catch {
    const pathOnly = trimmed.split(/[?#]/)[0] ?? trimmed;
    if (pathOnly.toLowerCase().includes('/notebook/')) return false;
    return NOTEBOOK_LANDING_PATH_RE.test(pathOnly);
  }
}

export function walkShadowRoots(
  root: ParentNode,
  visit: (scope: ParentNode) => boolean | void,
): boolean {
  const stack: ParentNode[] = [root];
  const seen = new Set<ParentNode>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    if (visit(cur) === true) return true;
    if (cur instanceof Element && cur.shadowRoot && !seen.has(cur.shadowRoot)) {
      stack.push(cur.shadowRoot);
    }
    const all = Array.from(cur.querySelectorAll<HTMLElement>('*'));
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const el = all[i];
      if (el?.shadowRoot && !seen.has(el.shadowRoot)) {
        stack.push(el.shadowRoot);
      }
    }
  }
  return false;
}

export function isElementVisible(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
    }
    const parentEl: Element | null = cur.parentElement;
    if (parentEl) {
      cur = parentEl;
    } else {
      const rootNode: Node = cur.getRootNode();
      cur = rootNode instanceof ShadowRoot ? rootNode.host : null;
    }
  }
  return true;
}

export function readGoogleEmailFromPage(): string {
  const wiz = (window as WindowWithWorkers).WIZ_global_data ?? {};
  const raw = typeof wiz['oPEP7c'] === 'string' ? wiz['oPEP7c'].trim() : '';
  if (/@/.test(raw)) return raw;
  let found = '';
  walkShadowRoots(document, (scope) => {
    for (const el of Array.from(scope.querySelectorAll('[aria-label*="@"]'))) {
      const m = (el.getAttribute('aria-label') ?? '').match(GOOGLE_EMAIL_RE);
      if (m?.[0]) {
        found = m[0];
        return true;
      }
    }
    return false;
  });
  return found;
}

export function hasSignedInGoogleAccount(): boolean {
  if (readGoogleEmailFromPage()) return true;
  return walkShadowRoots(document, (scope) =>
    Array.from(scope.querySelectorAll(GOOGLE_ACCOUNT_AVATAR_SEL)).some((el) =>
      isElementVisible(el),
    ),
  );
}

export function hasVisibleGoogleLoginControl(includeShadow = false): boolean {
  const checkScope = (scope: ParentNode): boolean => {
    for (const link of Array.from(scope.querySelectorAll(GOOGLE_LOGIN_LINK_SEL))) {
      if (isElementVisible(link)) return true;
    }
    for (const ctrl of Array.from(scope.querySelectorAll(GOOGLE_SIGNIN_BTN_SEL))) {
      if (!isElementVisible(ctrl)) continue;
      const text = (ctrl.textContent ?? '').replace(/\s+/g, ' ').trim();
      const aria = (ctrl.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      if (GOOGLE_SIGNIN_LABEL_RE.test(text) || GOOGLE_SIGNIN_LABEL_RE.test(aria)) {
        return true;
      }
    }
    return false;
  };
  return includeShadow ? walkShadowRoots(document, checkScope) : checkScope(document);
}

export function assertGooglePageAllowed(serviceLabel: string, expectedHostHint: string): void {
  const href = window.location.href;
  const title = document.title.trim();
  if (
    href.includes('accounts.google.com') ||
    isNotebookLandingUrl(href) ||
    /\/(?:trynow|welcome)(?:[/?#]|$)/i.test(href) ||
    /^(?:Sign in|登录)(?:\s*[-–—|]|$)/i.test(title) ||
    (title.includes('Google Accounts') && !href.includes(expectedHostHint)) ||
    (!hasSignedInGoogleAccount() && hasVisibleGoogleLoginControl(false))
  ) {
    throw new WorkerError('LOGIN_REQUIRED', `当前浏览器尚未登录 Google / ${serviceLabel} 账号`);
  }
  const bodyText = document.body ? document.body.innerText.slice(0, 1500) : '';
  if (
    /\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//i.test(href) ||
    /captcha|verify you are human|unusual traffic/i.test(bodyText)
  ) {
    throw new WorkerError(
      'VERIFICATION_REQUIRED',
      `${serviceLabel} 页面触发人机校验，请人工完成后重试`,
    );
  }
}

export function registerPageWorker(workerKey: string, version: string, call: WorkerCallFn): void {
  const win = window as WindowWithWorkers;
  win.__WB_WORKERS__ = win.__WB_WORKERS__ || {};
  win.__WB_WORKERS__[workerKey] = { version, call };
}
