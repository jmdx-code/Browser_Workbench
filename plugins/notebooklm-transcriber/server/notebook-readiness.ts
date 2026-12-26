import type {
  PluginBrowserSessionHandle,
  PluginHostSdk,
  PluginTabWorkerFacade,
} from '../../../src/shared/plugin-sdk.js';
import type { NotebookPageContext, NotebookSessionContext } from './notebook-driver.js';
import {
  NOTEBOOK_RPC,
  buildPollNotebookPayload,
  extractWrbPayload,
  parsePollNotebookSources,
} from './notebook-protocol.js';
import {
  type NotebookCarrierStatus,
  buildNotebookUrl,
  isNotebookLandingUrl,
  isNotebookLmUrl,
  parseNotebookId,
} from './types.js';

export const NOTEBOOKLM_URL_PREFIXES = [
  'https://notebooklm.google.com',
  'https://notebook.google.com',
] as const;

export const NOTEBOOK_WORKER_KEY = 'notebooklm-transcriber--notebook';

export interface EnsureNotebookReadyResult {
  status: NotebookCarrierStatus;
  profileId: string;
  notebookId: string;
  notebookUrl: string;
  tabId: number;
  tabTitle: string;
  googleEmail: string;
  sourceCount?: number;
  lastError?: string;
}

export interface NotebookReadinessDeps {
  host: PluginHostSdk;
  managedNotebookTabs: Map<string, number>;
  trackOwnedTab?: (profileId: string, tabId: number) => void;
  withNotebookSession: <T>(
    opts: {
      profileId: string;
      notebookId: string;
      preferredTabId?: number;
      signal: AbortSignal;
      purpose: string;
    },
    work: (ctxSession: NotebookSessionContext) => Promise<T>,
  ) => Promise<T>;
  readPageContext: (
    session: PluginBrowserSessionHandle,
    notebookId: string,
  ) => Promise<NotebookPageContext>;
  pollSources: (
    session: PluginBrowserSessionHandle,
    ctx: NotebookPageContext,
    notebookId: string,
  ) => Promise<unknown>;
  setRefresher: (
    session: PluginBrowserSessionHandle,
    refresher: (forceRefresh?: boolean) => Promise<NotebookPageContext>,
  ) => void;
  clearRefresher: (session: PluginBrowserSessionHandle) => void;
}

interface WorkerReadContextResult {
  ok: boolean;
  url: string;
  title: string;
  notebookId: string;
  at: string;
  bl: string;
  sid: string;
  authUser: string;
  hl: string;
  email: string;
  domSourceCount: number;
}

function resolveOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return 'https://notebooklm.google.com';
  }
}

async function ensureReadyViaTabWorker(
  workers: PluginTabWorkerFacade,
  deps: NotebookReadinessDeps,
  params: {
    profileId: string;
    preferredNotebookId?: string;
    rememberedNotebookId?: string;
    signal: AbortSignal;
  },
): Promise<EnsureNotebookReadyResult> {
  const existingTabs =
    (await deps.host.browser?.listTabs?.(params.profileId).catch(() => [])) ?? [];
  const openNotebookTabs = existingTabs.filter(
    (t) => isNotebookLmUrl(t.url) && Boolean(parseNotebookId(t.url)),
  );
  const preferredId = (params.preferredNotebookId ?? '').trim();
  const matchedOpenTab =
    (preferredId
      ? openNotebookTabs.find((t) => parseNotebookId(t.url) === preferredId)
      : undefined) ?? openNotebookTabs[0];
  const homeTab = existingTabs.find((t) => isNotebookLmUrl(t.url) && !t.url.includes('/notebook/'));
  const rememberedId = preferredId || (params.rememberedNotebookId ?? '').trim();
  const initialUrl = rememberedId
    ? buildNotebookUrl(rememberedId)
    : 'https://notebooklm.google.com/';

  let capturedTabId = matchedOpenTab?.tabId ?? homeTab?.tabId ?? 0;
  let capturedTitle = matchedOpenTab?.title ?? homeTab?.title ?? '';

  try {
    const ensureOpts = matchedOpenTab
      ? {
          profileId: params.profileId,
          workerKey: NOTEBOOK_WORKER_KEY,
          tabId: matchedOpenTab.tabId,
          matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
          reuseExisting: true,
          openIfMissing: true,
          active: true,
          preventDiscard: true,
          loadTimeoutMs: 40_000,
          allowAutoLaunch: false,
          signal: params.signal,
        }
      : homeTab && !rememberedId
        ? {
            profileId: params.profileId,
            workerKey: NOTEBOOK_WORKER_KEY,
            tabId: homeTab.tabId,
            matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
            reuseExisting: true,
            openIfMissing: true,
            active: true,
            preventDiscard: true,
            loadTimeoutMs: 40_000,
            allowAutoLaunch: false,
            signal: params.signal,
          }
        : {
            profileId: params.profileId,
            workerKey: NOTEBOOK_WORKER_KEY,
            url: initialUrl,
            matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
            reuseExisting: !rememberedId,
            openIfMissing: true,
            active: true,
            preventDiscard: true,
            loadTimeoutMs: 40_000,
            allowAutoLaunch: false,
            signal: params.signal,
          };

    const handle = await workers.ensure(ensureOpts);
    capturedTabId = handle.tabId;
    capturedTitle = handle.title;
    if (handle.created && handle.tabId > 0) {
      deps.managedNotebookTabs.set(params.profileId, handle.tabId);
      deps.trackOwnedTab?.(params.profileId, handle.tabId);
    }
    if (
      handle.url.toLowerCase().includes('accounts.google.com') ||
      isNotebookLandingUrl(handle.url)
    ) {
      throw Object.assign(
        new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号'),
        {
          code: 'LOGIN_REQUIRED',
        },
      );
    }

    let ctx = await handle.call<WorkerReadContextResult>(
      'readContext',
      { waitForTokenMs: 12_000, requireToken: false },
      { timeoutMs: 20_000, signal: params.signal },
    );
    let nbId = ctx.notebookId || parseNotebookId(ctx.url) || '';
    if (!nbId) {
      const opened = await handle.call<{ notebookId: string; url: string }>(
        'openOrCreateNotebook',
        {
          ...(preferredId ? { preferredNotebookId: preferredId } : {}),
          timeoutMs: 25_000,
        },
        { timeoutMs: 30_000, signal: params.signal },
      );
      nbId = opened.notebookId;
      ctx = await handle.call<WorkerReadContextResult>(
        'readContext',
        { waitForTokenMs: 15_000, requireToken: true },
        { timeoutMs: 22_000, signal: params.signal },
      );
    } else if (!ctx.at) {
      ctx = await handle.call<WorkerReadContextResult>(
        'readContext',
        { waitForTokenMs: 15_000, requireToken: true },
        { timeoutMs: 22_000, signal: params.signal },
      );
    }

    let sourceCount = ctx.domSourceCount;
    try {
      const pollRes = await handle.call<{ status: number; ok: boolean; text: string }>(
        'batchExecute',
        {
          rpcId: NOTEBOOK_RPC.pollNotebook,
          payloadJson: JSON.stringify(buildPollNotebookPayload(nbId)),
          sourcePath: `/notebook/${nbId}`,
          notebookId: nbId,
          at: ctx.at,
          bl: ctx.bl,
          sid: ctx.sid,
          hl: ctx.hl,
        },
        { timeoutMs: 25_000, signal: params.signal },
      );
      if (pollRes.ok) {
        const pollData = extractWrbPayload(pollRes.text, NOTEBOOK_RPC.pollNotebook);
        if (pollData !== null && pollData !== undefined) {
          sourceCount = parsePollNotebookSources(pollData).length;
        }
      }
    } catch {
      // Fallback to DOM source count if poll RPC returns transient null on brand-new notebook
    }

    const origin = resolveOrigin(ctx.url || handle.url);
    return {
      status: 'ready',
      profileId: params.profileId,
      notebookId: nbId,
      notebookUrl: buildNotebookUrl(nbId, origin),
      tabId: handle.tabId,
      tabTitle: ctx.title || capturedTitle,
      googleEmail: ctx.email,
      sourceCount,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '').toUpperCase()
        : '';
    let status: NotebookCarrierStatus = 'error';
    if (code === 'LOGIN_REQUIRED' || msg.includes('LOGIN_REQUIRED')) status = 'login_required';
    else if (code === 'VERIFICATION_REQUIRED' || msg.includes('VERIFICATION_REQUIRED')) {
      status = 'verification_required';
    }
    return {
      status,
      profileId: params.profileId,
      notebookId: preferredId || '',
      notebookUrl: preferredId ? buildNotebookUrl(preferredId) : '',
      tabId: capturedTabId,
      tabTitle: capturedTitle,
      googleEmail: '',
      lastError: msg,
    };
  }
}

async function verifyOpenedNotebookTabLegacy(
  deps: NotebookReadinessDeps,
  params: {
    profileId: string;
    notebookId: string;
    tabId: number;
    signal: AbortSignal;
  },
): Promise<EnsureNotebookReadyResult> {
  let resolvedSourceCount = 0;
  let resolvedTitle = '';
  let resolvedEmail = '';
  await deps.withNotebookSession(
    {
      profileId: params.profileId,
      notebookId: params.notebookId,
      preferredTabId: params.tabId,
      signal: params.signal,
      purpose: `notebooklm:verify-${params.notebookId}`,
    },
    async (ctxSession) => {
      if (!ctxSession.session) {
        throw new Error('LEGACY_SESSION_UNAVAILABLE');
      }
      const ctx = await ctxSession.ensureContext();
      const pollData = await deps.pollSources(ctxSession.session, ctx, params.notebookId);
      const sources = parsePollNotebookSources(pollData);
      resolvedSourceCount =
        pollData !== null && pollData !== undefined ? sources.length : ctx.sourceCount;
      resolvedTitle = await ctxSession.session.page.title().catch(() => '');
      resolvedEmail = await ctxSession.session.page
        .evaluate(() => {
          const wiz =
            (window as unknown as { WIZ_global_data?: Record<string, unknown> }).WIZ_global_data ??
            {};
          const raw = typeof wiz['oPEP7c'] === 'string' ? wiz['oPEP7c'].trim() : '';
          return /@/.test(raw) ? raw : '';
        })
        .catch(() => '');
    },
  );
  return {
    status: 'ready',
    profileId: params.profileId,
    notebookId: params.notebookId,
    notebookUrl: buildNotebookUrl(params.notebookId),
    tabId: params.tabId,
    tabTitle: resolvedTitle,
    googleEmail: resolvedEmail,
    sourceCount: resolvedSourceCount,
  };
}

async function openOrCreateNotebookFromHomeLegacy(
  session: PluginBrowserSessionHandle,
): Promise<string> {
  const deadline = Date.now() + 20_000;
  let clicked = false;
  while (Date.now() < deadline) {
    session.guard();
    const currentUrl = session.page.url();
    if (currentUrl.includes('accounts.google.com') || isNotebookLandingUrl(currentUrl)) {
      throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
    }
    const existingNb = parseNotebookId(currentUrl);
    if (existingNb) {
      return existingNb;
    }

    const probe = await session.page.evaluate(() => {
      const bodyText = document.body ? document.body.innerText.slice(0, 1200) : '';
      if (/captcha|verify you are human|unusual traffic/i.test(bodyText)) {
        return { action: 'verification' as const, href: '' };
      }
      const links = Array.from(document.querySelectorAll('a[href*="/notebook/"]'));
      for (const link of links) {
        const href = link.getAttribute('href') || '';
        if (/\/notebook\/[a-zA-Z0-9_-]{8,}/.test(href)) {
          return { action: 'link' as const, href };
        }
      }
      const projectCard = document.querySelector<HTMLElement>(
        '.project-button, project-button, [data-project-id]',
      );
      if (projectCard) {
        const pid = projectCard.getAttribute('data-project-id');
        if (pid && /^[a-zA-Z0-9_-]{8,}$/.test(pid)) {
          return { action: 'link' as const, href: `/notebook/${pid}` };
        }
      }
      return { action: 'none' as const, href: '' };
    });

    if (probe.action === 'verification') {
      throw new Error('VERIFICATION_REQUIRED: NotebookLM 页面触发人机校验，请人工完成后重试');
    }
    if (probe.action === 'link' && probe.href) {
      const target = probe.href.startsWith('http')
        ? probe.href
        : `https://notebooklm.google.com${probe.href.startsWith('/') ? '' : '/'}${probe.href}`;
      await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const nb = parseNotebookId(session.page.url()) ?? parseNotebookId(probe.href);
      if (nb) return nb;
    }

    if (!clicked) {
      clicked = await session.page.evaluate(() => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        );
        const createBtn = buttons.find((el) => {
          const text = `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`.trim();
          return /create\s*(?:new\s*)?notebook|new\s*notebook|create\s*new|新建笔记本|创建笔记本|新建/i.test(
            text,
          );
        });
        if (createBtn) {
          createBtn.click();
          return true;
        }
        const cardBtn = document.querySelector<HTMLElement>(
          '.create-new-button, button.create-button, .project-button, project-button',
        );
        if (cardBtn) {
          cardBtn.click();
          return true;
        }
        return false;
      });
    }

    await session.page.waitForTimeout(800);
  }
  return '';
}

export async function ensureNotebookReadyFlow(
  deps: NotebookReadinessDeps,
  params: {
    profileId: string;
    preferredNotebookId?: string;
    rememberedNotebookId?: string;
    signal: AbortSignal;
  },
): Promise<EnsureNotebookReadyResult> {
  const workers = deps.host.workers;
  if (workers?.isSupported(params.profileId)) {
    return ensureReadyViaTabWorker(workers, deps, params);
  }

  const existingTabs =
    (await deps.host.browser?.listTabs?.(params.profileId).catch(() => [])) ?? [];
  const existingIdsBefore = new Set(existingTabs.map((t) => t.tabId));

  const openNotebookTabs = existingTabs.filter((t) => {
    const nb = parseNotebookId(t.url);
    return Boolean(nb && isNotebookLmUrl(t.url));
  });

  const preferredId = (params.preferredNotebookId ?? '').trim();
  const matchedOpenTab =
    (preferredId
      ? openNotebookTabs.find((t) => parseNotebookId(t.url) === preferredId)
      : undefined) ?? openNotebookTabs[0];

  const classifyFailure = (err: unknown): EnsureNotebookReadyResult => {
    const msg = err instanceof Error ? err.message : String(err);
    let status: NotebookCarrierStatus = 'error';
    if (msg.includes('LOGIN_REQUIRED')) status = 'login_required';
    else if (msg.includes('VERIFICATION_REQUIRED')) status = 'verification_required';
    return {
      status,
      profileId: params.profileId,
      notebookId: preferredId || '',
      notebookUrl: preferredId ? buildNotebookUrl(preferredId) : '',
      tabId: matchedOpenTab?.tabId ?? 0,
      tabTitle: matchedOpenTab?.title ?? '',
      googleEmail: '',
      lastError: msg,
    };
  };

  if (matchedOpenTab) {
    const nbId = parseNotebookId(matchedOpenTab.url) ?? preferredId;
    try {
      return await verifyOpenedNotebookTabLegacy(deps, {
        profileId: params.profileId,
        notebookId: nbId,
        tabId: matchedOpenTab.tabId,
        signal: params.signal,
      });
    } catch (err) {
      return classifyFailure(err);
    }
  }

  const homeTab = existingTabs.find((t) => isNotebookLmUrl(t.url) && !t.url.includes('/notebook/'));
  const rememberedId = preferredId || (params.rememberedNotebookId ?? '').trim();
  const initialUrl = rememberedId
    ? buildNotebookUrl(rememberedId)
    : 'https://notebooklm.google.com/';

  let resolvedNotebookId = '';
  let resolvedSourceCount = 0;
  let resolvedTitle = '';
  let resolvedEmail = '';

  try {
    await deps.host.browser.withSession(
      {
        profileId: params.profileId,
        initialUrl,
        reuseTabId: homeTab?.tabId,
        skipInitialGotoIfReused: Boolean(homeTab && !rememberedId),
        keepTabOpen: true,
        foreground: false,
        allowAutoLaunch: false,
        closeBrowserOnFinish: false,
        signal: params.signal,
        purpose: `notebooklm:ensure-ready-${params.profileId}`,
      },
      async (session) => {
        session.guard();
        await session.page.waitForTimeout(1500);
        const urlNow = session.page.url();
        if (urlNow.includes('accounts.google.com') || isNotebookLandingUrl(urlNow)) {
          throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
        }

        let activeNbId = parseNotebookId(urlNow) ?? '';
        if (!activeNbId) {
          activeNbId = await openOrCreateNotebookFromHomeLegacy(session);
        }

        if (!activeNbId) {
          throw new Error(
            'NOTEBOOK_NOT_FOUND: 无法在 NotebookLM 首页自动打开或新建笔记本，请手动打开一个笔记本后重试',
          );
        }

        let ctx = await deps.readPageContext(session, activeNbId);
        deps.setRefresher(session, async () => {
          ctx = await deps.readPageContext(session, activeNbId);
          return ctx;
        });
        try {
          const pollData = await deps.pollSources(session, ctx, activeNbId);
          const sources = parsePollNotebookSources(pollData);
          resolvedNotebookId = activeNbId;
          resolvedSourceCount =
            pollData !== null && pollData !== undefined ? sources.length : ctx.sourceCount;
          resolvedTitle = await session.page.title().catch(() => '');
          resolvedEmail = await session.page
            .evaluate(() => {
              const wiz =
                (window as unknown as { WIZ_global_data?: Record<string, unknown> })
                  .WIZ_global_data ?? {};
              const raw = typeof wiz['oPEP7c'] === 'string' ? wiz['oPEP7c'].trim() : '';
              if (/@/.test(raw)) return raw;
              const el = document.querySelector('[aria-label*="@"]');
              const m = (el?.getAttribute('aria-label') ?? '').match(
                /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
              );
              return m?.[0] ?? '';
            })
            .catch(() => '');
        } finally {
          deps.clearRefresher(session);
        }
      },
    );
  } catch (err) {
    return classifyFailure(err);
  }

  const afterTabs = (await deps.host.browser?.listTabs?.(params.profileId).catch(() => [])) ?? [];
  const targetTab =
    afterTabs.find((t) => parseNotebookId(t.url) === resolvedNotebookId) ??
    afterTabs.find((t) => t.tabId === homeTab?.tabId);
  const tabId = targetTab?.tabId ?? 0;
  if (tabId > 0 && !existingIdsBefore.has(tabId)) {
    deps.managedNotebookTabs.set(params.profileId, tabId);
  }

  return {
    status: 'ready',
    profileId: params.profileId,
    notebookId: resolvedNotebookId,
    notebookUrl: buildNotebookUrl(resolvedNotebookId),
    tabId,
    tabTitle: targetTab?.title || resolvedTitle,
    googleEmail: resolvedEmail,
    sourceCount: resolvedSourceCount,
  };
}
