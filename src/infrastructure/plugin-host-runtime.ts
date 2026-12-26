import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { FeatureExecutionRegistry } from '../application/feature-execution-registry.js';
import type { GoogleSheetsApiPort } from '../application/google-sheets-ports.js';
import {
  acquireCarrierSlotAndLaunch,
  sortTargetsOnlineFirst,
} from '../application/module-worker-pool.js';
import type {
  DiscoveredPluginCandidate,
  PluginRuntimeAsset,
  PluginRuntimePort,
} from '../application/plugin-host-service.js';
import type { Workboard } from '../application/workboard.js';
import type { WorkspaceService } from '../application/workspace-service.js';
import type { Core } from '../bridge/core.js';
import { isSyntheticProfileAlias, profileDisplayName } from '../shared/contracts.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import { parseGoogleDriveFolderId, parseGoogleSpreadsheetUrl } from '../shared/google-sheets.js';
import {
  PluginManifestSchema,
  PluginRegistryFileSchema,
  type BrowserServiceEntry,
  type BrowserServiceId,
  type BrowserServiceMatrixSnapshot,
  type PluginHostSdk,
  type PluginPermission,
  type PluginSqliteDatabase,
  type PluginSqliteStatement,
  type PluginWorkPool,
  type WorkbenchPluginModule,
} from '../shared/plugin-sdk.js';
import type { ProfileLifecyclePort } from '../shared/profile-lifecycle.js';
import { withAgentBrowserSession } from './agent-browser-session-lease.js';
import { BrowserServiceRegistry } from './browser-service-registry.js';
import type { GoogleOAuthManager } from './google-oauth.js';
import type { KernelBridge } from './kernel-bridge.js';
import type { SheetImageHostClient } from './sheet-image-host.js';
import { TabWorkerCluster } from './tab-worker-cluster.js';

export interface PluginHostRuntimeDeps {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly builtinPluginsDir?: string | undefined;
  readonly builtinUiRootDir?: string | undefined;
  readonly externalPluginsDir?: string | undefined;
  readonly core: Core;
  readonly getMainKernel: () => KernelBridge | undefined;
  readonly workboard: Workboard;
  readonly featureExecution: FeatureExecutionRegistry;
  readonly workspaceService: WorkspaceService;
  readonly profileLifecycle?: ProfileLifecyclePort | undefined;
  readonly googleOAuth: GoogleOAuthManager;
  readonly googleSheetsApi: GoogleSheetsApiPort;
  readonly imageHost: SheetImageHostClient;
  readonly openExternalDirHook?: ((dir: string) => Promise<void>) | undefined;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

function isInsideRoot(rootResolved: string, targetResolved: string): boolean {
  const rel = path.relative(rootResolved, targetResolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertPerm(
  perms: ReadonlySet<PluginPermission>,
  required: PluginPermission,
  pluginId: string,
): void {
  if (!perms.has(required)) {
    throw Error(`PLUGIN_PERMISSION_DENIED:${pluginId}:${required}`);
  }
}

export class PluginHostRuntime implements PluginRuntimePort {
  readonly builtinDir: string;
  readonly builtinUiRoot: string;
  readonly externalDir: string;
  readonly pluginDataRoot: string;
  readonly registryFile: string;
  private readonly openDbs = new Map<string, Set<DatabaseSync>>();
  private readonly tabWorkerCluster: TabWorkerCluster;
  private readonly serviceRegistry: BrowserServiceRegistry;
  private loadSeq = 0;

  constructor(private readonly deps: PluginHostRuntimeDeps) {
    this.builtinDir =
      deps.builtinPluginsDir ?? path.join(deps.rootDir, 'dist', 'src', 'builtin-plugins');
    this.builtinUiRoot = deps.builtinUiRootDir ?? path.join(deps.rootDir, 'web', 'plugins');
    this.externalDir = deps.externalPluginsDir ?? path.join(deps.dataDir, 'plugins');
    this.pluginDataRoot = path.join(deps.dataDir, 'plugin-data');
    this.registryFile = path.join(this.pluginDataRoot, 'registry.json');
    this.tabWorkerCluster = new TabWorkerCluster({
      core: deps.core,
      workboard: deps.workboard,
      profileLifecycle: deps.profileLifecycle,
    });
    this.serviceRegistry = new BrowserServiceRegistry({
      stateFilePath: path.join(this.pluginDataRoot, 'browser-services.json'),
      workspaceService: deps.workspaceService,
      tabWorkerCluster: this.tabWorkerCluster,
    });
  }

  setBrowserServiceChangeEmitter(emit: (reason?: string) => void): void {
    this.serviceRegistry.setChangeEmitter(emit);
  }

  unregisterPluginServiceDrivers(pluginId: string): void {
    this.serviceRegistry.unregisterPluginDrivers(pluginId);
  }

  getBrowserServicesSnapshot(
    serviceIds?: readonly BrowserServiceId[],
  ): Promise<BrowserServiceMatrixSnapshot> {
    return this.serviceRegistry.getSnapshot(serviceIds);
  }

  toggleBrowserService(input: {
    profileId: string;
    serviceId: BrowserServiceId;
    enabled: boolean;
  }): Promise<BrowserServiceEntry> {
    return this.serviceRegistry.toggle(input);
  }

  recheckBrowserService(input: {
    profileId: string;
    serviceId: BrowserServiceId;
  }): Promise<BrowserServiceEntry> {
    return this.serviceRegistry.recheck(input);
  }

  private async scanDir(
    baseDir: string,
    sourceKind: 'builtin' | 'external',
  ): Promise<DiscoveredPluginCandidate[]> {
    const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
    const out: DiscoveredPluginCandidate[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pluginRoot = path.join(baseDir, entry.name);
      const manifestPath = path.join(pluginRoot, 'plugin.manifest.json');
      let raw: string;
      try {
        raw = await readFile(manifestPath, 'utf8');
      } catch {
        continue;
      }
      const parsed = PluginManifestSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        devDiag.emit('WARN', 'SYSTEM', 'PLUGIN_MANIFEST_INVALID', {
          reason: parsed.error.issues
            .map((i) => i.message)
            .join('; ')
            .slice(0, 200),
          data: { dir: pluginRoot },
        });
        continue;
      }
      const manifest = parsed.data;
      const rootReal = await realpath(pluginRoot).catch(() => path.resolve(pluginRoot));
      const entryAbs = path.resolve(pluginRoot, manifest.entry);
      const entryReal = await realpath(entryAbs).catch(() => entryAbs);
      if (!isInsideRoot(rootReal, entryReal)) continue;

      let uiDir: string | null = null;
      if (manifest.uiEntry) {
        uiDir = sourceKind === 'builtin' ? path.join(this.builtinUiRoot, manifest.id) : pluginRoot;
      }
      out.push({
        manifest,
        source: sourceKind,
        rootDir: pluginRoot,
        entryPath: entryAbs,
        uiDir,
      });
    }
    return out;
  }

  async discoverCandidates(): Promise<DiscoveredPluginCandidate[]> {
    const [builtins, externals] = await Promise.all([
      this.scanDir(this.builtinDir, 'builtin'),
      this.scanDir(this.externalDir, 'external'),
    ]);
    const byId = new Map<string, DiscoveredPluginCandidate>();
    for (const b of builtins) byId.set(b.manifest.id, b);
    for (const ext of externals) {
      const hadBuiltin = byId.has(ext.manifest.id);
      byId.set(ext.manifest.id, {
        ...ext,
        source: hadBuiltin ? 'override' : 'external',
      });
    }
    return [...byId.values()];
  }

  async readRegistry(): Promise<{ disabledIds: string[] }> {
    try {
      const raw = await readFile(this.registryFile, 'utf8');
      return PluginRegistryFileSchema.parse(JSON.parse(raw) as unknown);
    } catch {
      return { disabledIds: [] };
    }
  }

  async writeRegistry(disabledIds: readonly string[]): Promise<void> {
    await mkdir(this.pluginDataRoot, { recursive: true });
    const tmp = `${this.registryFile}.${process.pid}.${Date.now()}.tmp`;
    const payload = PluginRegistryFileSchema.parse({
      version: 1,
      disabledIds: [...new Set(disabledIds)].sort(),
    });
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
    await rename(tmp, this.registryFile);
  }

  async loadModule(entryPath: string, bustCache: boolean): Promise<WorkbenchPluginModule> {
    const url =
      pathToFileURL(entryPath).href + (bustCache ? `?v=${++this.loadSeq}_${Date.now()}` : '');
    const imported = (await import(url)) as { default?: unknown };
    const mod = imported.default as WorkbenchPluginModule | undefined;
    if (!mod || typeof mod.activate !== 'function') {
      throw Error('PLUGIN_DEFAULT_EXPORT_INVALID');
    }
    return mod;
  }

  async disposePluginResources(pluginId: string): Promise<void> {
    const set = this.openDbs.get(pluginId);
    if (!set) return;
    for (const db of set) {
      try {
        db.close();
      } catch {}
    }
    set.clear();
    this.openDbs.delete(pluginId);
  }

  async resolveUiAsset(uiDir: string, relPath: string): Promise<PluginRuntimeAsset | null> {
    const cleanRel = relPath.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('\0')) return null;
    const rootReal = await realpath(uiDir).catch(() => null);
    if (!rootReal) return null;
    const targetPath = path.resolve(rootReal, cleanRel);
    const stat = await lstat(targetPath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const targetReal = await realpath(targetPath).catch(() => null);
    if (!targetReal || !isInsideRoot(rootReal, targetReal)) return null;
    const ext = path.extname(targetReal).toLowerCase();
    return {
      filePath: targetReal,
      contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }

  async readAssetBytes(filePath: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(filePath));
  }

  async openExternalDirectory(): Promise<string> {
    await mkdir(this.externalDir, { recursive: true });
    if (this.deps.openExternalDirHook) {
      await this.deps.openExternalDirHook(this.externalDir);
    } else if (process.parentPort) {
      process.parentPort.postMessage({
        type: 'OPEN_PLUGINS_DIRECTORY',
        directory: this.externalDir,
      });
    }
    return this.externalDir;
  }

  async createSdk(context: Parameters<PluginRuntimePort['createSdk']>[0]): Promise<PluginHostSdk> {
    const { candidate, signal } = context;
    const { manifest } = candidate;
    const pluginId = manifest.id;
    const perms = new Set<PluginPermission>(manifest.permissions);
    const pluginDataDir = path.join(this.pluginDataRoot, pluginId);
    await mkdir(pluginDataDir, { recursive: true });
    const moduleId = `plugin:${pluginId}`;

    const openSqlite = (filename = 'plugin.sqlite'): PluginSqliteDatabase => {
      assertPerm(perms, 'storage:sqlite', pluginId);
      const base = path.basename(filename.trim() || 'plugin.sqlite');
      if (!base || base === '.' || base === '..') throw Error('PLUGIN_SQLITE_FILENAME_INVALID');
      const dbPath = path.join(pluginDataDir, base);
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;',
      );
      let tracked = this.openDbs.get(pluginId);
      if (!tracked) {
        tracked = new Set();
        this.openDbs.set(pluginId, tracked);
      }
      const dbSet = tracked;
      dbSet.add(rawDb);
      const wrapStmt = (stmt: ReturnType<DatabaseSync['prepare']>): PluginSqliteStatement => ({
        run: (...params) => stmt.run(...(params as Array<string | number | null | Uint8Array>)),
        get: (...params) =>
          stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
            Record<string, unknown> | undefined,
        all: (...params) =>
          stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
            Record<string, unknown>
          >,
      });
      return {
        exec: (sql) => rawDb.exec(sql),
        prepare: (sql) => wrapStmt(rawDb.prepare(sql)),
        close: () => {
          dbSet.delete(rawDb);
          rawDb.close();
        },
      };
    };

    const sdk: PluginHostSdk = {
      pluginId,
      pluginVersion: manifest.version,
      dataDir: pluginDataDir,
      signal,
      storage: { openSqlite },
      profiles: {
        list: async (opts) => {
          assertPerm(perms, 'profiles:read', pluginId);
          const snap = await this.deps.workspaceService.snapshot();
          return snap.profiles
            .filter((p) => !opts?.onlineOnly || p.online)
            .map((p) => ({
              id: p.id,
              displayName: profileDisplayName(p),
              alias: isSyntheticProfileAlias(p.alias) ? '' : p.alias,
              browserName: p.browserName ?? null,
              groupId: p.groupId,
              online: p.online,
              readyForTasks: p.online && p.synced && p.phase === 'PAUSED' && p.unresolved === 0,
              supportsAgentBrowser: p.capabilities.includes('agent-browser-kernel-v1'),
              supportsTabWorkers: p.capabilities.includes('plugin-tab-workers-v1'),
              account: {
                state: p.account.state,
                id: p.account.id,
                name: p.account.name,
                identityType: null,
              },
            }));
        },
      },
      workboard: {
        getBrowserConcurrency: () => this.deps.workboard.browserPermits.max,
        createPool: <T>(
          initialItems?: readonly T[],
          keyOf?: (item: T) => string,
        ): PluginWorkPool<T> => {
          assertPerm(perms, 'workboard:pool', pluginId);
          const pool = this.deps.workboard.createPool<T>(initialItems ?? [], keyOf);
          let added = (initialItems ?? []).length;
          const seen = new Set<string>();
          if (keyOf) {
            for (const item of initialItems ?? []) seen.add(keyOf(item));
          }
          return {
            enqueue: (items, itemKeyOf) => {
              let count = 0;
              const resolveKey = itemKeyOf ?? keyOf;
              for (const item of items) {
                const k = resolveKey?.(item);
                if (k !== undefined) {
                  if (seen.has(k) || pool.hasSeenKey(k)) continue;
                  seen.add(k);
                }
                pool.requeue(item, false);
                added += 1;
                count += 1;
              }
              return count;
            },
            claimNext: (predicate) => pool.claimNext(predicate),
            requeue: (item, front) => pool.requeue(item, front),
            remaining: () => pool.remainingCount(),
            totalAdded: () => added,
          };
        },
        sortTargetsOnlineFirst: (ids) => {
          assertPerm(perms, 'workboard:pool', pluginId);
          const online: string[] = [];
          const offline: string[] = [];
          for (const id of ids) {
            if (this.deps.core.peers.get(id)?.online) online.push(id);
            else offline.push(id);
          }
          return [...online, ...offline];
        },
        tryReserve: async (profileIds) => {
          assertPerm(perms, 'workboard:pool', pluginId);
          return this.deps.featureExecution.tryReserve(moduleId, profileIds);
        },
        releaseReservation: (profileIds) => {
          assertPerm(perms, 'workboard:pool', pluginId);
          this.deps.featureExecution.releaseReservation(moduleId, profileIds);
        },
        runSoldier: async <R>(
          carrierId: string,
          work: (ctx: {
            readonly carrierId: string;
            readonly signal: AbortSignal;
            readonly permitHeld: boolean;
          }) => Promise<R>,
        ) => {
          assertPerm(perms, 'workboard:pool', pluginId);
          try {
            const value = await this.deps.workboard.runSoldier(
              { carrierId, carrierKind: 'browser', moduleId },
              async (soldier) => {
                const onPluginAbort = () => soldier.abort('PLUGIN_DEACTIVATED');
                if (signal.aborted) soldier.abort('PLUGIN_DEACTIVATED');
                signal.addEventListener('abort', onPluginAbort, { once: true });
                try {
                  return await work({
                    carrierId,
                    signal: soldier.signal,
                    permitHeld: this.deps.workboard.hasCarrierPermit('browser', carrierId),
                  });
                } finally {
                  signal.removeEventListener('abort', onPluginAbort);
                }
              },
            );
            return { ok: true as const, value };
          } catch (error) {
            const aborted = signal.aborted;
            return {
              ok: false as const,
              aborted,
              error: error instanceof Error ? error.message : String(error ?? 'SOLDIER_FAILED'),
            };
          }
        },
        acquireCarrierSlotAndLaunch: async (opts) => {
          assertPerm(perms, 'workboard:pool', pluginId);
          const slot = await acquireCarrierSlotAndLaunch({
            carrierKind: 'browser',
            carrierId: opts.carrierId,
            moduleId,
            workboard: this.deps.workboard,
            signal: opts.signal,
            featureExecution: this.deps.featureExecution,
            isReady: (id) => {
              const p = this.deps.core.peers.get(id);
              return Boolean(p?.online && p.synced && p.phase === 'PAUSED');
            },
            launch: async (id) => {
              if (opts.allowAutoLaunch === false || !this.deps.profileLifecycle) {
                return { ok: false as const, reason: '浏览器离线且未允许自动启动' };
              }
              const res = await this.deps.profileLifecycle.launchProfile(id, {
                timeoutMs: opts.launchTimeoutMs ?? 25_000,
              });
              return res.ok
                ? { ok: true as const }
                : { ok: false as const, reason: res.reason || '浏览器启动失败' };
            },
          });
          if (!slot.ok) throw Error(slot.reason);
          return slot.releasePermit;
        },
      },
      browser: {
        withSession: async (opts, fn) => {
          assertPerm(perms, 'browser:agent-session', pluginId);
          const ctrl = new AbortController();
          const onPluginAbort = () => ctrl.abort('PLUGIN_DEACTIVATED');
          const onCallerAbort = () => ctrl.abort(opts.signal.reason);
          if (signal.aborted || opts.signal.aborted) ctrl.abort();
          signal.addEventListener('abort', onPluginAbort, { once: true });
          opts.signal.addEventListener('abort', onCallerAbort, { once: true });
          try {
            return await withAgentBrowserSession(
              {
                core: this.deps.core,
                getKernel: this.deps.getMainKernel,
                workboard: this.deps.workboard,
                profileLifecycle: this.deps.profileLifecycle,
              },
              { ...opts, signal: ctrl.signal, purpose: opts.purpose ?? `plugin:${pluginId}` },
              fn,
            );
          } finally {
            signal.removeEventListener('abort', onPluginAbort);
            opts.signal.removeEventListener('abort', onCallerAbort);
          }
        },
        listTabs: async (profileId) => {
          if (
            !perms.has('profiles:read') &&
            !perms.has('browser:agent-session') &&
            !perms.has('browser:tab-worker')
          ) {
            assertPerm(perms, 'profiles:read', pluginId);
          }
          try {
            return await this.tabWorkerCluster.listTabs(profileId);
          } catch {
            return [];
          }
        },
        closeTab: async (profileId, tabId) => {
          if (!perms.has('browser:agent-session') && !perms.has('browser:tab-worker')) {
            assertPerm(perms, 'browser:agent-session', pluginId);
          }
          try {
            return await this.tabWorkerCluster.closeTab(profileId, tabId);
          } catch {
            return false;
          }
        },
      },
      workers: (() => {
        const facade = this.tabWorkerCluster.forPlugin(signal);
        const assertWorkerPerm = () => {
          if (!perms.has('browser:tab-worker') && !perms.has('browser:agent-session')) {
            assertPerm(perms, 'browser:tab-worker', pluginId);
          }
        };
        return {
          isSupported: (profileId) => facade.isSupported(profileId),
          ensure: async (opts) => {
            assertWorkerPerm();
            return facade.ensure(opts);
          },
          call: async <T = unknown>(opts: Parameters<typeof facade.call<T>>[0]) => {
            assertWorkerPerm();
            return facade.call<T>(opts);
          },
          getActiveWorkers: (profileId) => facade.getActiveWorkers(profileId),
        };
      })(),
      services: this.serviceRegistry.forPlugin(pluginId),
      googleSheets: {
        status: async () => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          const st = await this.deps.googleOAuth.status();
          return {
            authorized: st.authorized,
            authorizedEmail: st.authorizedEmail,
            lastError: st.lastError,
          };
        },
        parseSpreadsheetId: (urlOrId) => {
          const parsed = parseGoogleSpreadsheetUrl(urlOrId);
          if (!parsed?.spreadsheetId) throw Error('INVALID_GOOGLE_SPREADSHEET_URL');
          return parsed.spreadsheetId;
        },
        parseDriveFolderId: (urlOrId) => {
          const parsed = parseGoogleDriveFolderId(urlOrId);
          if (!parsed) throw Error('INVALID_GOOGLE_DRIVE_FOLDER_URL');
          return parsed;
        },
        getSpreadsheetMeta: async (spreadsheetId) => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          const meta = await this.deps.googleSheetsApi.getSpreadsheetMeta(spreadsheetId);
          return {
            spreadsheetId: meta.spreadsheetId,
            title: meta.title,
            ...(meta.timeZone ? { timeZone: meta.timeZone } : {}),
            sheets: meta.tabs.map((t) => ({
              sheetId: t.sheetId,
              title: t.title,
              rowCount: t.rowCount,
              columnCount: t.columnCount,
            })),
          };
        },
        readSheetValues: async (spreadsheetId, sheetName) => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          return this.deps.googleSheetsApi.readSheetValues(spreadsheetId, sheetName);
        },
        readHeaderRow: async (spreadsheetId, sheetName) => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          if (this.deps.googleSheetsApi.readHeaderRow) {
            return this.deps.googleSheetsApi.readHeaderRow(spreadsheetId, sheetName);
          }
          const dual = await this.deps.googleSheetsApi.readSheetValues(spreadsheetId, sheetName);
          const rows = dual.formattedRows.length > 0 ? dual.formattedRows : dual.formulaRows;
          return [...(rows[0] ?? [])];
        },
        readColumnValues: async (spreadsheetId, sheetName, colIndex) => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          if (this.deps.googleSheetsApi.readColumnValues) {
            return this.deps.googleSheetsApi.readColumnValues(spreadsheetId, sheetName, colIndex);
          }
          if (colIndex < 0) return [];
          const dual = await this.deps.googleSheetsApi.readSheetValues(spreadsheetId, sheetName);
          const rows = dual.formattedRows.length > 0 ? dual.formattedRows : dual.formulaRows;
          return rows.map((row) => (row[colIndex] ?? '').trim());
        },
        readRanges: async (spreadsheetId, ranges, options) => {
          assertPerm(perms, 'google-sheets:read', pluginId);
          if (!this.deps.googleSheetsApi.readRanges) {
            throw Error('GOOGLE_SHEETS_BATCH_GET_UNSUPPORTED');
          }
          return this.deps.googleSheetsApi.readRanges(spreadsheetId, ranges, options);
        },
        ensureSheetTab: async (spreadsheetId, sheetName, headers) => {
          assertPerm(perms, 'google-sheets:write', pluginId);
          const meta = await this.deps.googleSheetsApi.getSpreadsheetMeta(spreadsheetId);
          const existing = meta.tabs.find((t) => t.title === sheetName);
          if (existing) return { sheetId: existing.sheetId, created: false };
          let sheetId = 0;
          if (this.deps.googleSheetsApi.addSheetTab) {
            const added = await this.deps.googleSheetsApi.addSheetTab(spreadsheetId, sheetName);
            sheetId = added.sheetId;
          } else {
            const token = await this.deps.googleOAuth.getValidAccessToken();
            const resp = await fetch(
              `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
              {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json; charset=utf-8',
                },
                body: JSON.stringify({
                  requests: [{ addSheet: { properties: { title: sheetName } } }],
                }),
                signal: AbortSignal.timeout(45_000),
              },
            );
            if (!resp.ok) {
              throw Error(`GOOGLE_SHEETS_ADD_TAB_FAILED:${resp.status}`);
            }
            const json = (await resp.json()) as {
              replies?: Array<{ addSheet?: { properties?: { sheetId?: number } } }>;
            };
            sheetId = Number(json.replies?.[0]?.addSheet?.properties?.sheetId ?? 0);
          }
          if (headers && headers.length > 0) {
            await this.deps.googleSheetsApi.appendRows(spreadsheetId, sheetName, [[...headers]]);
          }
          return { sheetId, created: true };
        },
        appendRows: async (spreadsheetId, sheetName, rows, options) => {
          assertPerm(perms, 'google-sheets:write', pluginId);
          await this.deps.googleSheetsApi.appendRows(spreadsheetId, sheetName, rows, options);
        },
        batchUpdateCells: async (spreadsheetId, sheetName, updates, options) => {
          assertPerm(perms, 'google-sheets:write', pluginId);
          await this.deps.googleSheetsApi.batchUpdateCells(
            spreadsheetId,
            sheetName,
            updates,
            options,
          );
        },
        createSpreadsheet: async (input) => {
          assertPerm(perms, 'google-sheets:write', pluginId);
          if (!this.deps.googleSheetsApi.createSpreadsheet) {
            throw Error('GOOGLE_SHEETS_CREATE_SPREADSHEET_UNSUPPORTED');
          }
          return this.deps.googleSheetsApi.createSpreadsheet(input);
        },
      },
      imageHost: {
        uploadDataUrlOrUrl: async (input) => {
          assertPerm(perms, 'image-host:upload', pluginId);
          return this.deps.imageHost.uploadDataUrlOrUrl(input);
        },
        getStatus: async () => {
          assertPerm(perms, 'image-host:upload', pluginId);
          return this.deps.imageHost.getStatus
            ? this.deps.imageHost.getStatus()
            : { preferredHost: 'auto', hasGyazoToken: false, gyazoTokenCount: 0 };
        },
      },
      capabilities: {
        register: (capId, handler) => context.registerCapability(capId, handler),
        invoke: async (capId, input, sig) => {
          assertPerm(perms, 'capabilities:invoke', pluginId);
          return context.invokeCapability(pluginId, capId, input, sig);
        },
        list: () => context.listCapabilities(),
      },
      http: {
        registerRoute: (method, subPath, handler) =>
          context.registerRoute(method, subPath, handler),
      },
      events: {
        emit: (reason) => context.emitEvent(reason),
      },
      execution: {
        setParticipant: (participant) => context.setExecutionParticipant(participant),
      },
      log: (level, event, detail) => {
        devDiag.record({
          level,
          category: 'SYSTEM',
          event: `PLUGIN:${pluginId}:${event}`,
          ...(detail?.profileId ? { profileId: detail.profileId } : {}),
          ...(detail?.reason ? { reason: detail.reason } : {}),
          ...(detail?.data ? { data: detail.data } : {}),
        });
      },
    };
    void sortTargetsOnlineFirst;
    return sdk;
  }
}
