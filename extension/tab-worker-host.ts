import { isWorkbenchTabGroupTitle } from '../src/shared/workspace-page.js';
import { sleep, withBoundedWait, WorkspacePageGroup } from './workspace-page-group.js';

const SYSTEM_PROBE_KEY = '__system--probe';
const WORKER_KEY_RE = /^[a-z0-9-]+--[a-z0-9-]+$/;
const EPOCH_STORAGE_KEY = 'wbTabWorkerHostEpoch';
let cachedHostEpoch: string | undefined;
type PageWorker = {
  version?: unknown;
  call?: (m: string, p?: unknown) => Promise<unknown> | unknown;
};
type WinWorkers = Window & {
  __WB_WORKERS__?: Record<string, PageWorker | undefined>;
  __WB_WORKER_EPOCHS__?: Record<string, string | undefined>;
};
type ErrLike = { message?: unknown; code?: unknown };
type CallOutcome =
  | { workerMissing: true }
  | { workerMissing: false; ok: true; result: unknown }
  | { workerMissing: false; ok: false; error: string; code?: string };
const asRec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const posInt = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const boundMs = (v: unknown, fb: number) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 300_000) : fb;
const checkKey = (raw: unknown): string => {
  if (typeof raw === 'string' && (raw === SYSTEM_PROBE_KEY || WORKER_KEY_RE.test(raw))) return raw;
  throw Error('TAB_WORKER_KEY_INVALID');
};
const isWebUrl = (raw: unknown): raw is string => {
  try {
    return typeof raw === 'string' && /^https?:$/i.test(new URL(raw).protocol);
  } catch {
    return false;
  }
};
const resolveOrigin = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw);
    return /^https?:$/i.test(u.protocol) ? u.origin : undefined;
  } catch {
    return undefined;
  }
};
async function hasOriginPermission(url: string): Promise<boolean> {
  if (typeof chrome.permissions?.contains !== 'function') return true;
  const origin = resolveOrigin(url);
  if (!origin) return true;
  return chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => true);
}
async function readTabTargetUrl(tabId: number): Promise<string | undefined> {
  if (typeof chrome.debugger?.getTargets !== 'function') return undefined;
  const targets = await chrome.debugger.getTargets().catch(() => []);
  const hit =
    targets.find((t) => t.tabId === tabId && t.type === 'page' && isWebUrl(t.url)) ??
    targets.find((t) => t.tabId === tabId && isWebUrl(t.url));
  return hit?.url;
}
async function getHostEpoch(): Promise<string | null> {
  if (typeof chrome.storage?.session?.get !== 'function') return null;
  if (cachedHostEpoch) return cachedHostEpoch;
  const stored = await chrome.storage.session.get(EPOCH_STORAGE_KEY).catch(() => null);
  const rec = asRec(stored);
  const existing = typeof rec[EPOCH_STORAGE_KEY] === 'string' ? rec[EPOCH_STORAGE_KEY].trim() : '';
  if (existing) {
    cachedHostEpoch = existing;
    return existing;
  }
  const epoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  cachedHostEpoch = epoch;
  if (typeof chrome.storage?.session?.set === 'function') {
    await chrome.storage.session.set({ [EPOCH_STORAGE_KEY]: epoch }).catch(() => {});
  }
  return epoch;
}
const queryGroups = () =>
  typeof chrome.tabGroups?.query === 'function'
    ? chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[])
    : Promise.resolve([] as chrome.tabGroups.TabGroup[]);
async function execMain<A extends unknown[], R>(tabId: number, func: (...a: A) => R, args: A) {
  const rows = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func,
    args,
  });
  return rows[0]?.result as Awaited<R> | undefined;
}
const injectWorker = (tabId: number, workerKey: string) =>
  chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: [`workers/${workerKey}.js`],
  });
function pageReadVersion(key: string, expectedEpoch: string | null): string | null {
  const win = window as WinWorkers;
  if (expectedEpoch && win.__WB_WORKER_EPOCHS__?.[key] !== expectedEpoch) return null;
  const w = win.__WB_WORKERS__?.[key];
  if (!w || typeof w.call !== 'function') return null;
  return typeof w.version === 'string' || typeof w.version === 'number' ? String(w.version) : '1';
}
function pageStampAndReadVersion(key: string, epoch: string | null): string | null {
  const win = window as WinWorkers;
  const w = win.__WB_WORKERS__?.[key];
  if (!w || typeof w.call !== 'function') return null;
  if (epoch) {
    win.__WB_WORKER_EPOCHS__ = win.__WB_WORKER_EPOCHS__ || {};
    win.__WB_WORKER_EPOCHS__[key] = epoch;
  }
  return typeof w.version === 'string' || typeof w.version === 'number' ? String(w.version) : '1';
}
const pagePing = () => ({
  url: window.location.href,
  title: window.document.title,
  readyState: window.document.readyState,
  now: Date.now(),
});
async function pageInvoke(
  key: string,
  method: string,
  raw: unknown,
  has: boolean,
  expectedEpoch: string | null,
): Promise<CallOutcome> {
  const win = window as WinWorkers;
  if (expectedEpoch && win.__WB_WORKER_EPOCHS__?.[key] !== expectedEpoch) {
    return { workerMissing: true };
  }
  const worker = win.__WB_WORKERS__?.[key];
  if (!worker || typeof worker.call !== 'function') return { workerMissing: true };
  try {
    return {
      workerMissing: false,
      ok: true,
      result: await worker.call(method, has ? raw : undefined),
    };
  } catch (err) {
    const rec = err && typeof err === 'object' ? (err as ErrLike) : undefined;
    const msg =
      err instanceof Error
        ? err.message
        : typeof rec?.message === 'string'
          ? rec.message
          : String(err);
    const code = typeof rec?.code === 'string' ? rec.code : undefined;
    return { workerMissing: false, ok: false, error: msg, ...(code ? { code } : {}) };
  }
}
async function findMatchingTab(prefixes: readonly string[]): Promise<chrome.tabs.Tab | undefined> {
  const wbIds = new Set(
    (await queryGroups())
      .filter((g) => g.id >= 0 && isWorkbenchTabGroupTitle(g.title))
      .map((g) => g.id),
  );
  const matches = (await chrome.tabs.query({})).filter((t) => {
    const u = t.url;
    return typeof t.id === 'number' && isWebUrl(u) && prefixes.some((p) => u.startsWith(p));
  });
  const score = (t: chrome.tabs.Tab) =>
    (typeof t.groupId === 'number' && wbIds.has(t.groupId) ? 2 : 0) + (t.active ? 1 : 0);
  matches.sort((a, b) => score(b) - score(a) || (a.id ?? 0) - (b.id ?? 0));
  return matches[0];
}
async function assignGroup(tabId: number, groupTitle?: string): Promise<void> {
  const title = typeof groupTitle === 'string' ? groupTitle.trim() : '';
  if (!title || isWorkbenchTabGroupTitle(title))
    return void (await new WorkspacePageGroup().joinGroup(tabId, () => {}).catch(() => {}));
  if (!chrome.tabs?.group || !chrome.tabGroups?.update) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  const existing = (await queryGroups()).find(
    (g) => g.windowId === tab.windowId && g.title?.trim() === title,
  );
  if (existing) {
    if (tab.groupId !== existing.id)
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return;
  }
  await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [tabId] }), {
    title: title.slice(0, 80),
  });
}
async function waitTabComplete(
  tabId: number,
  timeoutMs: number,
  opts?: {
    prevUrl?: string;
    onLoading?: () => Promise<void>;
    triggerNavigation?: () => Promise<void>;
    checkUnpermittedOrigin?: boolean;
    requestedOrigin?: string;
  },
): Promise<chrome.tabs.Tab> {
  const deadline = Date.now() + timeoutMs;
  const staleUntil = Date.now() + Math.min(opts?.prevUrl !== undefined ? 2_500 : 400, timeoutMs);
  let wakeup: (() => void) | undefined;
  let seenLoading = false;
  let earlyInjectedUrl: string | undefined;
  let unpermittedSinceMs: number | undefined;
  const onUpdate = (id: number, info: { status?: string; url?: string }) => {
    if (id !== tabId) return;
    if (info.status === 'loading') {
      seenLoading = true;
      if (opts?.onLoading) wakeup?.();
    } else if (info.status === 'complete') {
      wakeup?.();
    } else if (typeof info.url === 'string' && opts?.onLoading) {
      wakeup?.();
    }
  };
  chrome.tabs?.onUpdated?.addListener?.(onUpdate);
  try {
    if (opts?.triggerNavigation) {
      await opts.triggerNavigation();
    }
    while (true) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'loading') seenLoading = true;
      if (
        tab.status === 'loading' &&
        opts?.onLoading &&
        isWebUrl(tab.url) &&
        (opts.prevUrl === undefined || tab.url !== opts.prevUrl) &&
        tab.url !== earlyInjectedUrl
      ) {
        earlyInjectedUrl = tab.url;
        await opts.onLoading().catch(() => {});
      }
      const stale =
        opts?.prevUrl !== undefined &&
        tab.url === opts.prevUrl &&
        !seenLoading &&
        Date.now() < staleUntil;
      let effectiveUrl: string | undefined = isWebUrl(tab.url) ? tab.url : undefined;
      if (opts?.checkUnpermittedOrigin && !effectiveUrl && !stale) {
        effectiveUrl = await readTabTargetUrl(tabId);
      }
      if (opts?.checkUnpermittedOrigin && effectiveUrl && !stale) {
        const curOrigin = resolveOrigin(effectiveUrl);
        const diffOrigin =
          !opts.requestedOrigin || (curOrigin !== undefined && curOrigin !== opts.requestedOrigin);
        if (diffOrigin && !(await hasOriginPermission(effectiveUrl))) {
          unpermittedSinceMs ??= Date.now();
          if (tab.status === 'complete' || Date.now() - unpermittedSinceMs >= 2_500) {
            throw Error(`TAB_REDIRECTED_NO_HOST_PERMISSION:${effectiveUrl}`);
          }
        } else {
          unpermittedSinceMs = undefined;
        }
      } else {
        unpermittedSinceMs = undefined;
      }
      if (tab.status === 'complete' && isWebUrl(tab.url) && !stale) return tab;
      const rem = deadline - Date.now();
      if (rem <= 0) throw Error('TAB_LOAD_TIMEOUT');
      await Promise.race([
        sleep(Math.min(120, rem)),
        new Promise<void>((r) => {
          wakeup = r;
        }),
      ]);
      wakeup = undefined;
    }
  } finally {
    chrome.tabs?.onUpdated?.removeListener?.(onUpdate);
  }
}
async function activateTabAndWindow(tabId: number, tab: chrome.tabs.Tab): Promise<void> {
  if (!tab.active && chrome.tabs?.update)
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  const wid = tab.windowId;
  if (typeof wid !== 'number' || wid < 0 || !chrome.windows?.get || !chrome.windows?.update) return;
  const win = await chrome.windows.get(wid).catch(() => null);
  if (win && (win.state === 'minimized' || !win.focused)) {
    const patch =
      win.state === 'minimized' ? { focused: true, state: 'normal' as const } : { focused: true };
    await chrome.windows.update(wid, patch).catch(() => {});
  }
}
export async function ensureTabWorker(rawReq: unknown): Promise<Record<string, unknown>> {
  const req = asRec(rawReq);
  const workerKey = checkKey(req.workerKey);
  const loadTimeoutMs = boundMs(req.loadTimeoutMs, 15_000);
  const rawNavUrl = typeof req.navigateUrl === 'string' ? req.navigateUrl.trim() : '';
  if (rawNavUrl && !isWebUrl(rawNavUrl)) throw Error('TAB_URL_INVALID');
  const navigateUrl = rawNavUrl || undefined;
  const prefixSet = new Set<string>();
  const addPrefix = (v: unknown) => typeof v === 'string' && v.trim() && prefixSet.add(v.trim());
  if (req.reuseExisting !== false) {
    addPrefix(req.matchUrlPrefix);
    if (Array.isArray(req.matchUrlPrefixes)) req.matchUrlPrefixes.forEach(addPrefix);
  }
  let tab: chrome.tabs.Tab | undefined;
  let reused = false;
  let created = false;
  let navigated = false;
  let prevUrl: string | undefined;
  if (req.tabId !== undefined) {
    const id = posInt(req.tabId);
    if (!id) throw Error('TAB_ID_INVALID');
    tab = await chrome.tabs.get(id);
    if (!isWebUrl(tab.url) && !(navigateUrl && tab.url === 'about:blank')) {
      throw Error('TAB_URL_UNSUPPORTED');
    }
    reused = true;
  } else if (prefixSet.size > 0) {
    tab = await findMatchingTab([...prefixSet]);
    if (tab) reused = true;
  }
  const hostEpoch = await getHostEpoch();
  const groupTitle = typeof req.groupTitle === 'string' ? req.groupTitle : undefined;
  if (!tab) {
    if (req.openIfMissing === false) throw Error('TAB_NOT_FOUND');
    const createUrl = isWebUrl(req.url) ? req.url : navigateUrl;
    if (!createUrl) throw Error('TAB_URL_INVALID');
    tab = await chrome.tabs.create({ url: createUrl, active: Boolean(req.active) });
    created = true;
  }
  const tabId = posInt(tab.id);
  if (!tabId) throw Error('TAB_CREATE_FAILED');
  const shouldNavigate = Boolean(reused && navigateUrl && tab.url !== navigateUrl);
  if (shouldNavigate) {
    prevUrl = typeof tab.url === 'string' ? tab.url : '';
    navigated = true;
  }
  if (req.preventDiscard !== false && typeof chrome.tabs?.update === 'function')
    void chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  let deferredSetup: Promise<void> | undefined;
  if (created) {
    // Attach waitTabComplete onUpdated listener immediately for fresh tabs; finish window/group setup concurrently
    const tasks: Array<Promise<unknown>> = [assignGroup(tabId, groupTitle).catch(() => {})];
    if (req.active === true) {
      tasks.push(activateTabAndWindow(tabId, tab).catch(() => {}));
    }
    deferredSetup = Promise.all(tasks).then(() => {});
  } else {
    // For reused tabs, finish group/window setup BEFORE triggering chrome.tabs.update so onUpdated never races
    if (req.active === true) await activateTabAndWindow(tabId, tab);
    await assignGroup(tabId, groupTitle).catch(() => {});
  }
  const earlyHook =
    req.injectEarly === true && workerKey !== SYSTEM_PROBE_KEY && (created || navigated)
      ? async () => {
          await injectWorker(tabId, workerKey).catch(() => {});
          if (hostEpoch) {
            await execMain(tabId, pageStampAndReadVersion, [workerKey, hostEpoch]).catch(() => {});
          }
        }
      : undefined;
  const triggerNavigation =
    navigated && navigateUrl
      ? async () => {
          await chrome.tabs.update(tabId, { url: navigateUrl });
        }
      : undefined;
  const requestedOrigin = resolveOrigin(navigateUrl ?? req.url);
  tab = await waitTabComplete(tabId, loadTimeoutMs, {
    ...(navigated ? { prevUrl } : {}),
    ...(earlyHook ? { onLoading: earlyHook } : {}),
    ...(triggerNavigation ? { triggerNavigation } : {}),
    ...(workerKey !== SYSTEM_PROBE_KEY
      ? {
          checkUnpermittedOrigin: true,
          ...(requestedOrigin ? { requestedOrigin } : {}),
        }
      : {}),
  });
  if (deferredSetup) await deferredSetup;
  let workerVersion = (await execMain(tabId, pageReadVersion, [workerKey, hostEpoch])) ?? null;
  if (!workerVersion) {
    if (workerKey === SYSTEM_PROBE_KEY) workerVersion = 'system-probe-1';
    else {
      await injectWorker(tabId, workerKey);
      workerVersion =
        (await execMain(tabId, pageStampAndReadVersion, [workerKey, hostEpoch])) ?? null;
      if (!workerVersion) {
        // Handle mid-injection client-side redirect / navigation settle (e.g. TikTok hydration)
        await sleep(350);
        tab = await waitTabComplete(tabId, Math.min(loadTimeoutMs, 10_000), {
          ...(workerKey !== SYSTEM_PROBE_KEY
            ? {
                checkUnpermittedOrigin: true,
                ...(requestedOrigin ? { requestedOrigin } : {}),
              }
            : {}),
        });
        await injectWorker(tabId, workerKey);
        workerVersion =
          (await execMain(tabId, pageStampAndReadVersion, [workerKey, hostEpoch])) ?? null;
      }
      if (!workerVersion) throw Error('TAB_WORKER_NOT_REGISTERED');
    }
  }
  return {
    tabId,
    windowId: typeof tab.windowId === 'number' && tab.windowId >= 0 ? tab.windowId : 0,
    url: String(tab.url ?? '').slice(0, 4096),
    title: String(tab.title ?? '').slice(0, 512),
    workerKey,
    workerVersion: workerVersion.slice(0, 64),
    reused,
    created,
  };
}
export async function callTabWorker(rawReq: unknown): Promise<Record<string, unknown>> {
  const req = asRec(rawReq);
  const tabId = posInt(req.tabId);
  if (!tabId) throw Error('TAB_ID_INVALID');
  const workerKey = checkKey(req.workerKey);
  const method = typeof req.method === 'string' ? req.method.trim() : '';
  if (!method) throw Error('TAB_WORKER_METHOD_INVALID');
  const timeoutMs = boundMs(req.timeoutMs, 30_000);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, error: 'TAB_CLOSED', code: 'TAB_CLOSED' };
  const tabUrl = String(tab.url ?? '').slice(0, 4096);
  const fail = (error: string, code: string, reinjected?: boolean) => ({
    ok: false,
    error: error.slice(0, 2000),
    code: code.slice(0, 80),
    tabUrl,
    ...(reinjected ? { reinjected } : {}),
  });
  let reinjected = false;
  try {
    if (method === '__ping__') {
      const waited = await withBoundedWait(execMain(tabId, pagePing, []), timeoutMs);
      return waited.completed
        ? { ok: true, result: waited.value, tabUrl }
        : fail('TAB_WORKER_TIMEOUT', 'WORKER_TIMEOUT');
    }
    const hostEpoch = await getHostEpoch();
    const has = req.params !== undefined;
    const args: [string, string, unknown, boolean, string | null] = [
      workerKey,
      method,
      has ? req.params : null,
      has,
      hostEpoch,
    ];
    const runInvoke = async () => {
      let out = await execMain(tabId, pageInvoke, args);
      if (out?.workerMissing && workerKey !== SYSTEM_PROBE_KEY) {
        reinjected = true;
        await injectWorker(tabId, workerKey);
        if (hostEpoch) {
          await execMain(tabId, pageStampAndReadVersion, [workerKey, hostEpoch]);
        }
        out = await execMain(tabId, pageInvoke, args);
      }
      return out;
    };
    const waited = await withBoundedWait(runInvoke(), timeoutMs);
    if (!waited.completed) return fail('TAB_WORKER_TIMEOUT', 'WORKER_TIMEOUT', reinjected);
    const out = waited.value;
    if (!out || out.workerMissing)
      return fail('TAB_WORKER_NOT_REGISTERED', 'TRANSPORT_ERROR', reinjected);
    return out.ok
      ? { ok: true, result: out.result, tabUrl, ...(reinjected ? { reinjected } : {}) }
      : fail(out.error, out.code ?? 'BUSINESS_ERROR', reinjected);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const closed = /No tab with id|closed|cannot be edited/i.test(msg);
    return fail(msg, closed ? 'TAB_CLOSED' : 'TRANSPORT_ERROR', reinjected);
  }
}
