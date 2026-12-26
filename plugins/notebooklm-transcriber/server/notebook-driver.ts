import type {
  PluginBrowserSessionHandle,
  PluginBrowserSessionOptions,
  PluginHostSdk,
} from '../../../src/shared/plugin-sdk.js';
import { translateBatchInNotebookChatDom } from './notebook-chat-dom.js';
import {
  NOTEBOOK_RPC,
  buildAddYoutubeSourcePayload,
  buildBatchExecuteFormBody,
  buildBatchExecuteQuery,
  buildCreateSourcePayload,
  buildDeleteSourcePayload,
  buildGetTranscriptPayload,
  buildPollNotebookPayload,
  buildResumableUploadStartHeaders,
  extractCreatedSourceId,
  extractStreamChatText,
  extractWrbPayload,
  flattenTranscriptFromHizoJc,
  parsePollNotebookSources,
} from './notebook-protocol.js';
import {
  type EnsureNotebookReadyResult,
  NOTEBOOKLM_URL_PREFIXES,
  NOTEBOOK_WORKER_KEY,
  ensureNotebookReadyFlow,
} from './notebook-readiness.js';
import {
  buildBatchTranslationPrompt,
  extractJsonArrayCandidates,
  mergeBatchTranslationPayload,
  normalizeSourceName,
  stripNotebookLmCitations,
  type BatchTranslationSourceItem,
} from './translation-protocol.js';
import { buildNotebookUrl, isNotebookLmUrl, parseNotebookId } from './types.js';

export type { EnsureNotebookReadyResult };

export interface NotebookPageContext {
  atToken: string;
  bl: string;
  fsid: string;
  authUser: string;
  hl: string;
  sourceCount: number;
}

export interface NotebookUploadSession {
  sourceId: string;
  uploadUrl: string;
  context: NotebookPageContext;
}

export interface NotebookWorkerSessionRef {
  readonly profileId: string;
  readonly tabId: number;
  readonly notebookId: string;
  readonly signal: AbortSignal;
}

export interface NotebookSessionContext {
  readonly session?: PluginBrowserSessionHandle;
  readonly worker?: NotebookWorkerSessionRef;
  ensureContext: (forceRefresh?: boolean) => Promise<NotebookPageContext>;
  resetContextCache: () => void;
}

interface WorkerReadContextResponse {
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

function extractWorkerErrorCode(
  err: unknown,
): 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED' | 'TAB_CLOSED' | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '').toUpperCase();
    if (code === 'LOGIN_REQUIRED' || code === 'VERIFICATION_REQUIRED' || code === 'TAB_CLOSED') {
      return code;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('LOGIN_REQUIRED')) return 'LOGIN_REQUIRED';
  if (msg.includes('VERIFICATION_REQUIRED')) return 'VERIFICATION_REQUIRED';
  if (msg.includes('TAB_CLOSED')) return 'TAB_CLOSED';
  return null;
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

export class NotebookDriver {
  private reqCounter = 100000;
  private readonly managedNotebookTabs = new Map<string, number>();
  private readonly ownedTabKeys = new Set<string>();
  private readonly tabByNotebookKey = new Map<string, number>();
  private readonly sessionContextRefreshers = new WeakMap<
    PluginBrowserSessionHandle,
    (forceRefresh?: boolean) => Promise<NotebookPageContext>
  >();

  constructor(
    private readonly host: PluginHostSdk,
    private readonly onGoogleEmail?: (profileId: string, email: string) => void,
  ) {}

  isOwnedTab(profileId: string, tabId: number): boolean {
    return (
      this.ownedTabKeys.has(`${profileId}::${tabId}`) ||
      this.managedNotebookTabs.get(profileId) === tabId
    );
  }

  private trackOwnedTab(profileId: string, tabId: number): void {
    if (tabId > 0) {
      this.ownedTabKeys.add(`${profileId}::${tabId}`);
    }
  }

  async dispose(): Promise<void> {
    const toClose = new Map<string, Set<number>>();
    for (const [profileId, tabId] of this.managedNotebookTabs.entries()) {
      const set = toClose.get(profileId) ?? new Set<number>();
      set.add(tabId);
      toClose.set(profileId, set);
    }
    for (const key of this.ownedTabKeys) {
      const sep = key.lastIndexOf('::');
      if (sep <= 0) continue;
      const profileId = key.slice(0, sep);
      const tabId = Number(key.slice(sep + 2));
      if (Number.isFinite(tabId) && tabId > 0) {
        const set = toClose.get(profileId) ?? new Set<number>();
        set.add(tabId);
        toClose.set(profileId, set);
      }
    }
    for (const [profileId, tabIds] of toClose.entries()) {
      for (const tabId of tabIds) {
        await this.host.browser?.closeTab?.(profileId, tabId).catch(() => false);
      }
    }
    this.managedNotebookTabs.clear();
    this.ownedTabKeys.clear();
    this.tabByNotebookKey.clear();
  }

  private nextReqId(): number {
    this.reqCounter += 1000;
    return this.reqCounter;
  }

  private reportWorkerError(profileId: string, err: unknown, tabId?: number): void {
    const code = extractWorkerErrorCode(err);
    if (!code) return;
    const msg = err instanceof Error ? err.message : String(err);
    this.host.services?.reportStatus({
      profileId,
      serviceId: 'notebooklm',
      status: 'error',
      errorCode: code,
      message: msg,
      ...(typeof tabId === 'number' && tabId > 0 ? { tabId } : {}),
    });
  }

  private async callNotebookWorker<T>(
    ref: NotebookWorkerSessionRef,
    method: string,
    params: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const workers = this.host.workers;
    if (!workers) {
      throw new Error('CAPABILITY_MISSING: TabWorker 服务不可用');
    }
    try {
      return await workers.call<T>({
        profileId: ref.profileId,
        tabId: ref.tabId,
        workerKey: NOTEBOOK_WORKER_KEY,
        method,
        params,
        timeoutMs,
        signal: ref.signal,
      });
    } catch (err) {
      const code = extractWorkerErrorCode(err);
      if (code === 'TAB_CLOSED') {
        this.tabByNotebookKey.delete(`${ref.profileId}::${ref.notebookId}`);
        this.ownedTabKeys.delete(`${ref.profileId}::${ref.tabId}`);
      }
      this.reportWorkerError(ref.profileId, err, ref.tabId);
      throw err;
    }
  }

  private async ensureWorkerForNotebook(opts: {
    profileId: string;
    notebookId: string;
    preferredTabId?: number;
    signal: AbortSignal;
  }): Promise<NotebookWorkerSessionRef> {
    const workers = this.host.workers;
    if (!workers) {
      throw new Error('CAPABILITY_MISSING: TabWorker 服务不可用');
    }
    const nbKey = `${opts.profileId}::${opts.notebookId}`;
    const tabs = (await this.host.browser?.listTabs?.(opts.profileId).catch(() => [])) ?? [];
    const matchingTabs = tabs.filter(
      (t) => isNotebookLmUrl(t.url) && parseNotebookId(t.url) === opts.notebookId,
    );
    const cachedTabId = this.tabByNotebookKey.get(nbKey);
    const matchedTab =
      (opts.preferredTabId !== undefined
        ? matchingTabs.find((t) => t.tabId === opts.preferredTabId)
        : undefined) ??
      (cachedTabId !== undefined ? matchingTabs.find((t) => t.tabId === cachedTabId) : undefined) ??
      matchingTabs[0];

    let handle = null;
    if (matchedTab) {
      try {
        handle = await workers.ensure({
          profileId: opts.profileId,
          workerKey: NOTEBOOK_WORKER_KEY,
          tabId: matchedTab.tabId,
          matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
          reuseExisting: true,
          openIfMissing: true,
          active: false,
          preventDiscard: true,
          loadTimeoutMs: 40_000,
          allowAutoLaunch: false,
          signal: opts.signal,
        });
      } catch (err) {
        const code = extractWorkerErrorCode(err);
        if (code !== 'TAB_CLOSED') {
          this.reportWorkerError(opts.profileId, err, matchedTab.tabId);
          throw err;
        }
        this.tabByNotebookKey.delete(nbKey);
      }
    }

    if (!handle) {
      try {
        handle = await workers.ensure({
          profileId: opts.profileId,
          workerKey: NOTEBOOK_WORKER_KEY,
          url: buildNotebookUrl(opts.notebookId),
          matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
          reuseExisting: false,
          openIfMissing: true,
          active: false,
          preventDiscard: true,
          loadTimeoutMs: 40_000,
          allowAutoLaunch: false,
          signal: opts.signal,
        });
      } catch (err) {
        this.reportWorkerError(opts.profileId, err);
        throw err;
      }
    }

    if (handle.created && handle.tabId > 0) {
      this.trackOwnedTab(opts.profileId, handle.tabId);
    }
    if (handle.url.includes('accounts.google.com')) {
      const loginErr = new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
      this.reportWorkerError(opts.profileId, loginErr, handle.tabId);
      throw loginErr;
    }
    this.tabByNotebookKey.set(nbKey, handle.tabId);
    return {
      profileId: opts.profileId,
      tabId: handle.tabId,
      notebookId: opts.notebookId,
      signal: opts.signal,
    };
  }

  async withNotebookSession<T>(
    opts: {
      profileId: string;
      notebookId: string;
      preferredTabId?: number;
      signal: AbortSignal;
      purpose: string;
    },
    work: (ctxSession: NotebookSessionContext) => Promise<T>,
  ): Promise<T> {
    if (this.host.workers?.isSupported(opts.profileId)) {
      const workerRef = await this.ensureWorkerForNotebook(opts);
      let cachedContext: NotebookPageContext | null = null;
      const ensureContext = async (forceRefresh = false): Promise<NotebookPageContext> => {
        if (!cachedContext || forceRefresh) {
          cachedContext = await this.readWorkerContext(workerRef);
        }
        return cachedContext;
      };
      const resetContextCache = (): void => {
        cachedContext = null;
      };
      return work({ worker: workerRef, ensureContext, resetContextCache });
    }

    const tabs = (await this.host.browser?.listTabs?.(opts.profileId).catch(() => [])) ?? [];
    const matchingTabs = tabs.filter((t) => t.url.includes(`/notebook/${opts.notebookId}`));
    const match =
      (opts.preferredTabId !== undefined
        ? matchingTabs.find((t) => t.tabId === opts.preferredTabId)
        : undefined) ?? matchingTabs[0];

    const sessionOptions: PluginBrowserSessionOptions = match
      ? {
          profileId: opts.profileId,
          initialUrl: buildNotebookUrl(opts.notebookId),
          reuseTabId: match.tabId,
          skipInitialGotoIfReused: true,
          keepTabOpen: true,
          foreground: false,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal: opts.signal,
          purpose: opts.purpose,
        }
      : {
          profileId: opts.profileId,
          initialUrl: buildNotebookUrl(opts.notebookId),
          keepTabOpen: false,
          foreground: false,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal: opts.signal,
          purpose: opts.purpose,
        };

    return this.host.browser.withSession(sessionOptions, async (session) => {
      let cachedContext: NotebookPageContext | null = null;
      const ensureContext = async (forceRefresh = false): Promise<NotebookPageContext> => {
        if (!cachedContext || forceRefresh) {
          cachedContext = await this.readPageContextLegacy(session, opts.notebookId);
        }
        return cachedContext;
      };
      const resetContextCache = (): void => {
        cachedContext = null;
      };
      this.sessionContextRefreshers.set(session, ensureContext);
      try {
        return await work({ session, ensureContext, resetContextCache });
      } finally {
        this.sessionContextRefreshers.delete(session);
      }
    });
  }

  private async readWorkerContext(ref: NotebookWorkerSessionRef): Promise<NotebookPageContext> {
    const res = await this.callNotebookWorker<WorkerReadContextResponse>(
      ref,
      'readContext',
      { waitForTokenMs: 15_000, requireToken: true },
      25_000,
    );
    if (res.email) {
      this.onGoogleEmail?.(ref.profileId, res.email);
    }
    return {
      atToken: res.at,
      bl: res.bl || 'boq_labs-tailwind-frontend_20260101.00_p0',
      fsid: res.sid || '0',
      authUser: res.authUser || '0',
      hl: res.hl || 'zh-CN',
      sourceCount: res.domSourceCount,
    };
  }

  private async readPageContextLegacy(
    session: PluginBrowserSessionHandle,
    notebookId: string,
  ): Promise<NotebookPageContext> {
    const url = buildNotebookUrl(notebookId);
    const currentUrl = session.page.url();
    if (currentUrl.includes('accounts.google.com')) {
      throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
    }
    if (!currentUrl.includes(`/notebook/${notebookId}`)) {
      await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      if (session.page.url().includes('accounts.google.com')) {
        throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
      }
    }

    const inspectDomContext = async () =>
      session.page.evaluate(() => {
        const href = window.location.href;
        const title = document.title;
        const bodyText = document.body ? document.body.innerText.slice(0, 1200) : '';
        const wiz =
          (window as unknown as { WIZ_global_data?: Record<string, unknown> }).WIZ_global_data ??
          {};
        const atToken = typeof wiz['SNlM0e'] === 'string' ? wiz['SNlM0e'] : '';
        const bl = typeof wiz['cfb2h'] === 'string' ? wiz['cfb2h'] : '';
        const fsid =
          wiz['FdrFJe'] !== undefined && wiz['FdrFJe'] !== null ? String(wiz['FdrFJe']) : '';
        const authUser =
          wiz['qDCSke'] !== undefined && wiz['qDCSke'] !== null ? String(wiz['qDCSke']) : '0';
        const hl = typeof wiz['QrtxK'] === 'string' ? wiz['QrtxK'] : 'zh-CN';
        let googleEmail = typeof wiz['oPEP7c'] === 'string' ? wiz['oPEP7c'].trim() : '';
        if (!/@/.test(googleEmail)) {
          const els = Array.from(document.querySelectorAll('[aria-label*="@"]'));
          for (const el of els) {
            const match = (el.getAttribute('aria-label') ?? '').match(
              /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
            );
            if (match?.[0]) {
              googleEmail = match[0];
              break;
            }
          }
        }
        const sourceNodes = Array.from(
          document.querySelectorAll(
            '[data-source-id], [aria-label*="source" i], .source-item-container',
          ),
        );
        return {
          href,
          title,
          bodyText,
          atToken,
          bl,
          fsid,
          authUser,
          hl,
          googleEmail,
          sourceCount: sourceNodes.length,
        };
      });

    let check = await inspectDomContext();
    const tokenDeadline = Date.now() + 15_000;
    while (!check.atToken && Date.now() < tokenDeadline) {
      if (check.href.includes('accounts.google.com') || /Sign in|登录/i.test(check.title)) {
        throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
      }
      if (/captcha|verify you are human|unusual traffic/i.test(check.bodyText)) {
        throw new Error('VERIFICATION_REQUIRED: NotebookLM 页面触发人机校验，请人工完成后重试');
      }
      session.guard();
      await session.page.waitForTimeout(500);
      session.guard();
      check = await inspectDomContext();
    }

    if (check.googleEmail) {
      this.onGoogleEmail?.(session.profileId, check.googleEmail);
    }
    if (check.href.includes('accounts.google.com') || /Sign in|登录/i.test(check.title)) {
      throw new Error('LOGIN_REQUIRED: 当前浏览器尚未登录 Google / NotebookLM 账号');
    }
    if (/captcha|verify you are human|unusual traffic/i.test(check.bodyText)) {
      throw new Error('VERIFICATION_REQUIRED: NotebookLM 页面触发人机校验，请人工完成后重试');
    }
    if (!check.atToken) {
      throw new Error(
        'NOTEBOOK_CONTEXT_MISSING: 未读取到 NotebookLM SNlM0e 会话令牌，请确认笔记本链接有效且已登录',
      );
    }

    return {
      atToken: check.atToken,
      bl: check.bl || 'boq_labs-tailwind-frontend_20260101.00_p0',
      fsid: check.fsid || '0',
      authUser: check.authUser || '0',
      hl: check.hl || 'zh-CN',
      sourceCount: check.sourceCount,
    };
  }

  private async runRpcInPageLegacy(
    session: PluginBrowserSessionHandle,
    ctx: NotebookPageContext,
    notebookId: string,
    rpcId: (typeof NOTEBOOK_RPC)[keyof typeof NOTEBOOK_RPC],
    payload: unknown[],
  ): Promise<unknown> {
    session.guard();
    const queryUrl = buildBatchExecuteQuery({
      rpcId,
      projectId: notebookId,
      bl: ctx.bl,
      fsid: ctx.fsid,
      hl: ctx.hl,
      reqId: this.nextReqId(),
    });
    const formBody = buildBatchExecuteFormBody(rpcId, payload, ctx.atToken);
    const rawText = await session.page.evaluate(
      async ({ reqUrl, body }) => {
        const resp = await fetch(reqUrl, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'X-Same-Domain': '1',
          },
          body,
        });
        if (!resp.ok) {
          throw new Error(`HTTP_${resp.status}`);
        }
        return await resp.text();
      },
      { reqUrl: queryUrl, body: formBody },
    );
    return extractWrbPayload(rawText, rpcId);
  }

  private async runRpc(
    ctxSession: NotebookSessionContext,
    ctx: NotebookPageContext,
    notebookId: string,
    rpcId: (typeof NOTEBOOK_RPC)[keyof typeof NOTEBOOK_RPC],
    payload: unknown[],
  ): Promise<unknown> {
    const attempt = async (activeCtx: NotebookPageContext): Promise<unknown> => {
      if (ctxSession.worker) {
        const res = await this.callNotebookWorker<{ status: number; ok: boolean; text: string }>(
          ctxSession.worker,
          'batchExecute',
          {
            rpcId,
            payloadJson: JSON.stringify(payload),
            sourcePath: `/notebook/${notebookId}`,
            notebookId,
            at: activeCtx.atToken,
            bl: activeCtx.bl,
            sid: activeCtx.fsid,
            hl: activeCtx.hl,
            reqId: this.nextReqId(),
          },
          30_000,
        );
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        return extractWrbPayload(res.text, rpcId);
      }
      if (!ctxSession.session) {
        throw new Error('NOTEBOOK_SESSION_UNAVAILABLE');
      }
      return this.runRpcInPageLegacy(ctxSession.session, activeCtx, notebookId, rpcId, payload);
    };

    const retryableNullRpc = rpcId !== NOTEBOOK_RPC.deleteSource;
    try {
      const first = await attempt(ctx);
      if (first !== null && first !== undefined) {
        return first;
      }
      if (retryableNullRpc) {
        const freshCtx = await ctxSession.ensureContext(true);
        Object.assign(ctx, freshCtx);
        return await attempt(freshCtx);
      }
      return first;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP_400') || msg.includes('HTTP_401') || msg.includes('HTTP_403')) {
        const freshCtx = await ctxSession.ensureContext(true);
        Object.assign(ctx, freshCtx);
        return await attempt(freshCtx);
      }
      throw err;
    }
  }

  async probeGoogleEmail(profileId: string, signal: AbortSignal): Promise<string> {
    const workers = this.host.workers;
    if (!workers?.isSupported(profileId)) return '';
    const tabs = (await this.host.browser?.listTabs?.(profileId).catch(() => [])) ?? [];
    const existingNbTab = tabs.find((t) => isNotebookLmUrl(t.url));
    const handle = await workers.ensure({
      profileId,
      workerKey: NOTEBOOK_WORKER_KEY,
      ...(existingNbTab
        ? { tabId: existingNbTab.tabId }
        : { url: 'https://notebooklm.google.com/' }),
      matchUrlPrefixes: [...NOTEBOOKLM_URL_PREFIXES],
      reuseExisting: true,
      openIfMissing: true,
      active: false,
      preventDiscard: true,
      allowAutoLaunch: false,
      signal,
    });
    if (handle.created && handle.tabId > 0) {
      this.trackOwnedTab(profileId, handle.tabId);
    }
    const ctx = await handle.call<WorkerReadContextResponse>(
      'readContext',
      { waitForTokenMs: 5_000, requireToken: false },
      { timeoutMs: 12_000, signal },
    );
    return ctx.email || '';
  }

  async inspectNotebookSourceCount(
    profileId: string,
    notebookId: string,
    signal: AbortSignal,
  ): Promise<number> {
    return this.withNotebookSession(
      { profileId, notebookId, signal, purpose: `notebooklm:inspect-${notebookId}` },
      async (ctxSession) => {
        const ctx = await ctxSession.ensureContext();
        const pollData = await this.runRpc(
          ctxSession,
          ctx,
          notebookId,
          NOTEBOOK_RPC.pollNotebook,
          buildPollNotebookPayload(notebookId),
        );
        const sources = parsePollNotebookSources(pollData);
        return pollData !== null && pollData !== undefined ? sources.length : ctx.sourceCount;
      },
    );
  }

  async prepareUploadSessionInSession(
    ctxSession: NotebookSessionContext,
    params: {
      notebookId: string;
      fileName: string;
      fileSizeBytes: number;
      mimeType: string;
    },
  ): Promise<NotebookUploadSession> {
    const ctx = await ctxSession.ensureContext();
    let sourceId = '';
    let uploadUrl = '';

    if (ctxSession.worker) {
      const workerRef = ctxSession.worker;
      const runInit = async (activeCtx: NotebookPageContext) =>
        this.callNotebookWorker<{ uploadUrl: string; sourceId: string }>(
          workerRef,
          'initResumableUpload',
          {
            notebookId: params.notebookId,
            filename: params.fileName,
            byteLength: params.fileSizeBytes,
            mimeType: params.mimeType,
            at: activeCtx.atToken,
            bl: activeCtx.bl,
            sid: activeCtx.fsid,
            authUser: activeCtx.authUser,
            hl: activeCtx.hl,
          },
          30_000,
        );
      let initRes: { uploadUrl: string; sourceId: string };
      try {
        initRes = await runInit(ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes('HTTP_400') ||
          msg.includes('HTTP_401') ||
          msg.includes('HTTP_403') ||
          msg.includes('NOTEBOOK_CONTEXT_MISSING')
        ) {
          const freshCtx = await ctxSession.ensureContext(true);
          Object.assign(ctx, freshCtx);
          initRes = await runInit(freshCtx);
        } else {
          throw err;
        }
      }
      sourceId = initRes.sourceId;
      uploadUrl = initRes.uploadUrl;
    } else if (ctxSession.session) {
      const createData = await this.runRpc(
        ctxSession,
        ctx,
        params.notebookId,
        NOTEBOOK_RPC.createSource,
        buildCreateSourcePayload(params.fileName, params.notebookId),
      );
      sourceId = extractCreatedSourceId(createData) ?? '';
      if (!sourceId) {
        throw new Error('NOTEBOOK_CREATE_SOURCE_FAILED: o4cbdc 未返回有效 sourceId');
      }
      const startHeaders = buildResumableUploadStartHeaders({
        authUser: ctx.authUser,
        fileSizeBytes: params.fileSizeBytes,
        mimeType: params.mimeType,
      });
      uploadUrl = await ctxSession.session.page.evaluate(
        async ({ authUser, headers, projectId, sourceName, createdSourceId }) => {
          const resp = await fetch(`/upload/_/?authuser=${encodeURIComponent(authUser)}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: JSON.stringify({
              PROJECT_ID: projectId,
              SOURCE_NAME: sourceName,
              SOURCE_ID: createdSourceId,
            }),
          });
          if (!resp.ok) {
            throw new Error(`UPLOAD_START_HTTP_${resp.status}`);
          }
          const url =
            resp.headers.get('x-goog-upload-url') ||
            resp.headers.get('x-goog-upload-control-url') ||
            '';
          if (!url) {
            throw new Error('UPLOAD_START_MISSING_URL');
          }
          return url;
        },
        {
          authUser: ctx.authUser,
          headers: startHeaders,
          projectId: params.notebookId,
          sourceName: params.fileName,
          createdSourceId: sourceId,
        },
      );
    } else {
      throw new Error('NOTEBOOK_SESSION_UNAVAILABLE');
    }

    this.host.log('INFO', 'NOTEBOOKLM_UPLOAD_SESSION_CREATED', {
      data: {
        notebookId: params.notebookId,
        sourceId,
        fileName: params.fileName,
      },
    });
    return { sourceId, uploadUrl, context: ctx };
  }

  async addYoutubeSourceInSession(
    ctxSession: NotebookSessionContext,
    params: { notebookId: string; youtubeUrl: string },
  ): Promise<{ sourceId: string }> {
    const ctx = await ctxSession.ensureContext();
    const data = await this.runRpc(
      ctxSession,
      ctx,
      params.notebookId,
      NOTEBOOK_RPC.addYoutubeSource,
      buildAddYoutubeSourcePayload(params.youtubeUrl, params.notebookId),
    );
    const sourceId = extractCreatedSourceId(data) ?? '';
    if (!sourceId) {
      throw new Error('NOTEBOOK_YOUTUBE_SOURCE_FAILED: izAoDd 未返回有效 sourceId');
    }
    this.host.log('INFO', 'NOTEBOOKLM_YOUTUBE_DIRECT_ADDED', {
      data: {
        notebookId: params.notebookId,
        sourceId,
        youtubeUrl: params.youtubeUrl,
      },
    });
    return { sourceId };
  }

  async addYoutubeSource(params: {
    profileId: string;
    notebookId: string;
    youtubeUrl: string;
    signal: AbortSignal;
  }): Promise<{ sourceId: string }> {
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:add-youtube-${params.notebookId}`,
      },
      (ctxSession) =>
        this.addYoutubeSourceInSession(ctxSession, {
          notebookId: params.notebookId,
          youtubeUrl: params.youtubeUrl,
        }),
    );
  }

  async prepareUploadSession(params: {
    profileId: string;
    notebookId: string;
    fileName: string;
    fileSizeBytes: number;
    mimeType: string;
    signal: AbortSignal;
  }): Promise<NotebookUploadSession> {
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:prepare-${params.notebookId}`,
      },
      (ctxSession) =>
        this.prepareUploadSessionInSession(ctxSession, {
          notebookId: params.notebookId,
          fileName: params.fileName,
          fileSizeBytes: params.fileSizeBytes,
          mimeType: params.mimeType,
        }),
    );
  }

  async waitForTranscriptInSession(
    ctxSession: NotebookSessionContext,
    params: { notebookId: string; sourceId: string; timeoutMs: number },
  ): Promise<string> {
    const signal = ctxSession.worker?.signal ?? ctxSession.session?.signal ?? this.host.signal;
    const ctx = await ctxSession.ensureContext();
    const deadline = Date.now() + params.timeoutMs;
    let ready = false;
    let sourceWasVisible = false;
    let missingAfterVisible = 0;

    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('ABORTED');
      ctxSession.session?.guard();
      const pollData = await this.runRpc(
        ctxSession,
        ctx,
        params.notebookId,
        NOTEBOOK_RPC.pollNotebook,
        buildPollNotebookPayload(params.notebookId),
      );
      const list = parsePollNotebookSources(pollData);
      const target = list.find((item) => item.sourceId === params.sourceId);
      if (target) {
        sourceWasVisible = true;
        missingAfterVisible = 0;
        if (target.failed) {
          throw new Error(
            `NOTEBOOK_SOURCE_FAILED: 来源 ${params.sourceId} 转录失败 (status=${target.statusCode})`,
          );
        }
        if (target.ready) {
          ready = true;
          break;
        }
      } else if (sourceWasVisible) {
        missingAfterVisible += 1;
        if (missingAfterVisible >= 3) {
          throw new Error(
            `SOURCE_DISAPPEARED: 来源 ${params.sourceId} 在处理过程中消失，已停止等待`,
          );
        }
      }
      if (ctxSession.session) {
        await ctxSession.session.page.waitForTimeout(3000);
      } else {
        await delayAbortable(3000, signal);
      }
    }

    if (!ready) {
      throw new Error(
        `NOTEBOOK_POLL_TIMEOUT: 来源 ${params.sourceId} 在 ${params.timeoutMs}ms 内未就绪`,
      );
    }

    const transcriptData = await this.runRpc(
      ctxSession,
      ctx,
      params.notebookId,
      NOTEBOOK_RPC.getTranscript,
      buildGetTranscriptPayload(params.sourceId),
    );
    const text = flattenTranscriptFromHizoJc(transcriptData);
    if (!text) {
      throw new Error(`NOTEBOOK_EMPTY_TRANSCRIPT: 来源 ${params.sourceId} 转录内容为空`);
    }
    return text;
  }

  async waitForTranscript(params: {
    profileId: string;
    notebookId: string;
    sourceId: string;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<string> {
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:poll-${params.sourceId}`,
      },
      (ctxSession) =>
        this.waitForTranscriptInSession(ctxSession, {
          notebookId: params.notebookId,
          sourceId: params.sourceId,
          timeoutMs: params.timeoutMs,
        }),
    );
  }

  async getSourceSummaryInSession(
    ctxSession: NotebookSessionContext,
    notebookId: string,
  ): Promise<{ totalSources: number; sourceIds: string[] }> {
    const sources = await this.pollNotebookSourcesInSession(ctxSession, notebookId);
    return { totalSources: sources.length, sourceIds: sources.map((s) => s.sourceId) };
  }

  async pollNotebookSourcesInSession(
    ctxSession: NotebookSessionContext,
    notebookId: string,
  ): Promise<Array<{ sourceId: string; title: string; ready: boolean; failed: boolean }>> {
    const ctx = await ctxSession.ensureContext();
    const pollData = await this.runRpc(
      ctxSession,
      ctx,
      notebookId,
      NOTEBOOK_RPC.pollNotebook,
      buildPollNotebookPayload(notebookId),
    );
    return parsePollNotebookSources(pollData).map((s) => ({
      sourceId: s.sourceId,
      title: s.title,
      ready: s.ready,
      failed: s.failed,
    }));
  }

  async pollNotebookSources(
    profileId: string,
    notebookId: string,
    signal: AbortSignal,
  ): Promise<Array<{ sourceId: string; title: string; ready: boolean; failed: boolean }>> {
    return this.withNotebookSession(
      { profileId, notebookId, signal, purpose: `notebooklm:poll-all-${notebookId}` },
      (ctxSession) => this.pollNotebookSourcesInSession(ctxSession, notebookId),
    );
  }

  async getTranscriptInSession(
    ctxSession: NotebookSessionContext,
    notebookId: string,
    sourceId: string,
  ): Promise<string> {
    const ctx = await ctxSession.ensureContext();
    const data = await this.runRpc(
      ctxSession,
      ctx,
      notebookId,
      NOTEBOOK_RPC.getTranscript,
      buildGetTranscriptPayload(sourceId),
    );
    const text = flattenTranscriptFromHizoJc(data);
    if (!text) throw new Error(`NOTEBOOK_EMPTY_TRANSCRIPT: 来源 ${sourceId} 转录内容为空`);
    return text;
  }

  async getTranscript(
    profileId: string,
    notebookId: string,
    sourceId: string,
    signal: AbortSignal,
  ): Promise<string> {
    return this.withNotebookSession(
      { profileId, notebookId, signal, purpose: `notebooklm:tx-${sourceId}` },
      (ctxSession) => this.getTranscriptInSession(ctxSession, notebookId, sourceId),
    );
  }

  async getSourceSummary(
    profileId: string,
    notebookId: string,
    signal: AbortSignal,
  ): Promise<{ totalSources: number; sourceIds: string[] }> {
    return this.withNotebookSession(
      { profileId, notebookId, signal, purpose: `notebooklm:summary-${notebookId}` },
      (ctxSession) => this.getSourceSummaryInSession(ctxSession, notebookId),
    );
  }

  private async translateBatchViaStreamChat(
    ctxSession: NotebookSessionContext,
    workerRef: NotebookWorkerSessionRef,
    params: {
      notebookId: string;
      items: readonly BatchTranslationSourceItem[];
      targetLang: string;
      customPrompt: string;
    },
  ): Promise<{ translations: Map<string, string>; errors: Map<string, string> }> {
    const translations = new Map<string, string>();
    const errors = new Map<string, string>();
    if (params.items.length === 0) return { translations, errors };

    let ctx = await ctxSession.ensureContext();
    const duplicateNames = new Set<string>();
    const seenNorm = new Set<string>();
    for (const item of params.items) {
      const n = normalizeSourceName(item.sourceName);
      if (!n) continue;
      if (seenNorm.has(n)) duplicateNames.add(n);
      seenNorm.add(n);
    }

    const groups: BatchTranslationSourceItem[][] = [];
    const sharedBatch: BatchTranslationSourceItem[] = [];
    for (const item of params.items) {
      if (duplicateNames.has(normalizeSourceName(item.sourceName))) {
        groups.push([item]);
      } else {
        sharedBatch.push(item);
      }
    }
    if (sharedBatch.length > 0) {
      groups.unshift(sharedBatch);
    }

    for (const group of groups) {
      let pending = [...group];
      for (let attempt = 0; attempt < 2 && pending.length > 0; attempt += 1) {
        if (workerRef.signal.aborted) throw new Error('ABORTED');
        const marker = `${pending[0]?.sourceId.slice(0, 8) ?? 'nlm'}_${Date.now().toString(36)}`;
        const prompt = buildBatchTranslationPrompt({
          marker,
          targetLang: params.targetLang,
          customPrompt: params.customPrompt,
          items: pending,
        });

        let streamRes = await this.callNotebookWorker<{
          status: number;
          ok: boolean;
          text: string;
        }>(
          workerRef,
          'streamChat',
          {
            notebookId: params.notebookId,
            prompt,
            sourceIds: pending.map((p) => p.sourceId).filter(Boolean),
            at: ctx.atToken,
            bl: ctx.bl,
            sid: ctx.fsid,
            hl: ctx.hl,
          },
          180_000,
        );

        if (
          !streamRes.ok &&
          (streamRes.status === 400 || streamRes.status === 401 || streamRes.status === 403)
        ) {
          ctx = await ctxSession.ensureContext(true);
          streamRes = await this.callNotebookWorker<{ status: number; ok: boolean; text: string }>(
            workerRef,
            'streamChat',
            {
              notebookId: params.notebookId,
              prompt,
              sourceIds: pending.map((p) => p.sourceId).filter(Boolean),
              at: ctx.atToken,
              bl: ctx.bl,
              sid: ctx.fsid,
              hl: ctx.hl,
            },
            180_000,
          );
        }
        if (!streamRes.ok) {
          throw new Error(`NOTEBOOK_STREAM_CHAT_HTTP_${streamRes.status}`);
        }

        const replyText = extractStreamChatText(streamRes.text);
        const jsonCandidates = extractJsonArrayCandidates(replyText).filter((c) =>
          c.value.every((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
            const rec = entry as { source_name?: unknown; zh?: unknown };
            return typeof rec.source_name === 'string' && typeof rec.zh === 'string';
          }),
        );
        const bestCandidate = jsonCandidates[jsonCandidates.length - 1];
        if (bestCandidate) {
          const merged = mergeBatchTranslationPayload(bestCandidate.value, pending);
          for (const hit of merged.translated) {
            translations.set(hit.item.rowId, hit.translation);
          }
          pending = merged.missing;
        } else if (pending.length === 1 && replyText.trim() && pending[0]) {
          const cleaned = stripNotebookLmCitations(replyText.replace(/\[NLM:[^\]]+\]/g, ''));
          if (cleaned) {
            translations.set(pending[0].rowId, cleaned);
            pending = [];
          }
        }
      }

      for (const item of pending) {
        if (!translations.has(item.rowId)) {
          errors.set(item.rowId, 'NOTEBOOK_TRANSLATE_MISSING: AI 未返回该来源的完整翻译');
        }
      }
    }

    return { translations, errors };
  }

  async translateBatchInNotebookChatInSession(
    ctxSession: NotebookSessionContext,
    params: {
      notebookId: string;
      items: readonly BatchTranslationSourceItem[];
      targetLang: string;
      customPrompt: string;
    },
  ): Promise<{ translations: Map<string, string>; errors: Map<string, string> }> {
    if (ctxSession.worker) {
      return this.translateBatchViaStreamChat(ctxSession, ctxSession.worker, params);
    }
    if (!ctxSession.session) {
      throw new Error('NOTEBOOK_SESSION_UNAVAILABLE');
    }
    await ctxSession.ensureContext();
    return translateBatchInNotebookChatDom(ctxSession.session, {
      items: params.items,
      targetLang: params.targetLang,
      customPrompt: params.customPrompt,
    });
  }

  async translateBatchInNotebookChat(params: {
    profileId: string;
    notebookId: string;
    items: readonly BatchTranslationSourceItem[];
    targetLang: string;
    customPrompt: string;
    signal: AbortSignal;
  }): Promise<{ translations: Map<string, string>; errors: Map<string, string> }> {
    if (params.items.length === 0) {
      return { translations: new Map<string, string>(), errors: new Map<string, string>() };
    }
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:translate-${params.items.length}`,
      },
      (ctxSession) =>
        this.translateBatchInNotebookChatInSession(ctxSession, {
          notebookId: params.notebookId,
          items: params.items,
          targetLang: params.targetLang,
          customPrompt: params.customPrompt,
        }),
    );
  }

  async translateInNotebookChat(params: {
    profileId: string;
    notebookId: string;
    sourceId: string;
    sourceName: string;
    transcriptText: string;
    targetLang: string;
    customPrompt: string;
    signal: AbortSignal;
  }): Promise<string> {
    const res = await this.translateBatchInNotebookChat({
      profileId: params.profileId,
      notebookId: params.notebookId,
      items: [
        {
          rowId: params.sourceId || 'single',
          sourceId: params.sourceId,
          sourceName: params.sourceName,
          transcriptText: params.transcriptText,
        },
      ],
      targetLang: params.targetLang,
      customPrompt: params.customPrompt,
      signal: params.signal,
    });
    const text = res.translations.get(params.sourceId || 'single');
    if (text) return text;
    const errMsg = res.errors.get(params.sourceId || 'single');
    throw new Error(errMsg ?? 'NOTEBOOK_TRANSLATE_TIMEOUT: NotebookLM 对话翻译未返回有效结果');
  }

  async deleteSourceInSession(
    ctxSession: NotebookSessionContext,
    notebookId: string,
    sourceId: string,
  ): Promise<void> {
    const ctx = await ctxSession.ensureContext();
    await this.runRpc(
      ctxSession,
      ctx,
      notebookId,
      NOTEBOOK_RPC.deleteSource,
      buildDeleteSourcePayload(sourceId),
    );
  }

  async deleteSource(
    profileId: string,
    notebookId: string,
    sourceId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.withNotebookSession(
      {
        profileId,
        notebookId,
        signal,
        purpose: `notebooklm:delete-${sourceId}`,
      },
      (ctxSession) => this.deleteSourceInSession(ctxSession, notebookId, sourceId),
    );
  }

  async extractExistingSources(params: {
    profileId: string;
    notebookId: string;
    signal: AbortSignal;
  }): Promise<Array<{ sourceId: string; title: string; transcript: string }>> {
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:extract-existing-${params.notebookId}`,
      },
      async (ctxSession) => {
        const signal = ctxSession.worker?.signal ?? ctxSession.session?.signal ?? params.signal;
        const readySources = (
          await this.pollNotebookSourcesInSession(ctxSession, params.notebookId)
        ).filter((item) => item.ready && !item.failed);
        const results: Array<{ sourceId: string; title: string; transcript: string }> = [];
        for (const src of readySources) {
          if (signal.aborted) break;
          ctxSession.session?.guard();
          try {
            const transcript = await this.getTranscriptInSession(
              ctxSession,
              params.notebookId,
              src.sourceId,
            );
            results.push({ sourceId: src.sourceId, title: src.title || src.sourceId, transcript });
          } catch {
            // Skip individual source fetch failure cleanly
          }
        }
        return results;
      },
    );
  }

  async deleteNotebookSources(params: {
    profileId: string;
    notebookId: string;
    sourceIds?: readonly string[];
    onlyFailed?: boolean;
    signal: AbortSignal;
  }): Promise<number> {
    return this.withNotebookSession(
      {
        profileId: params.profileId,
        notebookId: params.notebookId,
        signal: params.signal,
        purpose: `notebooklm:delete-all-${params.notebookId}`,
      },
      async (ctxSession) => {
        const signal = ctxSession.worker?.signal ?? ctxSession.session?.signal ?? params.signal;
        const ctx = await ctxSession.ensureContext();
        let ids = params.sourceIds ? [...params.sourceIds] : [];
        if (ids.length === 0) {
          const pollData = await this.runRpc(
            ctxSession,
            ctx,
            params.notebookId,
            NOTEBOOK_RPC.pollNotebook,
            buildPollNotebookPayload(params.notebookId),
          );
          const polled = parsePollNotebookSources(pollData);
          ids = (params.onlyFailed ? polled.filter((item) => item.failed) : polled).map(
            (item) => item.sourceId,
          );
        }
        let deleted = 0;
        for (const sid of ids) {
          if (signal.aborted) break;
          ctxSession.session?.guard();
          try {
            await this.runRpc(
              ctxSession,
              ctx,
              params.notebookId,
              NOTEBOOK_RPC.deleteSource,
              buildDeleteSourcePayload(sid),
            );
            deleted += 1;
          } catch {
            // Best-effort continue remaining sources
          }
        }
        return deleted;
      },
    );
  }

  async ensureNotebookReady(params: {
    profileId: string;
    preferredNotebookId?: string;
    rememberedNotebookId?: string;
    signal: AbortSignal;
  }): Promise<EnsureNotebookReadyResult> {
    return ensureNotebookReadyFlow(
      {
        host: this.host,
        managedNotebookTabs: this.managedNotebookTabs,
        trackOwnedTab: (pid, tid) => this.trackOwnedTab(pid, tid),
        withNotebookSession: (opts, work) => this.withNotebookSession(opts, work),
        readPageContext: (session, notebookId) => this.readPageContextLegacy(session, notebookId),
        pollSources: (session, ctx, notebookId) =>
          this.runRpcInPageLegacy(
            session,
            ctx,
            notebookId,
            NOTEBOOK_RPC.pollNotebook,
            buildPollNotebookPayload(notebookId),
          ),
        setRefresher: (session, refresher) => {
          this.sessionContextRefreshers.set(session, refresher);
        },
        clearRefresher: (session) => {
          this.sessionContextRefreshers.delete(session);
        },
      },
      params,
    );
  }
}
