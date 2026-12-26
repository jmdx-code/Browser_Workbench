import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorkspaceService } from '../application/workspace-service.js';
import { isSyntheticProfileAlias, profileDisplayName } from '../shared/contracts.js';
import {
  PluginTaskError,
  type BrowserServiceEntry,
  type BrowserServiceId,
  type BrowserServiceMatrixBrowser,
  type BrowserServiceMatrixSnapshot,
  type BrowserServiceStatus,
  type PluginBrowserServiceDriver,
  type PluginBrowserTabInfo,
  type PluginErrorCode,
  type PluginServicesFacade,
} from '../shared/plugin-sdk.js';
import type { TabWorkerCluster } from './tab-worker-cluster.js';

const SERVICE_URLS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  [
    ['notebooklm', 'https://notebooklm.google.com/ https://notebook.google.com/'],
    ['colab', 'https://colab.research.google.com/'],
    ['ai-studio', 'https://aistudio.google.com/'],
    ['google-translate', 'https://translate.google.com/'],
    ['google-lens', 'https://lens.google.com/'],
    ['facebook', 'https://www.facebook.com/ https://m.facebook.com/ https://web.facebook.com/'],
    ['instagram', 'https://www.instagram.com/'],
    ['tiktok', 'https://www.tiktok.com/'],
    ['youtube', 'https://www.youtube.com/ https://m.youtube.com/'],
  ].map(([k, v]) => [k ?? '', (v ?? '').split(' ')]),
);
const ERR_MSGS: Partial<Record<PluginErrorCode, string>> = {
  BROWSER_OFFLINE: '浏览器未在线，请先启动浏览器',
  CAPABILITY_MISSING: '扩展缺少标签页工作器能力，请重载扩展',
  LOGIN_REQUIRED: '账号未登录，请先在浏览器中登录',
  VERIFICATION_REQUIRED: '触发安全验证，请在浏览器中手动处理',
  TAB_CLOSED: '目标标签页已关闭，请重试',
  WORKER_TIMEOUT: '页面加载或检测超时，请重试',
};
type InternalEntry = BrowserServiceEntry & { ownedTabId?: number | undefined };
export interface BrowserServiceRegistryDeps {
  readonly stateFilePath: string;
  readonly workspaceService: Pick<WorkspaceService, 'snapshot'>;
  readonly tabWorkerCluster: TabWorkerCluster;
  readonly onChange?: ((reason?: string) => void) | undefined;
}
const keyOf = (pid: string, sid: string): string => `${pid}::${sid}`;
const pubEntry = ({ ownedTabId: _o, ...pub }: InternalEntry): BrowserServiceEntry => pub;

const mkEntry = (
  profileId: string,
  serviceId: BrowserServiceId,
  enabled: boolean,
  status: BrowserServiceStatus,
  extra?: Partial<InternalEntry>,
): InternalEntry => ({
  profileId,
  serviceId,
  enabled,
  status,
  updatedAtMs: extra?.updatedAtMs ?? Date.now(),
  ...(extra?.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
  ...(extra?.message !== undefined ? { message: extra.message } : {}),
  ...(extra?.tabId !== undefined ? { tabId: extra.tabId } : {}),
  ...(extra?.url !== undefined ? { url: extra.url } : {}),
  ...(extra?.ownedTabId !== undefined ? { ownedTabId: extra.ownedTabId } : {}),
});
const mkErr = (
  pid: string,
  sid: string,
  code: PluginErrorCode | (string & {}),
  msg?: string,
  extra?: Partial<InternalEntry>,
) =>
  mkEntry(pid, sid, true, 'error', {
    ...extra,
    errorCode: code,
    message: msg ?? ERR_MSGS[code as PluginErrorCode] ?? '服务校验失败',
  });

function evalTab(
  pid: string,
  sid: string,
  tabId: number,
  url: string,
  title: string,
  ownedTabId?: number,
): InternalEntry {
  const u = url.toLowerCase();
  const t = title.toLowerCase();
  const gateRe = /\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//;
  const loginRe =
    /accounts\.google\.com\/(?:v3\/)?(?:signin|servicelogin|interactivelogin)|\/(?:trynow|welcome)(?:[/?#]|$)|facebook\.com\/login|instagram\.com\/accounts\/login|tiktok\.com\/login/;
  if (gateRe.test(u) || /verify you are human|unusual traffic/.test(t)) {
    return mkErr(pid, sid, 'VERIFICATION_REQUIRED', undefined, { tabId, url, ownedTabId });
  }
  return loginRe.test(u)
    ? mkErr(pid, sid, 'LOGIN_REQUIRED', undefined, { tabId, url, ownedTabId })
    : mkEntry(pid, sid, true, 'ready', { tabId, url, ownedTabId });
}

export class BrowserServiceRegistry {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly drivers = new Map<
    string,
    { pluginId: string; driver: PluginBrowserServiceDriver }
  >();
  private readonly ops = new Map<string, { seq: number; ctrl: AbortController }>();
  private opSeq = 0;
  private loadPromise: Promise<void> | null = null;
  private persistQueue: Promise<void> = Promise.resolve();
  private emitter: ((reason?: string) => void) | undefined;
  constructor(private readonly deps: BrowserServiceRegistryDeps) {
    this.emitter = deps.onChange;
  }
  setChangeEmitter(emit: (reason?: string) => void): void {
    this.emitter = emit;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = readFile(this.deps.stateFilePath, 'utf8')
        .then((raw) => {
          const data = JSON.parse(raw) as {
            enabled?: Array<{ profileId?: unknown; serviceId?: unknown }>;
          };
          for (const item of data.enabled ?? []) {
            if (typeof item?.profileId !== 'string' || typeof item?.serviceId !== 'string')
              continue;
            const k = keyOf(item.profileId, item.serviceId);
            if (!this.entries.has(k))
              this.entries.set(
                k,
                mkEntry(item.profileId, item.serviceId, true, 'idle', { updatedAtMs: 0 }),
              );
          }
        })
        .catch(() => {});
    }
    return this.loadPromise;
  }

  private persist(): Promise<void> {
    const enabled = [...this.entries.values()]
      .filter((e) => e.enabled)
      .map((e) => ({ profileId: e.profileId, serviceId: String(e.serviceId) }));
    this.persistQueue = this.persistQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(this.deps.stateFilePath), { recursive: true });
        const tmp = `${this.deps.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: 1, enabled }, null, 2), 'utf8');
        await rename(tmp, this.deps.stateFilePath);
      });
    return this.persistQueue;
  }

  registerDriver(pid: string, sid: BrowserServiceId, driver: PluginBrowserServiceDriver): void {
    this.drivers.set(String(sid), { pluginId: pid, driver });
  }

  unregisterDriver(pid: string, sid: BrowserServiceId): void {
    if (this.drivers.get(String(sid))?.pluginId === pid) this.drivers.delete(String(sid));
  }

  unregisterPluginDrivers(pluginId: string): void {
    for (const [sid, item] of this.drivers.entries())
      if (item.pluginId === pluginId) this.drivers.delete(sid);
  }

  getEntry(pid: string, sid: BrowserServiceId): BrowserServiceEntry | undefined {
    const e = this.entries.get(keyOf(pid, String(sid)));
    return e ? pubEntry(e) : undefined;
  }

  reportStatus(input: Parameters<PluginServicesFacade['reportStatus']>[0]): void {
    const k = keyOf(input.profileId, String(input.serviceId));
    const prev = this.entries.get(k);
    if (input.status === 'error' && input.errorCode === 'TAB_CLOSED') {
      this.entries.set(k, mkEntry(input.profileId, input.serviceId, false, 'idle'));
      if (prev?.enabled) {
        void this.persist().catch(() => {});
      }
      this.emitter?.('browser-services');
      return;
    }
    const enabled = prev?.enabled ?? input.status !== 'idle';
    this.entries.set(
      k,
      mkEntry(input.profileId, input.serviceId, enabled, input.status, {
        ...input,
        ownedTabId: prev?.ownedTabId,
      }),
    );
    this.emitter?.('browser-services');
  }

  private async resetClosedEntry(
    pid: string,
    sid: string,
    prev: InternalEntry,
    drv?: PluginBrowserServiceDriver,
  ): Promise<void> {
    this.entries.set(keyOf(pid, sid), mkEntry(pid, sid, false, 'idle'));
    if (drv?.disable) {
      const ctrl = new AbortController();
      const tabArg = prev.tabId !== undefined ? { tabId: prev.tabId } : {};
      void Promise.resolve()
        .then(() => drv.disable?.({ profileId: pid, ...tabArg, signal: ctrl.signal }))
        .catch(() => {});
    }
    await this.persist().catch(() => {});
    this.emitter?.('browser-services');
  }

  private async reconcileEntry(
    pid: string,
    sid: string,
    tabs: readonly PluginBrowserTabInfo[],
  ): Promise<void> {
    const k = keyOf(pid, sid);
    const entry = this.entries.get(k);
    if (!entry?.enabled || entry.status === 'starting') return;
    const drv = this.drivers.get(sid)?.driver;
    if (drv?.reconcile) {
      const rec = await Promise.resolve()
        .then(() => drv.reconcile?.({ profileId: pid, tabs }) ?? null)
        .catch(() => null);
      if (rec) {
        if (rec.errorCode === 'TAB_CLOSED') {
          await this.resetClosedEntry(pid, sid, entry, drv);
          return;
        }
        this.entries.set(
          k,
          mkEntry(pid, sid, true, rec.status, { ...rec, ownedTabId: entry.ownedTabId }),
        );
      }
      return;
    }
    const prefixes = SERVICE_URLS[sid];
    if (!prefixes) return;
    const byId = entry.tabId !== undefined ? tabs.find((t) => t.tabId === entry.tabId) : undefined;
    const tab = byId ?? tabs.find((t) => prefixes.some((p) => t.url.toLowerCase().startsWith(p)));
    if (!tab) {
      await this.resetClosedEntry(pid, sid, entry, drv);
      return;
    }
    const evaluated = evalTab(pid, sid, tab.tabId, tab.url, tab.title, entry.ownedTabId);
    if (entry.status !== 'ready') {
      if (evaluated.status !== 'ready') {
        this.entries.set(k, evaluated);
      } else if (
        entry.status === 'idle' ||
        entry.errorCode === 'BROWSER_OFFLINE' ||
        entry.errorCode === 'TAB_CLOSED'
      ) {
        this.entries.set(
          k,
          mkErr(pid, sid, 'UNVERIFIED', '服务状态尚未验证，请点击重检', {
            tabId: tab.tabId,
            url: tab.url,
            ownedTabId: entry.ownedTabId,
          }),
        );
      }
      return;
    }
    this.entries.set(k, evaluated);
  }

  async getSnapshot(
    serviceIds?: readonly BrowserServiceId[],
  ): Promise<BrowserServiceMatrixSnapshot> {
    await this.ensureLoaded();
    const snap = await this.deps.workspaceService.snapshot();
    const onlineProfiles = snap.profiles.filter((p) => p.online);
    const onlineIds = new Set(onlineProfiles.map((p) => p.id));
    for (const [k, e] of this.entries.entries()) {
      if (!onlineIds.has(e.profileId) && e.enabled && e.status !== 'starting') {
        this.entries.set(
          k,
          mkErr(e.profileId, String(e.serviceId), 'BROWSER_OFFLINE', '浏览器已离线'),
        );
      }
    }
    const reqIds = (serviceIds ?? []).map(String).filter(Boolean);
    await Promise.all(
      onlineProfiles.map(async (p) => {
        const ids = new Set<string>(reqIds);
        for (const e of this.entries.values())
          if (e.profileId === p.id && e.enabled) ids.add(String(e.serviceId));
        if (ids.size > 0) {
          this.deps.tabWorkerCluster.invalidateTabsCache(p.id);
        }
        const tabs =
          ids.size > 0 ? await this.deps.tabWorkerCluster.listTabs(p.id).catch(() => null) : null;
        if (tabs) for (const sid of ids) await this.reconcileEntry(p.id, sid, tabs);
      }),
    );
    const emitIds =
      reqIds.length > 0
        ? reqIds
        : [...new Set([...Object.keys(SERVICE_URLS), ...this.drivers.keys()])];
    const browsers: BrowserServiceMatrixBrowser[] = onlineProfiles.map((p) => {
      const services: Record<string, BrowserServiceEntry> = {};
      for (const sid of emitIds) {
        const cur = this.entries.get(keyOf(p.id, sid));
        services[sid] = cur ? pubEntry(cur) : mkEntry(p.id, sid, false, 'idle', { updatedAtMs: 0 });
      }
      return {
        profileId: p.id,
        displayName: profileDisplayName(p),
        alias: isSyntheticProfileAlias(p.alias) ? '' : p.alias,
        online: p.online,
        supportsTabWorkers: p.capabilities.includes('plugin-tab-workers-v1'),
        services,
      };
    });
    return { browsers, updatedAtMs: Date.now() };
  }

  async getReadyProfileIds(serviceId: BrowserServiceId): Promise<string[]> {
    const snap = await this.getSnapshot([serviceId]);
    const sid = String(serviceId);
    return snap.browsers
      .filter((b) => b.services[sid]?.enabled && b.services[sid]?.status === 'ready')
      .map((b) => b.profileId);
  }

  private async verifyService(
    pid: string,
    sid: string,
    signal: AbortSignal,
  ): Promise<InternalEntry> {
    const snap = await this.deps.workspaceService.snapshot();
    if (!snap.profiles.find((p) => p.id === pid)?.online) return mkErr(pid, sid, 'BROWSER_OFFLINE');
    try {
      const drv = this.drivers.get(sid)?.driver;
      if (drv) {
        const r = await drv.ensureReady({ profileId: pid, signal });
        return r.ok
          ? mkEntry(pid, sid, true, 'ready', r)
          : mkErr(pid, sid, r.errorCode ?? 'BUSINESS_ERROR', r.message, r);
      }
      const prefixes = SERVICE_URLS[sid];
      const url = prefixes?.[0];
      if (!url || !prefixes) return mkErr(pid, sid, 'BUSINESS_ERROR', `未配置服务 ${sid}`);
      const h = await this.deps.tabWorkerCluster.ensure({
        profileId: pid,
        workerKey: '__system--probe',
        url,
        matchUrlPrefix: url,
        matchUrlPrefixes: prefixes,
        reuseExisting: true,
        openIfMissing: true,
        active: true,
        preventDiscard: true,
        allowAutoLaunch: false,
        signal,
      });
      const ping = await h
        .call<{ url?: string; title?: string }>('__ping__', undefined, { timeoutMs: 8000, signal })
        .catch(() => ({ url: h.url, title: h.title }));
      const owned = h.created ? h.tabId : undefined;
      return evalTab(pid, sid, h.tabId, ping.url || h.url, ping.title || h.title, owned);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '服务校验失败');
      return err instanceof PluginTaskError
        ? mkErr(pid, sid, err.code, ERR_MSGS[err.code] ?? err.message)
        : mkErr(pid, sid, 'BUSINESS_ERROR', msg);
    }
  }

  async toggle(input: Parameters<PluginServicesFacade['toggle']>[0]): Promise<BrowserServiceEntry> {
    await this.ensureLoaded();
    const { profileId: pid, serviceId, enabled } = input;
    const sid = String(serviceId);
    const k = keyOf(pid, sid);
    this.ops.get(k)?.ctrl.abort('SUPERSEDED');
    const seq = ++this.opSeq;
    const ctrl = new AbortController();
    this.ops.set(k, { seq, ctrl });
    const prev = this.entries.get(k);
    try {
      if (!enabled) {
        const idle = mkEntry(pid, serviceId, false, 'idle');
        this.entries.set(k, idle);
        this.emitter?.('browser-services');
        const persistP = this.persist();
        const drv = this.drivers.get(sid)?.driver;
        if (drv?.disable) {
          const tabArg = prev?.tabId !== undefined ? { tabId: prev.tabId } : {};
          await drv.disable({ profileId: pid, ...tabArg, signal: ctrl.signal }).catch(() => {});
        } else if (prev?.ownedTabId !== undefined) {
          await this.deps.tabWorkerCluster.closeTab(pid, prev.ownedTabId).catch(() => false);
        }
        await persistP;
        return pubEntry(idle);
      }
      this.entries.set(
        k,
        mkEntry(pid, serviceId, true, 'starting', { ownedTabId: prev?.ownedTabId }),
      );
      this.emitter?.('browser-services');
      const persistP = this.persist();
      const next = await this.verifyService(pid, sid, ctrl.signal);
      if (this.ops.get(k)?.seq === seq) {
        this.entries.set(k, { ...next, ownedTabId: next.ownedTabId ?? prev?.ownedTabId });
        this.emitter?.('browser-services');
      }
      await persistP;
      return pubEntry(this.entries.get(k) ?? next);
    } finally {
      if (this.ops.get(k)?.seq === seq) this.ops.delete(k);
    }
  }

  recheck = (input: Parameters<PluginServicesFacade['recheck']>[0]) =>
    this.toggle({ ...input, enabled: true });

  forPlugin = (pluginId: string): PluginServicesFacade => ({
    registerDriver: (sid, driver) => this.registerDriver(pluginId, sid, driver),
    unregisterDriver: (sid) => this.unregisterDriver(pluginId, sid),
    getSnapshot: (sids) => this.getSnapshot(sids),
    getReadyProfileIds: (sid) => this.getReadyProfileIds(sid),
    reportStatus: (input) => this.reportStatus(input),
    toggle: (input) => this.toggle(input),
    recheck: (input) => this.recheck(input),
  });
}
