import {
  PluginRegistryFileSchema,
  type BrowserServiceEntry,
  type BrowserServiceId,
  type BrowserServiceMatrixSnapshot,
  type PluginCapabilityHandler,
  type PluginCapabilityInfo,
  type PluginHostSdk,
  type PluginHttpHandler,
  type PluginHttpRequest,
  type PluginHttpResponse,
  type PluginManifest,
  type PluginSource,
  type PluginStatusSnapshot,
  type PluginsOverview,
  type WorkbenchPluginModule,
} from '../shared/plugin-sdk.js';
import type { FeatureExecutionRegistry } from './feature-execution-registry.js';
import type { WorkspaceEventHub } from './workspace-event-hub.js';

export interface DiscoveredPluginCandidate {
  readonly manifest: PluginManifest;
  readonly source: PluginSource;
  readonly rootDir: string;
  readonly entryPath: string;
  readonly uiDir: string | null;
}

export interface PluginRuntimeAsset {
  readonly filePath: string;
  readonly contentType: string;
}

export interface PluginRuntimePort {
  readonly externalDir: string;
  discoverCandidates(): Promise<DiscoveredPluginCandidate[]>;
  readRegistry(): Promise<{ disabledIds: string[] }>;
  writeRegistry(disabledIds: readonly string[]): Promise<void>;
  loadModule(entryPath: string, bustCache: boolean): Promise<WorkbenchPluginModule>;
  createSdk(context: {
    candidate: DiscoveredPluginCandidate;
    signal: AbortSignal;
    registerRoute: (method: 'GET' | 'POST', subPath: string, handler: PluginHttpHandler) => void;
    registerCapability: (capabilityId: string, handler: PluginCapabilityHandler) => void;
    invokeCapability: (
      callerPluginId: string,
      capabilityId: string,
      input: unknown,
      signal?: AbortSignal,
    ) => Promise<unknown>;
    listCapabilities: () => PluginCapabilityInfo[];
    setExecutionParticipant: (participant: {
      isProfileRunning(profileId: string): boolean | Promise<boolean>;
      hasActiveExecution(): boolean | Promise<boolean>;
      stopProfiles?(profileIds: readonly string[]): Promise<void>;
    }) => void;
    emitEvent: (reason?: string) => void;
  }): Promise<PluginHostSdk>;
  disposePluginResources(pluginId: string): Promise<void>;
  resolveUiAsset(uiDir: string, relPath: string): Promise<PluginRuntimeAsset | null>;
  readAssetBytes(filePath: string): Promise<Uint8Array>;
  openExternalDirectory(): Promise<string>;
  setBrowserServiceChangeEmitter?(emit: (reason?: string) => void): void;
  unregisterPluginServiceDrivers?(pluginId: string): void;
  getBrowserServicesSnapshot?(
    serviceIds?: readonly BrowserServiceId[],
  ): Promise<BrowserServiceMatrixSnapshot>;
  toggleBrowserService?(input: {
    profileId: string;
    serviceId: BrowserServiceId;
    enabled: boolean;
  }): Promise<BrowserServiceEntry>;
  recheckBrowserService?(input: {
    profileId: string;
    serviceId: BrowserServiceId;
  }): Promise<BrowserServiceEntry>;
}

interface LoadedPluginRecord {
  candidate: DiscoveredPluginCandidate;
  enabled: boolean;
  state: 'active' | 'disabled' | 'error';
  lastError: string | null;
  loadedAt: number | null;
  abortController: AbortController | null;
  module: WorkbenchPluginModule | null;
  routes: Map<string, PluginHttpHandler>;
  capabilities: Map<string, { summary: string; handler: PluginCapabilityHandler }>;
  participant: {
    isProfileRunning(profileId: string): boolean | Promise<boolean>;
    hasActiveExecution(): boolean | Promise<boolean>;
    stopProfiles?(profileIds: readonly string[]): Promise<void>;
  } | null;
}

const normalizeSubPath = (subPath: string): string => {
  const trimmed = subPath.trim();
  if (!trimmed || trimmed === '/') return '/';
  return '/' + trimmed.replace(/^\/+|\/+$/g, '');
};

const routeKey = (method: 'GET' | 'POST', subPath: string) =>
  `${method}:${normalizeSubPath(subPath)}`;

const boundedWait = async (promise: Promise<unknown>, timeoutMs: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class PluginHostService {
  private readonly records = new Map<string, LoadedPluginRecord>();
  private readonly disabledIds = new Set<string>();
  private readonly opLocks = new Map<string, Promise<unknown>>();
  private initialized = false;

  constructor(
    private readonly runtime: PluginRuntimePort,
    private readonly featureExecution?: FeatureExecutionRegistry | undefined,
    private readonly eventHub?: WorkspaceEventHub | undefined,
  ) {
    this.runtime.setBrowserServiceChangeEmitter?.((reason) =>
      this.emitPluginChange(reason ?? 'browser-services'),
    );
  }

  private withPluginLock<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.opLocks.get(pluginId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    this.opLocks.set(pluginId, next);
    void next
      .finally(() => {
        if (this.opLocks.get(pluginId) === next) this.opLocks.delete(pluginId);
      })
      .catch(() => {});
    return next;
  }

  private emitPluginChange(reason: string): void {
    this.eventHub?.emit(['plugins', 'runtime-summary'], reason);
  }

  async discoverAndLoadAll(): Promise<void> {
    const reg = PluginRegistryFileSchema.parse(await this.runtime.readRegistry());
    this.disabledIds.clear();
    for (const id of reg.disabledIds) this.disabledIds.add(id);
    const candidates = await this.runtime.discoverCandidates();
    for (const candidate of candidates) {
      await this.withPluginLock(candidate.manifest.id, async () => {
        const enabled = !this.disabledIds.has(candidate.manifest.id);
        await this.activateCandidateUnlocked(candidate, enabled, false);
      });
    }
    this.initialized = true;
    this.emitPluginChange('plugins:discover');
  }

  async rescan(): Promise<PluginsOverview> {
    const candidates = await this.runtime.discoverCandidates();
    const nextIds = new Set(candidates.map((c) => c.manifest.id));
    for (const existingId of [...this.records.keys()]) {
      if (!nextIds.has(existingId)) {
        await this.withPluginLock(existingId, async () => {
          await this.deactivateRecordUnlocked(existingId);
          this.records.delete(existingId);
        });
      }
    }
    for (const candidate of candidates) {
      await this.withPluginLock(candidate.manifest.id, async () => {
        const enabled = !this.disabledIds.has(candidate.manifest.id);
        const existing = this.records.get(candidate.manifest.id);
        if (!existing) {
          await this.activateCandidateUnlocked(candidate, enabled, true);
        } else if (
          existing.candidate.entryPath !== candidate.entryPath ||
          existing.candidate.manifest.version !== candidate.manifest.version ||
          existing.candidate.source !== candidate.source
        ) {
          await this.deactivateRecordUnlocked(candidate.manifest.id);
          await this.activateCandidateUnlocked(candidate, enabled, true);
        }
      });
    }
    this.emitPluginChange('plugins:rescan');
    return this.overview();
  }

  private async deactivateRecordUnlocked(pluginId: string): Promise<void> {
    const record = this.records.get(pluginId);
    if (!record) return;
    record.abortController?.abort('PLUGIN_DEACTIVATED');
    if (record.module?.deactivate) {
      await boundedWait(
        Promise.resolve().then(() => record.module?.deactivate?.()),
        5_000,
      ).catch(() => {});
    }
    record.routes.clear();
    record.capabilities.clear();
    record.participant = null;
    record.module = null;
    record.abortController = null;
    this.runtime.unregisterPluginServiceDrivers?.(pluginId);
    this.featureExecution?.unregister(`plugin:${pluginId}`);
    await this.runtime.disposePluginResources(pluginId).catch(() => {});
  }

  private async activateCandidateUnlocked(
    candidate: DiscoveredPluginCandidate,
    enabled: boolean,
    bustCache: boolean,
  ): Promise<LoadedPluginRecord> {
    const id = candidate.manifest.id;
    await this.deactivateRecordUnlocked(id);
    const rec: LoadedPluginRecord = {
      candidate,
      enabled,
      state: enabled ? 'active' : 'disabled',
      lastError: null,
      loadedAt: null,
      abortController: null,
      module: null,
      routes: new Map(),
      capabilities: new Map(),
      participant: null,
    };
    this.records.set(id, rec);
    if (!enabled) return rec;

    const ctrl = new AbortController();
    rec.abortController = ctrl;
    try {
      const mod = await this.runtime.loadModule(candidate.entryPath, bustCache);
      if (typeof mod?.activate !== 'function') {
        throw Error('PLUGIN_MISSING_ACTIVATE');
      }
      const declaredCaps = new Map(candidate.manifest.capabilities.map((c) => [c.id, c.summary]));
      const sdk = await this.runtime.createSdk({
        candidate,
        signal: ctrl.signal,
        registerRoute: (method, subPath, handler) => {
          if (this.records.get(id) !== rec || ctrl.signal.aborted) return;
          rec.routes.set(routeKey(method, subPath), handler);
        },
        registerCapability: (capId, handler) => {
          if (this.records.get(id) !== rec || ctrl.signal.aborted) return;
          if (!declaredCaps.has(capId)) {
            throw Error(`CAPABILITY_NOT_DECLARED_IN_MANIFEST: ${capId}`);
          }
          rec.capabilities.set(capId, {
            summary: declaredCaps.get(capId) ?? capId,
            handler,
          });
        },
        invokeCapability: (callerPluginId, capabilityId, input, sig) =>
          this.invokeCapability(capabilityId, input, {
            callerPluginId,
            signal: sig ?? ctrl.signal,
          }),
        listCapabilities: () => this.listCapabilities(),
        setExecutionParticipant: (participant) => {
          if (this.records.get(id) !== rec || ctrl.signal.aborted) return;
          rec.participant = participant;
          this.featureExecution?.register({
            id: `plugin:${id}`,
            label: `插件 · ${candidate.manifest.name}`,
            isProfileRunning: (pid) => participant.isProfileRunning(pid),
            hasActiveExecution: () => participant.hasActiveExecution(),
            ...(participant.stopProfiles
              ? { stopProfiles: (pids) => participant.stopProfiles?.(pids) ?? Promise.resolve() }
              : {}),
          });
        },
        emitEvent: (reason) => {
          this.emitPluginChange(reason ? `plugin:${id}:${reason}` : `plugin:${id}`);
        },
      });
      await mod.activate(sdk);
      rec.module = mod;
      rec.state = 'active';
      rec.loadedAt = Date.now();
      return rec;
    } catch (error) {
      rec.state = 'error';
      rec.lastError = error instanceof Error ? error.message : String(error ?? 'ACTIVATE_FAILED');
      await this.deactivateRecordUnlocked(id).catch(() => {});
      return rec;
    }
  }

  async enablePlugin(pluginId: string): Promise<PluginsOverview> {
    await this.withPluginLock(pluginId, async () => {
      const candidates = await this.runtime.discoverCandidates();
      const candidate =
        candidates.find((c) => c.manifest.id === pluginId) ?? this.records.get(pluginId)?.candidate;
      if (!candidate) throw Error(`PLUGIN_NOT_FOUND:${pluginId}`);
      this.disabledIds.delete(pluginId);
      await this.runtime.writeRegistry([...this.disabledIds]);
      await this.activateCandidateUnlocked(candidate, true, true);
    });
    this.emitPluginChange(`plugins:enable:${pluginId}`);
    return this.overview();
  }

  async disablePlugin(pluginId: string): Promise<PluginsOverview> {
    await this.withPluginLock(pluginId, async () => {
      const existing = this.records.get(pluginId);
      if (!existing) throw Error(`PLUGIN_NOT_FOUND:${pluginId}`);
      this.disabledIds.add(pluginId);
      await this.runtime.writeRegistry([...this.disabledIds]);
      await this.deactivateRecordUnlocked(pluginId);
      existing.enabled = false;
      existing.state = 'disabled';
      existing.lastError = null;
      existing.loadedAt = null;
    });
    this.emitPluginChange(`plugins:disable:${pluginId}`);
    return this.overview();
  }

  async reloadPlugin(pluginId: string): Promise<PluginsOverview> {
    await this.withPluginLock(pluginId, async () => {
      const candidates = await this.runtime.discoverCandidates();
      const candidate =
        candidates.find((c) => c.manifest.id === pluginId) ?? this.records.get(pluginId)?.candidate;
      if (!candidate) throw Error(`PLUGIN_NOT_FOUND:${pluginId}`);
      const enabled = !this.disabledIds.has(pluginId);
      await this.activateCandidateUnlocked(candidate, enabled, true);
    });
    this.emitPluginChange(`plugins:reload:${pluginId}`);
    return this.overview();
  }

  async shutdownAll(): Promise<void> {
    for (const id of [...this.records.keys()]) {
      await this.withPluginLock(id, async () => {
        await this.deactivateRecordUnlocked(id);
      });
    }
  }

  async openExternalDirectory(): Promise<string> {
    return this.runtime.openExternalDirectory();
  }

  listCapabilities(): PluginCapabilityInfo[] {
    const out: PluginCapabilityInfo[] = [];
    for (const rec of this.records.values()) {
      if (rec.state !== 'active') continue;
      for (const [capId, entry] of rec.capabilities.entries()) {
        out.push({
          id: capId,
          pluginId: rec.candidate.manifest.id,
          pluginName: rec.candidate.manifest.name,
          summary: entry.summary,
        });
      }
    }
    return out;
  }

  async invokeCapability(
    capabilityId: string,
    input: unknown,
    opts?: { callerPluginId?: string; signal?: AbortSignal },
  ): Promise<unknown> {
    for (const rec of this.records.values()) {
      if (rec.state !== 'active') continue;
      const entry = rec.capabilities.get(capabilityId);
      if (!entry) continue;
      const ctrl = new AbortController();
      const parentSig = opts?.signal;
      const pluginSig = rec.abortController?.signal;
      const onParentAbort = () => ctrl.abort(parentSig?.reason);
      const onPluginAbort = () => ctrl.abort(pluginSig?.reason);
      parentSig?.addEventListener('abort', onParentAbort, { once: true });
      pluginSig?.addEventListener('abort', onPluginAbort, { once: true });
      if (parentSig?.aborted || pluginSig?.aborted) {
        ctrl.abort();
      }
      try {
        return await entry.handler(input, {
          signal: ctrl.signal,
          callerPluginId: opts?.callerPluginId ?? 'host',
        });
      } finally {
        parentSig?.removeEventListener('abort', onParentAbort);
        pluginSig?.removeEventListener('abort', onPluginAbort);
      }
    }
    throw Error(`PLUGIN_CAPABILITY_NOT_FOUND:${capabilityId}`);
  }

  async dispatchPluginHttp(
    pluginId: string,
    req: PluginHttpRequest,
  ): Promise<PluginHttpResponse | null> {
    const rec = this.records.get(pluginId);
    if (!rec) return null;
    if (rec.state !== 'active') {
      return {
        status: 409,
        body: {
          code: 'PLUGIN_NOT_ACTIVE',
          error: `插件 ${rec.candidate.manifest.name} 当前未启用或加载失败`,
        },
      };
    }
    const handler = rec.routes.get(routeKey(req.method, req.path));
    if (!handler) return null;
    const raw = await handler(req);
    if (
      typeof raw === 'object' &&
      raw !== null &&
      ('body' in raw || 'rawText' in raw) &&
      ('status' in raw || 'headers' in raw)
    ) {
      return raw as PluginHttpResponse;
    }
    return { status: 200, body: raw };
  }

  async resolvePluginUiAsset(
    pluginId: string,
    relPath: string,
  ): Promise<{ asset: PluginRuntimeAsset; bytes: Uint8Array } | null> {
    const rec = this.records.get(pluginId);
    if (!rec || !rec.candidate.uiDir) return null;
    const asset = await this.runtime.resolveUiAsset(rec.candidate.uiDir, relPath);
    if (!asset) return null;
    const bytes = await this.runtime.readAssetBytes(asset.filePath);
    return { asset, bytes };
  }

  async overview(): Promise<PluginsOverview> {
    if (!this.initialized && this.records.size === 0) {
      await this.discoverAndLoadAll().catch(() => {});
    }
    const plugins: PluginStatusSnapshot[] = [];
    for (const rec of this.records.values()) {
      const m = rec.candidate.manifest;
      let running = false;
      if (rec.state === 'active' && rec.participant) {
        try {
          running = Boolean(await rec.participant.hasActiveExecution());
        } catch {
          running = false;
        }
      }
      plugins.push({
        id: m.id,
        name: m.name,
        version: m.version,
        sdkVersion: m.sdkVersion,
        description: m.description,
        icon: m.icon,
        source: rec.candidate.source,
        enabled: rec.enabled,
        state: rec.state,
        hasUi: Boolean(rec.candidate.uiDir && m.uiEntry),
        uiUrl:
          rec.candidate.uiDir && m.uiEntry
            ? `/plugins/${m.id}/${m.uiEntry.replace(/^\/+/, '')}`
            : null,
        permissions: m.permissions,
        capabilities: m.capabilities,
        running,
        lastError: rec.lastError,
        loadedAt: rec.loadedAt,
      });
    }
    plugins.sort((a, b) => a.name.localeCompare(b.name));
    return {
      externalDir: this.runtime.externalDir,
      plugins,
      capabilities: this.listCapabilities(),
    };
  }

  async getBrowserServicesSnapshot(
    serviceIds?: readonly BrowserServiceId[],
  ): Promise<BrowserServiceMatrixSnapshot> {
    if (!this.runtime.getBrowserServicesSnapshot) {
      return { browsers: [], updatedAtMs: Date.now() };
    }
    return this.runtime.getBrowserServicesSnapshot(serviceIds);
  }

  async toggleBrowserService(input: {
    profileId: string;
    serviceId: BrowserServiceId;
    enabled: boolean;
  }): Promise<BrowserServiceEntry> {
    if (!this.runtime.toggleBrowserService) {
      throw Error('BROWSER_SERVICES_UNAVAILABLE');
    }
    return this.runtime.toggleBrowserService(input);
  }

  async recheckBrowserService(input: {
    profileId: string;
    serviceId: BrowserServiceId;
  }): Promise<BrowserServiceEntry> {
    if (!this.runtime.recheckBrowserService) {
      throw Error('BROWSER_SERVICES_UNAVAILABLE');
    }
    return this.runtime.recheckBrowserService(input);
  }
}
