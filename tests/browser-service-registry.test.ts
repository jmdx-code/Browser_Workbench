import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeatureExecutionRegistry } from '../src/application/feature-execution-registry.js';
import { PluginHostService } from '../src/application/plugin-host-service.js';
import { createTestWorkboard } from '../src/application/workboard.js';
import { WorkspaceEventHub } from '../src/application/workspace-event-hub.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import type {
  BrowserTabInfo,
  Core,
  TabWorkerCallReq,
  TabWorkerCallRes,
  TabWorkerEnsureReq,
  TabWorkerEnsureRes,
} from '../src/bridge/core.js';
import { handlePluginRoutes } from '../src/http/routes/plugin-routes.js';
import { BrowserServiceRegistry } from '../src/infrastructure/browser-service-registry.js';
import type { GoogleOAuthManager } from '../src/infrastructure/google-oauth.js';
import type { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import { PluginHostRuntime } from '../src/infrastructure/plugin-host-runtime.js';
import type { SheetImageHostClient } from '../src/infrastructure/sheet-image-host.js';
import {
  TabWorkerCluster,
  type TabWorkerCorePeer,
  type TabWorkerCorePort,
} from '../src/infrastructure/tab-worker-cluster.js';

function createDeferred<T>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(stateFilePath: string) {
  const peers = new Map<string, TabWorkerCorePeer>();
  const tabsByProfile = new Map<string, BrowserTabInfo[]>();
  const closedTabs: Array<{ profileId: string; tabId: number }> = [];
  const emittedReasons: string[] = [];
  let onlineProfiles: Array<{
    id: string;
    alias: string;
    displayName: string;
    browserName: string | null;
    groupId: string | null;
    online: boolean;
    synced: boolean;
    phase: 'PAUSED' | 'RUNNING' | 'OFFLINE';
    unresolved: number;
    capabilities: string[];
    account: { state: string; id: string | null; name: string | null; identityType: null };
  }> = [];
  let nextTabId = 500;
  let ensureImpl:
    ((profileId: string, req: TabWorkerEnsureReq) => Promise<TabWorkerEnsureRes>) | null = null;
  let callImpl:
    ((profileId: string, req: TabWorkerCallReq) => Promise<TabWorkerCallRes<unknown>>) | null =
    null;

  const core: TabWorkerCorePort = {
    peers,
    listBrowserTabs: async (profileId) => tabsByProfile.get(profileId) ?? [],
    closeBrowserTab: async (profileId, tabId) => {
      closedTabs.push({ profileId, tabId });
      tabsByProfile.set(
        profileId,
        (tabsByProfile.get(profileId) ?? []).filter((t) => t.tabId !== tabId),
      );
      return true;
    },
    ensureTabWorker: async (profileId, req) => {
      if (ensureImpl) return ensureImpl(profileId, req);
      const tabId = ++nextTabId;
      const url = req.url ?? 'https://notebooklm.google.com/';
      const existing = tabsByProfile.get(profileId) ?? [];
      tabsByProfile.set(profileId, [
        ...existing,
        { tabId, windowId: 1, url, title: 'Service Tab', active: false },
      ]);
      return {
        tabId,
        windowId: 1,
        url,
        title: 'Service Tab',
        workerKey: req.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
      };
    },
    callTabWorker: async <T = unknown>(profileId: string, req: TabWorkerCallReq) => {
      if (callImpl) return (await callImpl(profileId, req)) as TabWorkerCallRes<T>;
      const tab = (tabsByProfile.get(profileId) ?? []).find((t) => t.tabId === req.tabId);
      return {
        ok: true,
        result: {
          url: tab?.url ?? 'https://notebooklm.google.com/',
          title: tab?.title ?? 'OK',
        } as T,
      };
    },
  };

  const cluster = new TabWorkerCluster({ core, tabsCacheTtlMs: 0 });
  const workspaceService: Pick<WorkspaceService, 'snapshot'> = {
    snapshot: async () =>
      ({
        profiles: onlineProfiles,
        groups: [],
        combinations: [],
      }) as unknown as Awaited<ReturnType<WorkspaceService['snapshot']>>,
  };

  const registry = new BrowserServiceRegistry({
    stateFilePath,
    workspaceService,
    tabWorkerCluster: cluster,
    onChange: (reason) => {
      emittedReasons.push(reason ?? 'browser-services');
    },
  });

  return {
    peers,
    tabsByProfile,
    closedTabs,
    emittedReasons,
    cluster,
    workspaceService,
    registry,
    setProfiles: (next: typeof onlineProfiles) => {
      onlineProfiles = next;
    },
    setEnsureImpl: (fn: typeof ensureImpl) => {
      ensureImpl = fn;
    },
    setCallImpl: (fn: typeof callImpl) => {
      callImpl = fn;
    },
  };
}

function makeProfile(id: string, online = true) {
  return {
    id,
    alias: '',
    displayName: id,
    browserName: id,
    groupId: null,
    online,
    synced: online,
    phase: (online ? 'PAUSED' : 'OFFLINE') as 'PAUSED' | 'RUNNING' | 'OFFLINE',
    unresolved: 0,
    capabilities: online ? ['plugin-tab-workers-v1', 'browser-tabs-list-v1'] : [],
    account: { state: 'logged-in', id: '1', name: 'Test', identityType: null },
  };
}

test('BrowserServiceRegistry transitions starting(yellow) -> ready(green) / error(red), shares state across plugins, and protects user-opened tabs', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-svc-reg-'));
  try {
    const stateFile = path.join(tmp, 'browser-services.json');
    const h = createHarness(stateFile);
    h.setProfiles([makeProfile('p1', true), makeProfile('p2', false)]);
    h.peers.set('p1', {
      online: true,
      synced: true,
      phase: 'PAUSED',
      capabilities: ['plugin-tab-workers-v1'],
    });

    const ensureStarted = createDeferred<void>();
    const ensureGate = createDeferred<TabWorkerEnsureRes>();
    const captured: { req: TabWorkerEnsureReq | null } = { req: null };
    h.setEnsureImpl(async (_pid, req) => {
      captured.req = req;
      ensureStarted.resolve();
      return ensureGate.promise;
    });

    const pluginA = h.registry.forPlugin('plugin-a');
    const pluginB = h.registry.forPlugin('plugin-b');

    const togglePromise = pluginA.toggle({
      profileId: 'p1',
      serviceId: 'notebooklm',
      enabled: true,
    });
    await ensureStarted.promise;
    assert.deepEqual(captured.req?.matchUrlPrefixes, [
      'https://notebooklm.google.com/',
      'https://notebook.google.com/',
    ]);
    assert.equal(captured.req?.preventDiscard, true);

    // Mid-flight must be starting (yellow) and shared with pluginB
    const midSnap = await pluginB.getSnapshot(['notebooklm']);
    assert.equal(midSnap.browsers.length, 1); // Only online browsers returned
    assert.equal(midSnap.browsers[0]?.services.notebooklm?.status, 'starting');
    assert.ok(h.emittedReasons.includes('browser-services'));

    h.tabsByProfile.set('p1', [
      {
        tabId: 77,
        windowId: 1,
        url: 'https://notebooklm.google.com/notebook/abc',
        title: 'NotebookLM',
        active: true,
      },
    ]);
    ensureGate.resolve({
      tabId: 77,
      windowId: 1,
      url: 'https://notebooklm.google.com/notebook/abc',
      title: 'NotebookLM',
      workerKey: '__system--probe',
      workerVersion: '1.0.0',
      reused: false,
      created: true,
    });

    const readyEntry = await togglePromise;
    assert.equal(readyEntry.status, 'ready');
    assert.equal(readyEntry.tabId, 77);
    assert.deepEqual(await pluginB.getReadyProfileIds('notebooklm'), ['p1']);

    // Disabling closes the tab WE created (created: true)
    const offEntry = await pluginA.toggle({
      profileId: 'p1',
      serviceId: 'notebooklm',
      enabled: false,
    });
    assert.equal(offEntry.status, 'idle');
    assert.deepEqual(h.closedTabs, [{ profileId: 'p1', tabId: 77 }]);

    // Reusing an existing user tab (reused: true, created: false) must NOT close it on disable
    h.setEnsureImpl(null);
    h.tabsByProfile.set('p1', [
      {
        tabId: 88,
        windowId: 1,
        url: 'https://colab.research.google.com/drive/1',
        title: 'Colab',
        active: true,
      },
    ]);
    h.setEnsureImpl(async () => ({
      tabId: 88,
      windowId: 1,
      url: 'https://colab.research.google.com/drive/1',
      title: 'Colab',
      workerKey: '__system--probe',
      workerVersion: '1.0.0',
      reused: true,
      created: false,
    }));
    const colabReady = await pluginA.toggle({ profileId: 'p1', serviceId: 'colab', enabled: true });
    assert.equal(colabReady.status, 'ready');
    await pluginB.toggle({ profileId: 'p1', serviceId: 'colab', enabled: false });
    assert.equal(h.closedTabs.length, 1); // User tab 88 was NOT closed

    // Login redirect transitions to red error with Chinese explanation
    h.setEnsureImpl(async () => ({
      tabId: 99,
      windowId: 1,
      url: 'https://accounts.google.com/v3/signin',
      title: 'Sign in',
      workerKey: '__system--probe',
      workerVersion: '1.0.0',
      reused: false,
      created: true,
    }));
    h.tabsByProfile.set('p1', [
      {
        tabId: 99,
        windowId: 1,
        url: 'https://accounts.google.com/v3/signin',
        title: 'Sign in',
        active: false,
      },
    ]);
    const loginErr = await pluginA.toggle({
      profileId: 'p1',
      serviceId: 'ai-studio',
      enabled: true,
    });
    assert.equal(loginErr.status, 'error');
    assert.equal(loginErr.errorCode, 'LOGIN_REQUIRED');
    assert.ok(loginErr.message?.includes('登录'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('BrowserServiceRegistry never fakes green on restart and degrades to error when tab is closed or browser goes offline', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-svc-restart-'));
  try {
    const stateFile = path.join(tmp, 'browser-services.json');
    const h1 = createHarness(stateFile);
    h1.setProfiles([makeProfile('p1', true)]);
    h1.peers.set('p1', {
      online: true,
      synced: true,
      phase: 'PAUSED',
      capabilities: ['plugin-tab-workers-v1'],
    });
    await h1.registry.toggle({ profileId: 'p1', serviceId: 'notebooklm', enabled: true });
    assert.equal(h1.registry.getEntry('p1', 'notebooklm')?.status, 'ready');

    // Persisted file contains enabled only (no status: 'ready')
    const raw = await readFile(stateFile, 'utf8');
    assert.ok(!raw.includes('ready'));

    // Simulate restart: new registry instance, browser offline first
    const h2 = createHarness(stateFile);
    h2.setProfiles([makeProfile('p1', false)]);
    assert.deepEqual(await h2.registry.getReadyProfileIds('notebooklm'), []);
    assert.equal(h2.registry.getEntry('p1', 'notebooklm')?.status, 'error');
    assert.equal(h2.registry.getEntry('p1', 'notebooklm')?.errorCode, 'BROWSER_OFFLINE');

    // Browser comes online with tab already closed -> auto-unchecks (enabled: false, status: 'idle') and persists
    h2.setProfiles([makeProfile('p1', true)]);
    h2.peers.set('p1', {
      online: true,
      synced: true,
      phase: 'PAUSED',
      capabilities: ['plugin-tab-workers-v1'],
    });
    h2.tabsByProfile.set('p1', []);
    h2.emittedReasons.length = 0;
    assert.deepEqual(await h2.registry.getReadyProfileIds('notebooklm'), []);
    const closedOnRestart = h2.registry.getEntry('p1', 'notebooklm');
    assert.equal(closedOnRestart?.enabled, false);
    assert.equal(closedOnRestart?.status, 'idle');
    assert.ok(h2.emittedReasons.includes('browser-services'));
    const rawAfterClose = await readFile(stateFile, 'utf8');
    assert.equal((JSON.parse(rawAfterClose) as { enabled: unknown[] }).enabled.length, 0);

    // Re-enable to persist again, then simulate restart with live tab present -> reconcile MUST NOT auto-promote to ready
    await h2.registry.toggle({ profileId: 'p1', serviceId: 'notebooklm', enabled: true });
    assert.equal(h2.registry.getEntry('p1', 'notebooklm')?.status, 'ready');
    const h3 = createHarness(stateFile);
    h3.setProfiles([makeProfile('p1', true)]);
    h3.peers.set('p1', {
      online: true,
      synced: true,
      phase: 'PAUSED',
      capabilities: ['plugin-tab-workers-v1'],
    });
    h3.tabsByProfile.set('p1', [
      {
        tabId: 301,
        windowId: 1,
        url: 'https://notebooklm.google.com/notebook/n1',
        title: 'NB',
        active: true,
      },
    ]);
    assert.deepEqual(await h3.registry.getReadyProfileIds('notebooklm'), []);
    assert.equal(h3.registry.getEntry('p1', 'notebooklm')?.status, 'error');
    assert.equal(h3.registry.getEntry('p1', 'notebooklm')?.errorCode, 'UNVERIFIED');

    // Explicit recheck verifies and promotes to ready; manual close then auto-unchecks (enabled: false, status: 'idle') and emits update
    const rechecked = await h3.registry.recheck({ profileId: 'p1', serviceId: 'notebooklm' });
    assert.equal(rechecked.status, 'ready');
    assert.deepEqual(await h3.registry.getReadyProfileIds('notebooklm'), ['p1']);

    h3.tabsByProfile.set('p1', []);
    h3.emittedReasons.length = 0;
    assert.deepEqual(await h3.registry.getReadyProfileIds('notebooklm'), []);
    const autoUnchecked = h3.registry.getEntry('p1', 'notebooklm');
    assert.equal(autoUnchecked?.enabled, false);
    assert.equal(autoUnchecked?.status, 'idle');
    assert.ok(h3.emittedReasons.includes('browser-services'));

    // Landing pages (/trynow, /welcome) must be intercepted as LOGIN_REQUIRED (never green)
    h3.setEnsureImpl(async (_pid, req) => ({
      tabId: 401,
      windowId: 1,
      url:
        req.url?.includes('aistudio') === true
          ? 'https://aistudio.google.com/welcome'
          : 'https://notebook.google.com/trynow',
      title: 'Welcome',
      workerKey: '__system--probe',
      workerVersion: '1.0.0',
      reused: false,
      created: true,
    }));
    h3.tabsByProfile.set('p1', [
      {
        tabId: 401,
        windowId: 1,
        url: 'https://notebook.google.com/trynow',
        title: 'NotebookLM',
        active: true,
      },
    ]);
    const trynowEntry = await h3.registry.toggle({
      profileId: 'p1',
      serviceId: 'notebooklm',
      enabled: true,
    });
    assert.equal(trynowEntry.status, 'error');
    assert.equal(trynowEntry.errorCode, 'LOGIN_REQUIRED');
    assert.deepEqual(await h3.registry.getReadyProfileIds('notebooklm'), []);
    assert.equal(h3.registry.getEntry('p1', 'notebooklm')?.errorCode, 'LOGIN_REQUIRED');

    const welcomeEntry = await h3.registry.toggle({
      profileId: 'p1',
      serviceId: 'ai-studio',
      enabled: true,
    });
    assert.equal(welcomeEntry.status, 'error');
    assert.equal(welcomeEntry.errorCode, 'LOGIN_REQUIRED');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PluginHostService + handlePluginRoutes expose /api/plugins/_services/* and clean up plugin drivers on deactivation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-svc-http-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const dataDir = path.join(tmp, 'data');
    const pluginDir = path.join(rootDir, 'dist', 'src', 'builtin-plugins', 'svc-driver-plugin');
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, 'plugin.manifest.json'),
      JSON.stringify({
        id: 'svc-driver-plugin',
        name: 'Driver Plugin',
        version: '1.0.0',
        sdkVersion: '1',
        entry: 'server.mjs',
        permissions: ['browser:tab-worker', 'profiles:read'],
      }),
    );
    await writeFile(
      path.join(pluginDir, 'server.mjs'),
      `export default {
        activate(host) {
          host.services?.registerDriver('colab', {
            async ensureReady({ profileId }) {
              return { ok: true, tabId: 901, url: 'https://colab.research.google.com/?p=' + profileId };
            },
            reconcile({ tabs }) {
              const found = tabs.find((t) => t.tabId === 901);
              return found ? { status: 'ready', tabId: 901, url: found.url } : { status: 'error', errorCode: 'TAB_CLOSED', message: 'Colab 页已关闭' };
            }
          });
        }
      };`,
    );

    const peers = new Map<string, TabWorkerCorePeer>();
    peers.set('p-on', {
      online: true,
      synced: true,
      phase: 'PAUSED',
      capabilities: ['plugin-tab-workers-v1'],
    });
    let currentTabs: BrowserTabInfo[] = [
      {
        tabId: 901,
        windowId: 1,
        url: 'https://colab.research.google.com/?p=p-on',
        title: 'Colab',
        active: true,
      },
    ];
    const fakeCore = {
      peers,
      listBrowserTabs: async () => currentTabs,
      closeBrowserTab: async () => true,
      ensureTabWorker: async () => ({
        tabId: 902,
        windowId: 1,
        url: 'https://notebooklm.google.com/',
        title: 'NB',
        workerKey: '__system--probe',
        workerVersion: '1',
        reused: false,
        created: true,
      }),
      callTabWorker: async () => ({
        ok: true,
        result: { url: 'https://notebooklm.google.com/', title: 'NB' },
      }),
    } as unknown as Core;

    const workboard = createTestWorkboard();
    const featureExecution = new FeatureExecutionRegistry();
    const eventHub = new WorkspaceEventHub({ coalesceMs: 0 });
    const runtime = new PluginHostRuntime({
      rootDir,
      dataDir,
      core: fakeCore,
      getMainKernel: () => undefined,
      workboard,
      featureExecution,
      workspaceService: {
        snapshot: async () => ({
          profiles: [makeProfile('p-on', true), makeProfile('p-off', false)],
          groups: [],
          combinations: [],
        }),
      } as unknown as WorkspaceService,
      googleOAuth: {
        status: async () => ({
          hasCredentials: false,
          clientIdHint: null,
          authorized: false,
          authorizedEmail: null,
          scopes: [],
          pendingAuthUrl: null,
          pendingAuthStartedAt: null,
          lastError: null,
        }),
        getValidAccessToken: async () => '',
      } as unknown as GoogleOAuthManager,
      googleSheetsApi: {} as unknown as GoogleSheetsRestClient,
      imageHost: { uploadDataUrlOrUrl: async () => null } as unknown as SheetImageHostClient,
    });
    const hostService = new PluginHostService(runtime, featureExecution, eventHub);
    await hostService.discoverAndLoadAll();

    const invokeRoute = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
      let statusCode = 0;
      let raw = '';
      const route = url.split('?')[0] ?? url;
      const handled = await handlePluginRoutes(
        hostService,
        { method, url } as unknown as IncomingMessage,
        {
          writeHead: (code: number) => {
            statusCode = code;
          },
          end: (chunk?: string | Uint8Array) => {
            raw = typeof chunk === 'string' ? chunk : Buffer.from(chunk ?? []).toString('utf8');
          },
        } as unknown as ServerResponse,
        route,
        body,
      );
      return { handled, statusCode, body: JSON.parse(raw) as Record<string, unknown> };
    };

    const toggleRes = await invokeRoute('POST', '/api/plugins/_services/toggle', {
      profileId: 'p-on',
      serviceId: 'colab',
      enabled: true,
    });
    assert.equal(toggleRes.handled, true);
    assert.equal(toggleRes.statusCode, 200);
    assert.equal((toggleRes.body.entry as { tabId?: number }).tabId, 901);

    const stateRes = await invokeRoute(
      'GET',
      '/api/plugins/_services/state?services=colab,notebooklm',
    );
    assert.equal(stateRes.statusCode, 200);
    const browsers = stateRes.body.browsers as Array<{
      profileId: string;
      services: Record<string, { status: string }>;
    }>;
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0]?.profileId, 'p-on');
    assert.equal(browsers[0]?.services.colab?.status, 'ready');
    assert.equal(browsers[0]?.services.notebooklm?.status, 'idle');

    const badToggle = await invokeRoute('POST', '/api/plugins/_services/toggle', {
      profileId: 'p-on',
      serviceId: 'colab',
      enabled: 'yes',
    });
    assert.equal(badToggle.statusCode, 400);

    const recheckRes = await invokeRoute('POST', '/api/plugins/_services/recheck', {
      profileId: 'p-on',
      serviceId: 'colab',
    });
    assert.equal(recheckRes.statusCode, 200);
    assert.equal((recheckRes.body.entry as { status: string }).status, 'ready');

    // Manual tab close on custom driver returning TAB_CLOSED auto-unchecks to idle
    currentTabs = [];
    const afterTabClose = await invokeRoute(
      'GET',
      '/api/plugins/_services/state?services=colab,notebooklm',
    );
    assert.equal(afterTabClose.statusCode, 200);
    const closedBrowsers = afterTabClose.body.browsers as Array<{
      profileId: string;
      services: Record<string, { enabled: boolean; status: string }>;
    }>;
    assert.equal(closedBrowsers[0]?.services.colab?.enabled, false);
    assert.equal(closedBrowsers[0]?.services.colab?.status, 'idle');

    // Disabling the plugin must unregister its custom colab driver
    await hostService.disablePlugin('svc-driver-plugin');
    const afterDisable = await invokeRoute('POST', '/api/plugins/_services/recheck', {
      profileId: 'p-on',
      serviceId: 'colab',
    });
    assert.equal(afterDisable.statusCode, 200);
    assert.equal((afterDisable.body.entry as { tabId?: number }).tabId, 902);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
