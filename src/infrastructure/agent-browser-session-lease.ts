import type { Response } from 'playwright-core';
import { sleepAbortable, throwIfAborted, type Workboard } from '../application/workboard.js';
import type { Core, Peer } from '../bridge/core.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import { kernelAgentBrowserURL } from '../shared/kernel-policy.js';
import type {
  PluginBrowserPage,
  PluginBrowserResponseSnapshot,
  PluginBrowserSessionHandle,
  PluginBrowserSessionOptions,
} from '../shared/plugin-sdk.js';
import type { ProfileLifecyclePort } from '../shared/profile-lifecycle.js';
import { waitPeerIdle } from './browser-session-lease.js';
import type { KernelBridge } from './kernel-bridge.js';

export type AgentBrowserSessionConnection = Awaited<
  ReturnType<KernelBridge['connectAgentBrowser']>
>;

export interface AgentBrowserSessionLeaseDeps {
  readonly core: Core;
  readonly getKernel: () => KernelBridge | undefined;
  readonly workboard?: Workboard | undefined;
  readonly profileLifecycle?: ProfileLifecyclePort | undefined;
}

function isPeerWindowOnline(peer: Peer | undefined): peer is Peer {
  return Boolean(peer && peer.online && peer.browserWindowCount !== 0);
}

async function closeAgentConnectionReliably(
  connection: AgentBrowserSessionConnection,
): Promise<void> {
  try {
    await connection.close();
    return;
  } catch {
    // Fallback to stopOnCloseFailure + retryClose
  }
  try {
    await connection.stopOnCloseFailure();
    await connection.retryClose(connection.stopRequestId);
  } catch {
    // Best-effort local cleanup already triggered by stopOnCloseFailure
  }
}

export async function withAgentBrowserSession<T>(
  deps: AgentBrowserSessionLeaseDeps,
  options: PluginBrowserSessionOptions,
  fn: (session: PluginBrowserSessionHandle) => Promise<T>,
): Promise<T> {
  const { core, getKernel, workboard, profileLifecycle } = deps;
  const { profileId, signal } = options;
  const targetUrl = options.initialUrl.trim();
  if (!kernelAgentBrowserURL(targetUrl)) {
    throw Error(`AGENT_BROWSER_URL_REJECTED: ${options.initialUrl}`);
  }
  const kernel = getKernel();
  if (!kernel) {
    throw Error('KERNEL_UNAVAILABLE');
  }

  let connection: AgentBrowserSessionConnection | null = null;
  let closePromise: Promise<void> | null = null;
  const closeOnce = async (): Promise<void> => {
    const active = connection;
    if (!active) return;
    if (!closePromise) {
      closePromise = closeAgentConnectionReliably(active).catch(() => {});
    }
    await closePromise;
  };
  const detachCallbacks: Array<() => void> = [];
  let abortListener: (() => void) | null = null;

  try {
    throwIfAborted(signal);
    let peer = core.peers.get(profileId);
    if (!isPeerWindowOnline(peer) || !peer.synced) {
      if (options.allowAutoLaunch === false || !profileLifecycle) {
        throw Error('BROWSER_OFFLINE');
      }
      const launchWork = async () => {
        throwIfAborted(signal);
        const current = core.peers.get(profileId);
        if (isPeerWindowOnline(current) && current.synced && current.phase === 'PAUSED') {
          return { ok: true as const };
        }
        return await profileLifecycle.launchProfile(profileId, {
          timeoutMs: options.launchTimeoutMs ?? 25_000,
        });
      };
      const launched = workboard
        ? await workboard.runStaggeredLaunch(signal, launchWork)
        : await launchWork();
      if (!launched.ok) {
        throw Error(launched.reason || launched.errorCode || 'BROWSER_LAUNCH_FAILED');
      }
    }

    throwIfAborted(signal);
    await waitPeerIdle({
      core,
      profileId,
      signal,
      timeoutMs: 12_000,
    });
    peer = core.peers.get(profileId);
    if (!isPeerWindowOnline(peer) || !peer.synced || peer.phase !== 'PAUSED') {
      throw Error('BROWSER_OFFLINE');
    }
    if (!peer.capabilities?.includes('agent-browser-kernel-v1')) {
      throw Error('AGENT_BROWSER_EXTENSION_RELOAD_REQUIRED');
    }

    const activePeer = peer;
    const guard = () => {
      throwIfAborted(signal);
      const current = core.peers.get(profileId);
      if (
        current !== activePeer ||
        !isPeerWindowOnline(current) ||
        !current.synced ||
        current.phase !== 'PAUSED'
      ) {
        throw Error('BROWSER_CONNECTION_LOST');
      }
      if (connection?.failureReason) {
        throw Error(connection.failureReason);
      }
    };

    const files = [...new Set((options.files ?? []).map((f) => f.trim()).filter(Boolean))].sort();
    const connectOpts: {
      initialUrl: string;
      files?: readonly string[];
      foreground?: boolean;
      keepTabOpen?: boolean;
      reuseTabId?: number;
      reuseUrlMatch?: string;
    } = {
      initialUrl: 'about:blank',
      foreground: Boolean(options.foreground),
      ...(files.length > 0 ? { files } : {}),
      ...(options.keepTabOpen ? { keepTabOpen: true } : {}),
      ...(options.reuseTabId !== undefined ? { reuseTabId: options.reuseTabId } : {}),
      ...(options.reuseUrlMatch ? { reuseUrlMatch: options.reuseUrlMatch } : {}),
    };
    connection = await kernel.connectAgentBrowser(activePeer, connectOpts);
    const activeConn = connection;
    const rawPage = activeConn.page;

    const onAbort = () => {
      void closeOnce();
    };
    abortListener = onAbort;
    signal.addEventListener('abort', onAbort, { once: true });

    const pageFacade: PluginBrowserPage = {
      url: () => rawPage.url(),
      title: () => rawPage.title(),
      content: () => rawPage.content(),
      isClosed: () => rawPage.isClosed(),
      goto: (url, opts) => {
        if (!kernelAgentBrowserURL(url)) {
          throw Error(`AGENT_BROWSER_URL_REJECTED: ${url}`);
        }
        return rawPage.goto(url, opts);
      },
      waitForTimeout: (ms) => sleepAbortable(ms, signal),
      evaluate: (async (fnArg: string | ((arg: unknown) => unknown), arg?: unknown) =>
        arg === undefined
          ? rawPage.evaluate(fnArg as string)
          : rawPage.evaluate(
              fnArg as (a: unknown) => unknown,
              arg,
            )) as PluginBrowserPage['evaluate'],
      setInputFiles: (selector, inputFiles) => rawPage.setInputFiles(selector, inputFiles),
      click: (selector, opts) => rawPage.click(selector, opts),
      fill: (selector, value, opts) => rawPage.fill(selector, value, opts),
      press: (selector, key, opts) => rawPage.press(selector, key, opts),
      addInitScript: async (script) => {
        await rawPage.addInitScript(script);
      },
      bringToFront: () => rawPage.bringToFront(),
      readChildFramesText: async (urlSubstring?: string) => {
        const mainFrame = rawPage.mainFrame();
        const out: Array<{ url: string; text: string }> = [];
        const loopDeadline = Date.now() + 3_500;
        const readSingleFrameText = async (
          frame: ReturnType<typeof rawPage.mainFrame>,
        ): Promise<string> => {
          const evalPromise = frame
            .evaluate(() =>
              document.body ? document.body.textContent || document.body.innerText || '' : '',
            )
            .catch(() => '');
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            return await Promise.race([
              evalPromise,
              new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve(''), 1_200);
              }),
            ]);
          } finally {
            if (timer !== null) {
              clearTimeout(timer);
            }
          }
        };
        for (const frame of rawPage.frames()) {
          if (signal.aborted || Date.now() >= loopDeadline) break;
          if (frame === mainFrame) continue;
          const frameUrl = frame.url();
          if (urlSubstring && !frameUrl.includes(urlSubstring)) continue;
          const text = await readSingleFrameText(frame);
          if (text) {
            out.push({ url: frameUrl, text });
          }
        }
        return out;
      },
    };

    const handle: PluginBrowserSessionHandle = {
      profileId,
      tabId: activeConn.tabId,
      reusedExistingTab: Boolean(activeConn.adopted),
      signal,
      page: pageFacade,
      guard,
      onResponse(filter, handler) {
        const listener = (res: Response) => {
          const headers = res.headers();
          const snapshot: PluginBrowserResponseSnapshot = {
            url: res.url(),
            status: res.status(),
            method: res.request().method(),
            resourceType: res.request().resourceType(),
            contentType: headers['content-type'] ?? '',
            text: () => res.text(),
          };
          if (!filter(snapshot)) return;
          void Promise.resolve(handler(snapshot)).catch(() => {});
        };
        rawPage.on('response', listener);
        const off = () => {
          try {
            rawPage.off('response', listener);
          } catch {}
        };
        detachCallbacks.push(off);
        return off;
      },
      async captureScreenshot(shotOpts) {
        const buf = await activeConn.captureScreenshot({
          quality: Math.max(30, Math.min(90, Math.round(shotOpts?.quality ?? 75))),
          fullPage: Boolean(shotOpts?.fullPage),
        });
        return new Uint8Array(buf);
      },
    };

    const skipGotoOnReused =
      Boolean(activeConn.adopted) && options.skipInitialGotoIfReused !== false;
    if (targetUrl !== 'about:blank' && !skipGotoOnReused) {
      await rawPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
    guard();

    devDiag.record({
      level: 'INFO',
      category: 'BROWSER_ACTION',
      event: 'PLUGIN_AGENT_SESSION_START',
      profileId,
      url: targetUrl,
      data: {
        purpose: options.purpose ?? 'plugin',
        tabId: activeConn.tabId,
        reused: Boolean(activeConn.adopted),
      },
    });

    return await fn(handle);
  } finally {
    if (abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
    for (const off of detachCallbacks) {
      off();
    }
    if (connection) {
      await closeOnce();
    }
    if (options.closeBrowserOnFinish && profileLifecycle) {
      await profileLifecycle.closeProfile(profileId, { timeoutMs: 12_000 }).catch(() => {});
    }
  }
}
