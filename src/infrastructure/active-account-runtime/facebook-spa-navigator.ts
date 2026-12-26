import type { Page } from 'playwright-core';
import type { Awaitable } from '../../domain/persistence.js';
import { sleepAbortable } from '../../application/workboard.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import {
  classifyFacebookAbnormalUrl,
  FACEBOOK_FRIENDS_REQUESTS_URL,
  FACEBOOK_FRIENDS_SUGGESTIONS_URL,
  FACEBOOK_SPA_NAV_ATTR,
  MARKETPLACE_HOME,
} from '../../shared/facebook-browse-route.js';

export type SpaNavExecOp = <T>(label: string, work: () => Promise<T>) => Promise<T>;
export type SpaNavGuard = () => Awaitable<void>;
export type SpaNavPageSource = Page | (() => Page);

const resolvePage = (source: SpaNavPageSource): Page =>
  typeof source === 'function' ? source() : source;

export interface FacebookNavCapabilities {
  onFacebook: boolean;
  isPageIdentity: boolean;
  hasTopHome: boolean;
  hasTopReels: boolean;
  hasTopMarketplace: boolean;
  hasTopGroups: boolean;
  hasSearchBox: boolean;
  hasMenuButton: boolean;
  hasNotificationsButton: boolean;
  ownProfileHref: string | null;
}

export interface SessionNavContext {
  capabilities: FacebookNavCapabilities | null;
  isPageIdentity: boolean;
  glancedNotifications: boolean;
  peekedStory: boolean;
  sharedStoryContentIds: Set<string>;
}

export function createSessionNavContext(): SessionNavContext {
  return {
    capabilities: null,
    isPageIdentity: false,
    glancedNotifications: false,
    peekedStory: false,
    sharedStoryContentIds: new Set<string>(),
  };
}

export type FacebookSpaDestination =
  | 'home'
  | 'reels'
  | 'marketplace'
  | 'groups'
  | 'groups_discover'
  | 'groups_joins'
  | 'friends_requests'
  | 'friends_suggestions'
  | 'own_profile'
  | 'story_create'
  | {
      kind: 'selector';
      selector: string;
      fallbackUrl?: string;
      expectedUrlMatch?: RegExp;
    }
  | {
      kind: 'group_target';
      groupId: string;
      groupName?: string;
      directUrl: string;
    }
  | { kind: 'back' };

export interface SpaNavigateOptions {
  timeoutMs?: number;
  fallbackUrl?: string;
  expectedUrlMatch?: RegExp;
  capabilities?: FacebookNavCapabilities;
  profileId?: string;
  planId?: string;
  stepId?: string;
}

export type SpaNavigateResult =
  | {
      status: 'navigated';
      method:
        | 'already_there'
        | 'banner'
        | 'left_nav'
        | 'menu_popover'
        | 'selector'
        | 'back'
        | 'fallback_goto';
      url: string;
    }
  | {
      status: 'unavailable';
      reason: 'MARKETPLACE_UNAVAILABLE' | 'FRIENDS_UNAVAILABLE' | 'GROUPS_UNAVAILABLE';
      url: string;
    };

const SPA_NAV_MARKER_CSS = `[${FACEBOOK_SPA_NAV_ATTR}="1"]`;
const DEFAULT_SPA_TIMEOUT_MS = 4_500;
const EMPTY_CAPABILITIES: FacebookNavCapabilities = {
  onFacebook: false,
  isPageIdentity: false,
  hasTopHome: false,
  hasTopReels: false,
  hasTopMarketplace: false,
  hasTopGroups: false,
  hasSearchBox: false,
  hasMenuButton: false,
  hasNotificationsButton: false,
  ownProfileHref: null,
};

function safePageUrl(page: Page): string {
  try {
    return typeof page.url === 'function' ? page.url() : '';
  } catch {
    return '';
  }
}

function isTransientNavError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Execution context was destroyed|Cannot find context|frame was detached/i.test(msg);
}

function defaultDestinationUrl(destination: FacebookSpaDestination): string | null {
  if (typeof destination !== 'string') {
    if (destination.kind === 'group_target') return destination.directUrl;
    if (destination.kind === 'selector') return destination.fallbackUrl ?? null;
    return null;
  }
  switch (destination) {
    case 'home':
      return 'https://www.facebook.com/';
    case 'reels':
      return 'https://www.facebook.com/reels/';
    case 'marketplace':
      return MARKETPLACE_HOME;
    case 'groups':
      return 'https://www.facebook.com/groups/feed/';
    case 'groups_discover':
      return 'https://www.facebook.com/groups/discover/';
    case 'groups_joins':
      return 'https://www.facebook.com/groups/joins/';
    case 'friends_requests':
      return FACEBOOK_FRIENDS_REQUESTS_URL;
    case 'friends_suggestions':
      return FACEBOOK_FRIENDS_SUGGESTIONS_URL;
    case 'story_create':
      return 'https://www.facebook.com/stories/create/';
    case 'own_profile':
      return 'https://www.facebook.com/me/';
  }
}

function matchesDestinationUrl(
  rawUrl: string,
  destination: FacebookSpaDestination,
  ownProfileHref: string | null,
  customMatch?: RegExp,
): boolean {
  if (customMatch) return customMatch.test(rawUrl);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.origin !== 'https://www.facebook.com') return false;
  const p = url.pathname;
  if (typeof destination !== 'string') {
    if (destination.kind === 'selector') {
      return destination.expectedUrlMatch ? destination.expectedUrlMatch.test(rawUrl) : false;
    }
    if (destination.kind === 'group_target') {
      const targetSeg = `/groups/${destination.groupId.toLowerCase()}`;
      return p.toLowerCase().startsWith(targetSeg);
    }
    return false;
  }
  switch (destination) {
    case 'home':
      return p === '/' || p === '/home.php';
    case 'reels':
      return (
        /^\/(?:watch|reels)\/?$/i.test(p) ||
        /^\/reel\/\d{1,30}\/?$/i.test(p) ||
        (p === '/reel/' && url.search === '?s=tab')
      );
    case 'marketplace':
      return /^\/marketplace(?:\/|$)/i.test(p) && !/^\/marketplace\/item(?:\/|$)/i.test(p);
    case 'groups':
      return /^\/groups(?:\/(?:feed|joins|discover)?)?\/?$/i.test(p);
    case 'groups_discover':
      return /^\/groups\/discover\/?$/i.test(p);
    case 'groups_joins':
      return /^\/groups\/joins\/?$/i.test(p);
    case 'friends_requests':
      return /^\/friends\/requests\/?$/i.test(p);
    case 'friends_suggestions':
      return /^\/friends\/suggestions\/?$/i.test(p);
    case 'story_create':
      return /^\/stories\/create\/?$/i.test(p);
    case 'own_profile': {
      if (/^\/me\/?$/i.test(p)) return true;
      if (ownProfileHref) {
        try {
          const own = new URL(ownProfileHref, 'https://www.facebook.com');
          if (own.pathname === '/profile.php') {
            return (
              p === '/profile.php' &&
              url.searchParams.get('id') !== null &&
              url.searchParams.get('id') === own.searchParams.get('id')
            );
          }
          return p.replace(/\/$/, '') === own.pathname.replace(/\/$/, '');
        } catch {
          return false;
        }
      }
      return false;
    }
  }
}

export async function probeFacebookNavCapabilities(
  pageSource: SpaNavPageSource,
): Promise<FacebookNavCapabilities> {
  const page = resolvePage(pageSource);
  if (typeof page.url !== 'function' || typeof page.evaluate !== 'function') {
    return { ...EMPTY_CAPABILITIES };
  }
  try {
    return await page.evaluate(() => {
      const originOk = location.origin === 'https://www.facebook.com';
      const isAncestorsHidden = (el: Element): boolean => {
        for (
          let cur: Element | null = el;
          cur && cur !== document.documentElement;
          cur = cur.parentElement
        ) {
          if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return true;
          const st = getComputedStyle(cur);
          if (
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            Number.parseFloat(st.opacity || '1') === 0
          ) {
            return true;
          }
        }
        return false;
      };
      const isHidden = (el: Element): boolean => {
        if (isAncestorsHidden(el)) return true;
        const r = el.getBoundingClientRect();
        return r.width <= 0 || r.height <= 0;
      };
      const visibleEls = <T extends Element>(root: ParentNode | null, selector: string): T[] => {
        if (!root) return [];
        return Array.from(root.querySelectorAll<T>(selector)).filter((el) => !isHidden(el));
      };
      const banners = Array.from(document.querySelectorAll('[role="banner"]')).filter(
        (b) => !isAncestorsHidden(b),
      );
      const bannerLinks = banners.flatMap((b) => visibleEls<HTMLAnchorElement>(b, 'a[href]'));
      const bannerButtons = banners.flatMap((b) =>
        visibleEls<HTMLElement>(b, '[role="button"], button'),
      );
      const navs = Array.from(document.querySelectorAll<HTMLElement>('[role="navigation"]')).filter(
        (nav) => !isAncestorsHidden(nav),
      );
      const navLinks = navs.flatMap((nav) => visibleEls<HTMLAnchorElement>(nav, 'a[href]'));
      const pathOf = (a: HTMLAnchorElement): string => {
        try {
          const u = new URL(a.href, 'https://www.facebook.com');
          return u.origin === 'https://www.facebook.com' ? u.pathname : '';
        } catch {
          return '';
        }
      };
      const labelOf = (el: Element): string =>
        `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
          .replace(/\s+/g, ' ')
          .trim();

      const allNavLinks = [...bannerLinks, ...navLinks];
      const isPageIdentity = allNavLinks.some((a) => {
        const p = pathOf(a);
        const lbl = labelOf(a);
        return (
          /^\/(?:professional_dashboard|ad_center)(?:\/|$)/i.test(p) ||
          /^(?:Professional\s+dashboard|Ad\s*Center|专业仪表盘|專業主控板|广告中心|廣告中心)$/i.test(
            lbl,
          )
        );
      });

      const hasTopHome = bannerLinks.some((a) => {
        const p = pathOf(a);
        const lbl = labelOf(a);
        return p === '/' || p === '/home.php' || /^(?:Home|首页|首頁|Facebook)$/i.test(lbl);
      });
      const hasTopReels = bannerLinks.some((a) =>
        /^\/(?:watch|reels?|video)(?:\/|$)/i.test(pathOf(a)),
      );
      const hasTopMarketplace = bannerLinks.some((a) => /^\/marketplace(?:\/|$)/i.test(pathOf(a)));
      const hasTopGroups = bannerLinks.some((a) => /^\/groups(?:\/|$)/i.test(pathOf(a)));
      const hasSearchBox = Boolean(
        banners.some(
          (b) =>
            visibleEls<HTMLElement>(b, 'input[type="search"], input[role="combobox"], input')
              .length > 0,
        ) ||
        bannerButtons.some((b) =>
          /^(?:Search(?:\s+Facebook)?|搜索(?:\s*Facebook)?|搜尋(?:\s*Facebook)?)$/i.test(
            labelOf(b),
          ),
        ),
      );
      const hasMenuButton = bannerButtons.some((b) =>
        /^(?:Menu|菜单|選單|More|更多|မီနူး|เมนู)$/i.test(labelOf(b)),
      );
      const hasNotificationsButton =
        bannerButtons.some((b) => /(?:Notifications|通知)/i.test(labelOf(b))) ||
        bannerLinks.some((a) => /^\/notifications(?:\/|$)/i.test(pathOf(a)));

      const reservedProfileRx =
        /^\/(?:login(?:\.php)?|recover|checkpoint|disabled|suspended|account_status|restriction|groups|messages|settings|help|privacy|policies|ads|business|marketplace|watch|reels|reel|stories|friends|events|pages|search|photo(?:\.php)?|photos|videos|video\.php|permalink\.php|posts|bookmarks|notifications|memories|saved|gaming|hashtag|share|sharer(?:\.php)?|l\.php|ajax|api|dialog|post|composer|feed|home\.php|index\.php|logout\.php|reg|r\.php|fundraisers|live|offers|jobs|weather|crisisresponse|professional_dashboard|ad_center|adsmanager|latest|menu|directory|legal|about|careers|developers|communitystandards|support)(?:\/|$)/i;

      let ownProfileHref: string | null = null;
      const bannerProfile = bannerLinks.find((a) => {
        const p = pathOf(a);
        return (
          /^\/me\/?$/i.test(p) ||
          (p === '/profile.php' && /^\d{5,25}$/.test(new URL(a.href).searchParams.get('id') ?? ''))
        );
      });
      if (bannerProfile) {
        ownProfileHref = bannerProfile.href;
      } else {
        const leftNav = navs.find((nav) => {
          const r = nav.getBoundingClientRect();
          return r.width > 0 && r.left < window.innerWidth * 0.45 && r.height > 180;
        });
        if (leftNav) {
          const firstProfileLink = visibleEls<HTMLAnchorElement>(leftNav, 'a[href]').find((a) => {
            const p = pathOf(a);
            if (!p || p === '/') return false;
            if (p === '/profile.php') {
              try {
                return /^\d{5,25}$/.test(new URL(a.href).searchParams.get('id') ?? '');
              } catch {
                return false;
              }
            }
            if (reservedProfileRx.test(p)) return false;
            return /^\/(?:[A-Za-z0-9._-]|%[0-9A-Fa-f]{2}){2,160}\/?$/.test(p);
          });
          if (firstProfileLink) ownProfileHref = firstProfileLink.href;
        }
      }

      return {
        onFacebook:
          originOk && (bannerLinks.length > 0 || bannerButtons.length > 0 || navLinks.length > 0),
        isPageIdentity,
        hasTopHome,
        hasTopReels,
        hasTopMarketplace,
        hasTopGroups,
        hasSearchBox,
        hasMenuButton,
        hasNotificationsButton,
        ownProfileHref,
      };
    });
  } catch (err) {
    if (isTransientNavError(err)) throw err;
    return { ...EMPTY_CAPABILITIES };
  }
}

async function markAndClickSpaLink(
  execOp: SpaNavExecOp,
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  signal: AbortSignal,
  label: string,
  findTarget: () => Promise<boolean>,
): Promise<boolean> {
  await guard();
  const found = await findTarget().catch(() => false);
  if (!found) return false;
  await execOp(label, async () => {
    const loc = resolvePage(pageSource).locator(SPA_NAV_MARKER_CSS).first();
    if (typeof loc.scrollIntoViewIfNeeded === 'function') {
      await loc.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => {});
    }
    await loc.click({ timeout: 4_000 });
  });
  await sleepAbortable(120, signal);
  return true;
}

async function waitForUrlMatch(
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  signal: AbortSignal,
  timeoutMs: number,
  predicate: (url: string) => boolean,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await guard();
    const cur = safePageUrl(resolvePage(pageSource));
    if (classifyFacebookAbnormalUrl(cur)) return true;
    if (predicate(cur)) return true;
    await sleepAbortable(220, signal);
  }
  return predicate(safePageUrl(resolvePage(pageSource)));
}

async function markTargetInScope(
  pageSource: SpaNavPageSource,
  scope: 'banner' | 'left_nav' | 'popover' | 'main',
  matcherInput: {
    kind: string;
    groupId?: string;
    groupName?: string;
    ownProfileHref?: string | null;
  },
): Promise<boolean> {
  return resolvePage(pageSource).evaluate(
    ({ attr, scope: sc, matcher }) => {
      for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
        old.removeAttribute(attr);
      }
      const isAncestorsHidden = (el: Element): boolean => {
        for (
          let cur: Element | null = el;
          cur && cur !== document.documentElement;
          cur = cur.parentElement
        ) {
          if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return true;
          const st = getComputedStyle(cur);
          if (
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            Number.parseFloat(st.opacity || '1') === 0
          ) {
            return true;
          }
        }
        return false;
      };
      const isHidden = (el: Element): boolean => {
        if (isAncestorsHidden(el)) return true;
        const r = el.getBoundingClientRect();
        return r.width <= 0 || r.height <= 0;
      };

      let roots: Element[] = [];
      if (sc === 'banner') {
        roots = Array.from(document.querySelectorAll('[role="banner"]')).filter(
          (b) => !isAncestorsHidden(b),
        );
      } else if (sc === 'left_nav') {
        roots = Array.from(document.querySelectorAll('[role="navigation"]')).filter(
          (el) =>
            !isAncestorsHidden(el) && el.getBoundingClientRect().left < window.innerWidth * 0.5,
        );
      } else if (sc === 'popover') {
        roots = Array.from(document.querySelectorAll('[role="dialog"], [role="menu"]')).filter(
          (el) => !isHidden(el),
        );
      } else {
        roots = Array.from(document.querySelectorAll('main, [role="main"]')).filter(
          (el) => !isHidden(el),
        );
      }

      const links = roots.flatMap((r) =>
        Array.from(r.querySelectorAll<HTMLAnchorElement>('a[href]')).filter((a) => !isHidden(a)),
      );

      const pathAndQuery = (
        a: HTMLAnchorElement,
      ): { path: string; search: string; href: string } | null => {
        try {
          const u = new URL(a.href, 'https://www.facebook.com');
          if (u.origin !== 'https://www.facebook.com') return null;
          return { path: u.pathname, search: u.search, href: u.href };
        } catch {
          return null;
        }
      };

      let matched: HTMLAnchorElement | undefined;
      for (const link of links) {
        const parsed = pathAndQuery(link);
        if (!parsed) continue;
        const p = parsed.path;
        const label = `${link.getAttribute('aria-label') ?? ''} ${link.textContent ?? ''}`
          .replace(/\s+/g, ' ')
          .trim();

        if (matcher.kind === 'home') {
          if (p === '/' || p === '/home.php') {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'reels') {
          if (/^\/(?:watch|reels)\/?$/i.test(p) || /^\/reel\//i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'marketplace') {
          if (/^\/marketplace\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'groups') {
          if (/^\/groups(?:\/feed)?\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'groups_discover') {
          if (/^\/groups\/discover\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'groups_joins') {
          if (/^\/groups\/joins\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'friends') {
          if (/^\/friends\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'friends_requests') {
          if (/^\/friends\/requests\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'friends_suggestions') {
          if (/^\/friends\/suggestions\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'story_create') {
          if (/^\/stories\/create\/?$/i.test(p)) {
            matched = link;
            break;
          }
        } else if (matcher.kind === 'own_profile') {
          if (/^\/me\/?$/i.test(p)) {
            matched = link;
            break;
          }
          if (matcher.ownProfileHref) {
            try {
              const own = new URL(matcher.ownProfileHref, 'https://www.facebook.com');
              if (own.pathname === '/profile.php') {
                if (
                  p === '/profile.php' &&
                  new URL(parsed.href).searchParams.get('id') === own.searchParams.get('id')
                ) {
                  matched = link;
                  break;
                }
              } else if (p.replace(/\/$/, '') === own.pathname.replace(/\/$/, '')) {
                matched = link;
                break;
              }
            } catch {}
          }
        } else if (matcher.kind === 'group_target' && matcher.groupId) {
          const gid = matcher.groupId.toLowerCase();
          const seg = /^\/groups\/([^/]+)\/?/i.exec(p)?.[1]?.toLowerCase();
          if (seg && seg === gid) {
            matched = link;
            break;
          }
          if (
            seg &&
            ![
              'feed',
              'discover',
              'joins',
              'create',
              'search',
              'notifications',
              'settings',
            ].includes(seg) &&
            matcher.groupName &&
            label.toLowerCase().includes(matcher.groupName.trim().toLowerCase())
          ) {
            matched = link;
            break;
          }
        }
      }

      if (!matched) return false;
      matched.setAttribute(attr, '1');
      return true;
    },
    { attr: FACEBOOK_SPA_NAV_ATTR, scope, matcher: matcherInput },
  );
}

async function markBannerMenuButton(pageSource: SpaNavPageSource): Promise<boolean> {
  return resolvePage(pageSource).evaluate((attr) => {
    for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
      old.removeAttribute(attr);
    }
    const isAncestorsHidden = (el: Element): boolean => {
      for (
        let cur: Element | null = el;
        cur && cur !== document.documentElement;
        cur = cur.parentElement
      ) {
        if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return true;
        const st = getComputedStyle(cur);
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          Number.parseFloat(st.opacity || '1') === 0
        ) {
          return true;
        }
      }
      return false;
    };
    const banners = Array.from(document.querySelectorAll('[role="banner"]')).filter(
      (b) => !isAncestorsHidden(b),
    );
    if (banners.length === 0) return false;
    const isHidden = (el: Element): boolean => {
      if (isAncestorsHidden(el)) return true;
      const r = el.getBoundingClientRect();
      return r.width <= 0 || r.height <= 0;
    };
    const btn = banners
      .flatMap((b) => Array.from(b.querySelectorAll<HTMLElement>('[role="button"], button')))
      .find((el) => {
        if (isHidden(el)) return false;
        const lbl = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
          .replace(/\s+/g, ' ')
          .trim();
        return /(?:菜单|選單|Menu|More|更多|မီနူး|เมนู)/i.test(lbl);
      });
    if (!btn) return false;
    btn.setAttribute(attr, '1');
    return true;
  }, FACEBOOK_SPA_NAV_ATTR);
}

async function gotoFallback(
  execOp: SpaNavExecOp,
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  url: string,
  destination: FacebookSpaDestination,
  opts?: SpaNavigateOptions,
): Promise<void> {
  await guard();
  devDiag.record({
    level: 'INFO',
    category: 'TASK_RUNNER',
    event: 'SPA_NAV_FALLBACK_GOTO',
    ...(opts?.profileId ? { profileId: opts.profileId } : {}),
    ...(opts?.planId ? { planId: opts.planId } : {}),
    ...(opts?.stepId ? { stepId: opts.stepId } : {}),
    url,
    data: {
      destination: typeof destination === 'string' ? destination : destination.kind,
      fromUrl: safePageUrl(resolvePage(pageSource)),
    },
  });
  await execOp('spa-nav-fallback-goto', async () => {
    try {
      await resolvePage(pageSource).goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (err) {
      if (!isTransientNavError(err)) throw err;
    }
  });
}

export async function navigateViaFacebookUI(
  execOp: SpaNavExecOp,
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  signal: AbortSignal,
  destination: FacebookSpaDestination,
  opts?: SpaNavigateOptions,
): Promise<SpaNavigateResult> {
  await guard();
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SPA_TIMEOUT_MS;

  const currentUrl = safePageUrl(resolvePage(pageSource));
  const emitSpaClicked = (
    method: 'banner' | 'left_nav' | 'menu_popover' | 'selector' | 'back',
    toUrl: string,
  ) => {
    devDiag.record({
      level: 'INFO',
      category: 'TASK_RUNNER',
      event: 'SPA_NAV_UI_CLICKED',
      ...(opts?.profileId ? { profileId: opts.profileId } : {}),
      ...(opts?.planId ? { planId: opts.planId } : {}),
      ...(opts?.stepId ? { stepId: opts.stepId } : {}),
      data: {
        method,
        destination: typeof destination === 'string' ? destination : destination.kind,
        fromUrl: currentUrl,
        toUrl,
      },
    });
  };

  if (typeof destination !== 'string' && destination.kind === 'back') {
    if (typeof resolvePage(pageSource).goBack === 'function') {
      await execOp('spa-nav-back', async () => {
        await resolvePage(pageSource)
          .goBack({ timeout: 5_000 })
          .catch(() => {});
      });
      await waitForUrlMatch(pageSource, guard, signal, 1_800, (u) => u !== currentUrl);
    }
    const backUrl = safePageUrl(resolvePage(pageSource));
    if (backUrl !== currentUrl) {
      emitSpaClicked('back', backUrl);
    }
    return { status: 'navigated', method: 'back', url: backUrl };
  }

  const caps = opts?.capabilities?.onFacebook
    ? opts.capabilities
    : await probeFacebookNavCapabilities(pageSource).catch(async (err) => {
        if (!isTransientNavError(err)) return { ...EMPTY_CAPABILITIES };
        await sleepAbortable(350, signal);
        return probeFacebookNavCapabilities(pageSource).catch(() => ({ ...EMPTY_CAPABILITIES }));
      });

  if (caps.isPageIdentity) {
    if (destination === 'marketplace') {
      return { status: 'unavailable', reason: 'MARKETPLACE_UNAVAILABLE', url: currentUrl };
    }
    if (destination === 'friends_requests' || destination === 'friends_suggestions') {
      return { status: 'unavailable', reason: 'FRIENDS_UNAVAILABLE', url: currentUrl };
    }
  }

  if (matchesDestinationUrl(currentUrl, destination, caps.ownProfileHref, opts?.expectedUrlMatch)) {
    return { status: 'navigated', method: 'already_there', url: currentUrl };
  }

  if (typeof destination !== 'string' && destination.kind === 'selector') {
    if (caps.onFacebook) {
      const beforeUrl = currentUrl;
      try {
        const selectorLoc = resolvePage(pageSource).locator(destination.selector);
        const count =
          typeof selectorLoc.count === 'function' ? await selectorLoc.count().catch(() => 0) : 1;
        if (count > 0) {
          let chosenIdx = 0;
          if (count > 1 && typeof selectorLoc.nth === 'function') {
            for (let i = 0; i < Math.min(count, 6); i++) {
              const nthLoc = selectorLoc.nth(i);
              const vis =
                typeof nthLoc.isVisible === 'function'
                  ? await nthLoc.isVisible().catch(() => false)
                  : true;
              if (vis) {
                chosenIdx = i;
                break;
              }
            }
          }
          await execOp('spa-nav-selector', async () => {
            const activeLoc = resolvePage(pageSource).locator(destination.selector);
            const loc =
              chosenIdx > 0 && typeof activeLoc.nth === 'function'
                ? activeLoc.nth(chosenIdx)
                : activeLoc.first();
            if (typeof loc.scrollIntoViewIfNeeded === 'function') {
              await loc.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => {});
            }
            await loc.click({ timeout: 4_000 });
          });
          const ok = await waitForUrlMatch(pageSource, guard, signal, timeoutMs, (u) =>
            destination.expectedUrlMatch ? destination.expectedUrlMatch.test(u) : u !== beforeUrl,
          );
          if (ok) {
            const toUrl = safePageUrl(resolvePage(pageSource));
            emitSpaClicked('selector', toUrl);
            return { status: 'navigated', method: 'selector', url: toUrl };
          }
        }
      } catch (err) {
        if (!isTransientNavError(err)) {
          // fall through to fallbackUrl
        }
      }
    }
    const fbUrl = destination.fallbackUrl ?? opts?.fallbackUrl;
    if (fbUrl) {
      await gotoFallback(execOp, pageSource, guard, fbUrl, destination, opts);
    }
    return {
      status: 'navigated',
      method: 'fallback_goto',
      url: safePageUrl(resolvePage(pageSource)),
    };
  }

  const fallbackUrl =
    opts?.fallbackUrl ??
    (destination === 'own_profile' && caps.ownProfileHref
      ? caps.ownProfileHref
      : defaultDestinationUrl(destination));

  if (!caps.onFacebook) {
    if (fallbackUrl) {
      await gotoFallback(execOp, pageSource, guard, fallbackUrl, destination, opts);
    }
    return {
      status: 'navigated',
      method: 'fallback_goto',
      url: safePageUrl(resolvePage(pageSource)),
    };
  }

  const trySubTab = async (
    subKind: 'groups_discover' | 'groups_joins' | 'friends_requests' | 'friends_suggestions',
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const clicked = await markAndClickSpaLink(
        execOp,
        pageSource,
        guard,
        signal,
        `spa-sub-${subKind}`,
        async () =>
          (await markTargetInScope(pageSource, 'left_nav', { kind: subKind })) ||
          (await markTargetInScope(pageSource, 'main', { kind: subKind })),
      ).catch(() => false);
      if (clicked) {
        return waitForUrlMatch(pageSource, guard, signal, timeoutMs, (u) =>
          matchesDestinationUrl(u, subKind, caps.ownProfileHref, opts?.expectedUrlMatch),
        );
      }
      if (attempt < 4) await sleepAbortable(250, signal);
    }
    return false;
  };

  if (typeof destination === 'string') {
    if (/\/marketplace\/item(?:\/|$)/i.test(safePageUrl(resolvePage(pageSource)))) {
      await execOp('spa-close-marketplace-item-modal', async () => {
        const activePage = resolvePage(pageSource);
        const clickedClose = await activePage
          .evaluate(() => {
            const dialogs = Array.from(
              document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
            ).filter((d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              return (
                r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden'
              );
            });
            const root: ParentNode = dialogs[dialogs.length - 1] ?? document;
            const closeBtn = Array.from(
              root.querySelectorAll<HTMLElement>('[role="button"], button'),
            ).find((b) => {
              if (dialogs.length === 0 && b.closest('[role="banner"]')) return false;
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const lbl = (b.getAttribute('aria-label') || b.textContent || '')
                .replace(/\s+/g, ' ')
                .trim();
              return /^(?:Close|关闭|關閉|Dismiss|Đóng|ปิด|ပိတ်ပါ|ပိတ်ရန်)$/i.test(lbl);
            });
            if (closeBtn) {
              closeBtn.click();
              return true;
            }
            return false;
          })
          .catch(() => false);
        if (!clickedClose && typeof activePage.keyboard?.press === 'function') {
          await activePage.keyboard.press('Escape').catch(() => {});
        }
      }).catch(() => {});
      await sleepAbortable(350, signal).catch(() => {});
      const postCloseUrl = safePageUrl(resolvePage(pageSource));
      if (
        matchesDestinationUrl(
          postCloseUrl,
          destination,
          caps.ownProfileHref,
          opts?.expectedUrlMatch,
        )
      ) {
        if (postCloseUrl !== currentUrl) {
          emitSpaClicked('back', postCloseUrl);
        }
        return { status: 'navigated', method: 'back', url: postCloseUrl };
      }
    }

    const bannerKind =
      destination === 'groups_discover' || destination === 'groups_joins'
        ? 'groups'
        : destination === 'friends_requests' || destination === 'friends_suggestions'
          ? 'friends'
          : destination;

    const tryTier1Banner = async (
      activeCaps: FacebookNavCapabilities,
    ): Promise<SpaNavigateResult | null> => {
      if (
        !['home', 'reels', 'marketplace', 'groups', 'friends', 'own_profile'].includes(bannerKind)
      ) {
        return null;
      }
      const clickedBanner = await markAndClickSpaLink(
        execOp,
        pageSource,
        guard,
        signal,
        `spa-banner-${bannerKind}`,
        () =>
          markTargetInScope(pageSource, 'banner', {
            kind: bannerKind,
            ownProfileHref: activeCaps.ownProfileHref,
          }),
      ).catch(() => false);

      if (!clickedBanner) return null;
      const landed = await waitForUrlMatch(
        pageSource,
        guard,
        signal,
        timeoutMs,
        (u) =>
          matchesDestinationUrl(
            u,
            bannerKind === 'friends' ? destination : bannerKind,
            activeCaps.ownProfileHref,
            opts?.expectedUrlMatch,
          ) ||
          (bannerKind === 'friends' && /^https:\/\/www\.facebook\.com\/friends/i.test(u)),
      );
      if (!landed) return null;
      const landedUrl = safePageUrl(resolvePage(pageSource));
      if (/^\/marketplace\/ineligible\/?$/i.test(new URL(landedUrl).pathname)) {
        return { status: 'unavailable', reason: 'MARKETPLACE_UNAVAILABLE', url: landedUrl };
      }
      if (
        destination === 'groups_discover' ||
        destination === 'groups_joins' ||
        destination === 'friends_requests' ||
        destination === 'friends_suggestions'
      ) {
        if (matchesDestinationUrl(landedUrl, destination, activeCaps.ownProfileHref)) {
          emitSpaClicked('banner', landedUrl);
          return { status: 'navigated', method: 'banner', url: landedUrl };
        }
        if (await trySubTab(destination)) {
          const subUrl = safePageUrl(resolvePage(pageSource));
          emitSpaClicked('banner', subUrl);
          return { status: 'navigated', method: 'banner', url: subUrl };
        }
        return null;
      }
      emitSpaClicked('banner', landedUrl);
      return { status: 'navigated', method: 'banner', url: landedUrl };
    };

    const tryTier2LeftNav = async (
      activeCaps: FacebookNavCapabilities,
    ): Promise<SpaNavigateResult | null> => {
      const scanMainToo =
        destination === 'groups_discover' ||
        destination === 'groups_joins' ||
        destination === 'friends_requests' ||
        destination === 'friends_suggestions';
      const clickedLeft = await markAndClickSpaLink(
        execOp,
        pageSource,
        guard,
        signal,
        `spa-left-${destination}`,
        async () =>
          (await markTargetInScope(pageSource, 'left_nav', {
            kind: destination,
            ownProfileHref: activeCaps.ownProfileHref,
          })) ||
          (scanMainToo &&
            (await markTargetInScope(pageSource, 'main', {
              kind: destination,
              ownProfileHref: activeCaps.ownProfileHref,
            }))),
      ).catch(() => false);

      if (!clickedLeft) return null;
      const landed = await waitForUrlMatch(pageSource, guard, signal, timeoutMs, (u) =>
        matchesDestinationUrl(u, destination, activeCaps.ownProfileHref, opts?.expectedUrlMatch),
      );
      if (!landed) return null;
      const landedUrl = safePageUrl(resolvePage(pageSource));
      if (/^\/marketplace\/ineligible\/?$/i.test(new URL(landedUrl).pathname)) {
        return { status: 'unavailable', reason: 'MARKETPLACE_UNAVAILABLE', url: landedUrl };
      }
      emitSpaClicked('left_nav', landedUrl);
      return { status: 'navigated', method: 'left_nav', url: landedUrl };
    };

    // Tier 1: [role="banner"] links
    const tier1Result = await tryTier1Banner(caps);
    if (tier1Result) return tier1Result;

    // Tier 1.5 (for story_create): Home [role="main"] story create card
    if (destination === 'story_create') {
      const clickedStoryCard = await markAndClickSpaLink(
        execOp,
        pageSource,
        guard,
        signal,
        'spa-main-story-create',
        () => markTargetInScope(pageSource, 'main', { kind: 'story_create' }),
      ).catch(() => false);
      if (clickedStoryCard) {
        const landed = await waitForUrlMatch(pageSource, guard, signal, timeoutMs, (u) =>
          matchesDestinationUrl(u, destination, caps.ownProfileHref, opts?.expectedUrlMatch),
        );
        if (landed) {
          const toUrl = safePageUrl(resolvePage(pageSource));
          emitSpaClicked('left_nav', toUrl);
          return { status: 'navigated', method: 'left_nav', url: toUrl };
        }
      }
    }

    // Tier 2: visible left [role="navigation"] (and main for sub-routes) links
    const tier2Result = await tryTier2LeftNav(caps);
    if (tier2Result) return tier2Result;

    // Tier 3: narrow-viewport [role="banner"] Menu popover
    if (caps.hasMenuButton || (await markBannerMenuButton(pageSource).catch(() => false))) {
      const menuKind =
        destination === 'groups_discover' || destination === 'groups_joins'
          ? 'groups'
          : destination === 'friends_requests' || destination === 'friends_suggestions'
            ? 'friends'
            : destination;
      let openedMenu = false;
      try {
        openedMenu = await markAndClickSpaLink(
          execOp,
          pageSource,
          guard,
          signal,
          'spa-banner-menu',
          () => markBannerMenuButton(pageSource),
        ).catch(() => false);
        if (openedMenu) {
          await sleepAbortable(450, signal);
          const popoverMatched = await markAndClickSpaLink(
            execOp,
            pageSource,
            guard,
            signal,
            `spa-popover-${menuKind}`,
            async () =>
              (await markTargetInScope(pageSource, 'popover', {
                kind: destination,
                ownProfileHref: caps.ownProfileHref,
              })) ||
              (menuKind !== destination &&
                (await markTargetInScope(pageSource, 'popover', {
                  kind: menuKind,
                  ownProfileHref: caps.ownProfileHref,
                }))),
          ).catch(() => false);

          if (popoverMatched) {
            openedMenu = false;
            const landed = await waitForUrlMatch(
              pageSource,
              guard,
              signal,
              timeoutMs,
              (u) =>
                matchesDestinationUrl(
                  u,
                  destination,
                  caps.ownProfileHref,
                  opts?.expectedUrlMatch,
                ) ||
                (destination.startsWith('groups') &&
                  /^https:\/\/www\.facebook\.com\/groups/i.test(u)) ||
                (destination.startsWith('friends') &&
                  /^https:\/\/www\.facebook\.com\/friends/i.test(u)),
            );
            if (landed) {
              const landedUrl = safePageUrl(resolvePage(pageSource));
              if (/^\/marketplace\/ineligible\/?$/i.test(new URL(landedUrl).pathname)) {
                return {
                  status: 'unavailable',
                  reason: 'MARKETPLACE_UNAVAILABLE',
                  url: landedUrl,
                };
              }
              if (matchesDestinationUrl(landedUrl, destination, caps.ownProfileHref)) {
                emitSpaClicked('menu_popover', landedUrl);
                return { status: 'navigated', method: 'menu_popover', url: landedUrl };
              }
              if (
                (destination === 'groups_discover' ||
                  destination === 'groups_joins' ||
                  destination === 'friends_requests' ||
                  destination === 'friends_suggestions') &&
                (await trySubTab(destination))
              ) {
                const subUrl = safePageUrl(resolvePage(pageSource));
                emitSpaClicked('menu_popover', subUrl);
                return { status: 'navigated', method: 'menu_popover', url: subUrl };
              }
            }
          }
        }
      } finally {
        if (openedMenu) {
          await execOp('spa-close-menu', () =>
            resolvePage(pageSource).keyboard.press('Escape'),
          ).catch(() => {});
          await sleepAbortable(180, signal).catch(() => {});
        }
      }
    }

    if (
      caps.isPageIdentity &&
      (destination === 'groups' ||
        destination === 'groups_discover' ||
        destination === 'groups_joins')
    ) {
      return {
        status: 'unavailable',
        reason: 'GROUPS_UNAVAILABLE',
        url: safePageUrl(resolvePage(pageSource)),
      };
    }

    // Tier 4: Reels theater transition — exit theater to / via Banner/Logo once and retry Tier 1-2
    const startedOnReelsTheater = (() => {
      try {
        return /^\/reel\/[^/?#]+/i.test(new URL(currentUrl).pathname);
      } catch {
        return false;
      }
    })();
    const reelsExitTargets = new Set<string>([
      'friends_requests',
      'friends_suggestions',
      'marketplace',
      'groups',
      'groups_discover',
      'groups_joins',
      'own_profile',
    ]);
    if (startedOnReelsTheater && reelsExitTargets.has(destination)) {
      const clickedHome = await markAndClickSpaLink(
        execOp,
        pageSource,
        guard,
        signal,
        'spa-exit-reel-home',
        async () =>
          (await markTargetInScope(pageSource, 'banner', { kind: 'home' })) ||
          (await resolvePage(pageSource)
            .evaluate((attr) => {
              for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
                old.removeAttribute(attr);
              }
              const logo = Array.from(
                document.querySelectorAll<HTMLAnchorElement>(
                  'a[href="/"], a[href="/home.php"], a[aria-label="Facebook"]',
                ),
              ).find((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.top < 100 && r.left < 260;
              });
              if (!logo) return false;
              logo.setAttribute(attr, '1');
              return true;
            }, FACEBOOK_SPA_NAV_ATTR)
            .catch(() => false)),
      ).catch(() => false);
      if (clickedHome) {
        const onHome = await waitForUrlMatch(
          pageSource,
          guard,
          signal,
          Math.min(timeoutMs, 3_000),
          (u) => matchesDestinationUrl(u, 'home', caps.ownProfileHref),
        );
        if (onHome) {
          await sleepAbortable(350, signal).catch(() => {});
          const refreshedCaps = await probeFacebookNavCapabilities(pageSource).catch(() => caps);
          const tier1Retry = await tryTier1Banner(refreshedCaps);
          if (tier1Retry) return tier1Retry;
          const tier2Retry = await tryTier2LeftNav(refreshedCaps);
          if (tier2Retry) return tier2Retry;
        }
      }
    }
  } else if (destination.kind === 'group_target') {
    const clickedGroup = await markAndClickSpaLink(
      execOp,
      pageSource,
      guard,
      signal,
      'spa-group-target',
      async () =>
        (await markTargetInScope(pageSource, 'left_nav', {
          kind: 'group_target',
          groupId: destination.groupId,
          groupName: destination.groupName,
        })) ||
        (await markTargetInScope(pageSource, 'main', {
          kind: 'group_target',
          groupId: destination.groupId,
          groupName: destination.groupName,
        })),
    ).catch(() => false);

    if (clickedGroup) {
      const landed = await waitForUrlMatch(pageSource, guard, signal, timeoutMs, (u) =>
        matchesDestinationUrl(u, destination, caps.ownProfileHref, opts?.expectedUrlMatch),
      );
      if (landed) {
        const toUrl = safePageUrl(resolvePage(pageSource));
        emitSpaClicked('left_nav', toUrl);
        return { status: 'navigated', method: 'left_nav', url: toUrl };
      }
    }
  }

  // Tier 5: Safe fallback
  if (fallbackUrl) {
    await gotoFallback(execOp, pageSource, guard, fallbackUrl, destination, opts);
  }
  return {
    status: 'navigated',
    method: 'fallback_goto',
    url: safePageUrl(resolvePage(pageSource)),
  };
}

export async function performNaturalSearch(
  execOp: SpaNavExecOp,
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  signal: AbortSignal,
  scope: 'global' | 'marketplace' | 'groups',
  keyword: string,
): Promise<boolean> {
  const query = keyword.trim();
  if (!query) return false;
  await guard();

  const findAndMarkSearchInput = async (): Promise<'input' | 'button' | 'none'> =>
    resolvePage(pageSource).evaluate(
      ({ attr, sc }) => {
        for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
          old.removeAttribute(attr);
        }
        const isAncestorsHidden = (el: Element): boolean => {
          for (
            let cur: Element | null = el;
            cur && cur !== document.documentElement;
            cur = cur.parentElement
          ) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true')
              return true;
            const st = getComputedStyle(cur);
            if (
              st.display === 'none' ||
              st.visibility === 'hidden' ||
              Number.parseFloat(st.opacity || '1') === 0
            ) {
              return true;
            }
          }
          return false;
        };
        const isHidden = (el: Element): boolean => {
          if (isAncestorsHidden(el)) return true;
          const r = el.getBoundingClientRect();
          return r.width <= 0 || r.height <= 0;
        };
        const selectors =
          sc === 'marketplace'
            ? [
                '[role="navigation"] input[type="search"]',
                'main input[type="search"]',
                '[role="main"] input[type="search"]',
                '[role="banner"] input[type="search"]',
                '[role="banner"] input[role="combobox"]',
                '[role="banner"] input',
              ]
            : sc === 'groups'
              ? [
                  '[role="navigation"] input[type="search"]',
                  'main input[type="search"]',
                  '[role="main"] input[type="search"]',
                  '[role="banner"] input[type="search"]',
                  '[role="banner"] input[role="combobox"]',
                  '[role="banner"] input',
                ]
              : [
                  '[role="banner"] input[type="search"]',
                  '[role="banner"] input[role="combobox"]',
                  '[role="banner"] input',
                ];

        for (const sel of selectors) {
          const input = Array.from(document.querySelectorAll<HTMLInputElement>(sel)).find(
            (el) => !isHidden(el) && !el.disabled,
          );
          if (input) {
            input.setAttribute(attr, '1');
            return 'input';
          }
        }
        const banners = Array.from(document.querySelectorAll('[role="banner"]')).filter(
          (b) => !isAncestorsHidden(b),
        );
        const searchBtn = banners
          .flatMap((b) => Array.from(b.querySelectorAll<HTMLElement>('[role="button"], button')))
          .find((b) => {
            if (isHidden(b)) return false;
            const lbl = `${b.getAttribute('aria-label') ?? ''} ${b.textContent ?? ''}`
              .replace(/\s+/g, ' ')
              .trim();
            return /^(?:Search(?:\s+Facebook)?|搜索(?:\s*Facebook)?|搜尋(?:\s*Facebook)?)$/i.test(
              lbl,
            );
          });
        if (searchBtn) {
          searchBtn.setAttribute(attr, '1');
          return 'button';
        }
        return 'none';
      },
      { attr: FACEBOOK_SPA_NAV_ATTR, sc: scope },
    );

  const initialPage = resolvePage(pageSource);
  if (typeof initialPage.url !== 'function' || typeof initialPage.evaluate !== 'function') {
    return false;
  }
  let state = await findAndMarkSearchInput().catch(() => 'none' as const);
  if (state === 'button') {
    await execOp('spa-open-search', async () => {
      await resolvePage(pageSource).locator(SPA_NAV_MARKER_CSS).first().click({ timeout: 3_000 });
    });
    await sleepAbortable(350, signal);
    state = await findAndMarkSearchInput().catch(() => 'none' as const);
  }
  if (state !== 'input') return false;

  const beforeUrl = safePageUrl(resolvePage(pageSource));
  await execOp('spa-natural-search', async () => {
    const activePage = resolvePage(pageSource);
    const loc = activePage.locator(SPA_NAV_MARKER_CSS).first();
    await loc.click({ timeout: 3_000 });
    await activePage.keyboard.press('Control+A').catch(() => {});
    await activePage.keyboard.press('Backspace').catch(() => {});
    for (const ch of Array.from(query)) {
      await guard();
      await activePage.keyboard.type(ch);
      await sleepAbortable(55 + Math.floor(Math.random() * 81), signal);
    }
    await guard();
    await activePage.keyboard.press('Enter');
  });
  await waitForUrlMatch(pageSource, guard, signal, DEFAULT_SPA_TIMEOUT_MS, (u) => u !== beforeUrl);
  await sleepAbortable(450, signal);
  return true;
}

export async function returnToHomeSmoothly(
  execOp: SpaNavExecOp,
  pageSource: SpaNavPageSource,
  guard: SpaNavGuard,
  signal: AbortSignal,
  opts?: SpaNavigateOptions,
): Promise<SpaNavigateResult> {
  const result = await navigateViaFacebookUI(execOp, pageSource, guard, signal, 'home', opts);
  await sleepAbortable(1_000 + Math.floor(Math.random() * 1_000), signal);
  return result;
}
