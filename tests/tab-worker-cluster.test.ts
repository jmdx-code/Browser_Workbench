import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import type {
  BrowserTabInfo,
  TabWorkerCallReq,
  TabWorkerCallRes,
  TabWorkerEnsureReq,
  TabWorkerEnsureRes,
} from '../src/bridge/core.js';
import { handlePluginRoutes } from '../src/http/routes/plugin-routes.js';
import {
  TabWorkerCluster,
  type TabWorkerCorePeer,
  type TabWorkerCorePort,
} from '../src/infrastructure/tab-worker-cluster.js';
import {
  PluginPermissionSchema,
  PluginTaskError,
  type PluginTabWorkerEnsureOptions,
} from '../src/shared/plugin-sdk.js';
import type { ProfileLifecyclePort } from '../src/shared/profile-lifecycle.js';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeCore(overrides?: Partial<TabWorkerCorePort>) {
  const peers = new Map<string, TabWorkerCorePeer>();
  const tabsByProfile = new Map<string, BrowserTabInfo[]>();
  let listCalls = 0;
  let ensureCalls = 0;
  let callCalls = 0;

  const core: TabWorkerCorePort = {
    peers,
    listBrowserTabs: async (profileId) => {
      listCalls += 1;
      if (overrides?.listBrowserTabs) return overrides.listBrowserTabs(profileId);
      return tabsByProfile.get(profileId) ?? [];
    },
    closeBrowserTab: async (profileId, tabId) => {
      if (overrides?.closeBrowserTab) return overrides.closeBrowserTab(profileId, tabId);
      const list = tabsByProfile.get(profileId) ?? [];
      tabsByProfile.set(
        profileId,
        list.filter((t) => t.tabId !== tabId),
      );
      return true;
    },
    ensureTabWorker: async (profileId, req: TabWorkerEnsureReq): Promise<TabWorkerEnsureRes> => {
      ensureCalls += 1;
      if (overrides?.ensureTabWorker) return overrides.ensureTabWorker(profileId, req);
      const tabId = req.tabId ?? 100 + ensureCalls;
      return {
        tabId,
        windowId: 1,
        url: req.url ?? 'https://notebooklm.google.com/',
        title: 'Tab',
        workerKey: req.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
      };
    },
    callTabWorker: async <T = unknown>(
      profileId: string,
      req: TabWorkerCallReq,
    ): Promise<TabWorkerCallRes<T>> => {
      callCalls += 1;
      if (overrides?.callTabWorker) {
        return (await overrides.callTabWorker(profileId, req)) as TabWorkerCallRes<T>;
      }
      return { ok: true, result: { tabId: req.tabId, method: req.method } as T };
    },
  };

  return {
    core,
    peers,
    tabsByProfile,
    getCounts: () => ({ listCalls, ensureCalls, callCalls }),
  };
}

test('TabWorkerCluster supports concurrent multi-tab calls under the same profile without exclusive lock', async () => {
  const gate1 = createDeferred<TabWorkerCallRes<string>>();
  const gate2 = createDeferred<TabWorkerCallRes<string>>();
  const startedOrder: number[] = [];

  const { core, peers } = createFakeCore({
    callTabWorker: async (_profileId, req) => {
      startedOrder.push(req.tabId);
      if (req.tabId === 101) return gate1.promise as Promise<TabWorkerCallRes<never>>;
      return gate2.promise as Promise<TabWorkerCallRes<never>>;
    },
  });
  peers.set('p1', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['plugin-tab-workers-v1'],
  });

  const cluster = new TabWorkerCluster({ core });
  assert.equal(cluster.isSupported('p1'), true);
  assert.equal(cluster.isSupported('missing'), false);

  const p1Call1 = cluster.call<string>({
    profileId: 'p1',
    tabId: 101,
    workerKey: 'notebooklm-transcriber--page',
    method: 'poll',
  });
  const p1Call2 = cluster.call<string>({
    profileId: 'p1',
    tabId: 102,
    workerKey: 'colab--worker',
    method: 'status',
  });

  await Promise.resolve();
  assert.deepEqual(startedOrder, [101, 102]);
  const active = cluster.getActiveWorkers('p1');
  assert.equal(active.length, 2);
  assert.deepEqual(
    active.map((w) => w.tabId).sort((a, b) => a - b),
    [101, 102],
  );

  gate2.resolve({ ok: true, result: 'tab-102-done' });
  assert.equal(await p1Call2, 'tab-102-done');
  assert.equal(cluster.getActiveWorkers('p1').length, 1);

  gate1.resolve({ ok: true, result: 'tab-101-done' });
  assert.equal(await p1Call1, 'tab-101-done');
  assert.equal(cluster.getActiveWorkers('p1').length, 0);
});

test('TabWorkerCluster coalesces concurrent listTabs, caches for TTL, and invalidates on ensure/closeTab', async () => {
  let rpcCount = 0;
  const firstFetchGate = createDeferred<BrowserTabInfo[]>();
  const staleTabs: BrowserTabInfo[] = [
    { tabId: 1, windowId: 1, url: 'https://example.com/1', title: 'One', active: true },
  ];
  const freshTabs: BrowserTabInfo[] = [
    { tabId: 1, windowId: 1, url: 'https://example.com/1', title: 'One', active: false },
    { tabId: 2, windowId: 1, url: 'https://example.com/2', title: 'Two', active: true },
  ];

  const { core, peers } = createFakeCore({
    listBrowserTabs: async () => {
      rpcCount += 1;
      if (rpcCount === 1) return firstFetchGate.promise;
      return freshTabs;
    },
  });
  peers.set('p1', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['plugin-tab-workers-v1'],
  });

  const cluster = new TabWorkerCluster({ core, tabsCacheTtlMs: 1500 });

  // Coalesce 5 concurrent calls into 1 RPC
  const batchPromise = Promise.all([
    cluster.listTabs('p1'),
    cluster.listTabs('p1'),
    cluster.listTabs('p1'),
    cluster.listTabs('p1'),
    cluster.listTabs('p1'),
  ]);
  firstFetchGate.resolve(staleTabs);
  const results = await batchPromise;
  assert.equal(rpcCount, 1);
  assert.equal(results.length, 5);
  assert.equal(results[0]?.length, 1);

  // Cached hit
  const cached = await cluster.listTabs('p1');
  assert.equal(rpcCount, 1);
  assert.equal(cached.length, 1);

  // Invalidate on ensure
  const handle = await cluster.ensure({
    profileId: 'p1',
    workerKey: '__system--probe',
    url: 'https://example.com/2',
  });
  const afterEnsure = await cluster.listTabs('p1');
  assert.equal(rpcCount, 2);
  assert.equal(afterEnsure.length, 2);

  // Invalidate on closeTab
  await handle.close();
  await cluster.listTabs('p1');
  assert.equal(rpcCount, 3);
});

test('TabWorkerCluster does not pollute cache with stale in-flight listTabs resolved after invalidation', async () => {
  let callIndex = 0;
  const staleGate = createDeferred<BrowserTabInfo[]>();
  const { core, peers } = createFakeCore({
    listBrowserTabs: async () => {
      callIndex += 1;
      if (callIndex === 1) return staleGate.promise;
      return [{ tabId: 99, windowId: 1, url: 'https://new.example/', title: 'New', active: true }];
    },
  });
  peers.set('p1', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['plugin-tab-workers-v1'],
  });

  const cluster = new TabWorkerCluster({ core, tabsCacheTtlMs: 1500 });
  const inFlight = cluster.listTabs('p1');
  await cluster.ensure({ profileId: 'p1', workerKey: '__system--probe' });
  staleGate.resolve([
    { tabId: 1, windowId: 1, url: 'https://stale.example/', title: 'Stale', active: true },
  ]);
  await inFlight;

  const next = await cluster.listTabs('p1');
  assert.equal(callIndex, 2);
  assert.equal(next[0]?.tabId, 99);
});

test('TabWorkerCluster auto-launches offline browser and verifies plugin-tab-workers-v1 capability', async () => {
  const { core, peers } = createFakeCore();
  let launchedCount = 0;

  const profileLifecycle: ProfileLifecyclePort = {
    isLaunching: () => false,
    getStatus: async () => [],
    launchProfile: async (profileId) => {
      launchedCount += 1;
      peers.set(profileId, {
        online: true,
        synced: true,
        phase: 'PAUSED',
        capabilities: ['plugin-tab-workers-v1'],
      });
      return {
        profileId,
        browserName: 'Chrome',
        action: 'open',
        ok: true,
        online: true,
        phase: 'PAUSED',
        synced: true,
        launchable: true,
        elapsedMs: 10,
      };
    },
    closeProfile: async (profileId) => ({
      profileId,
      browserName: 'Chrome',
      action: 'close',
      ok: true,
      online: false,
      phase: 'OFFLINE',
      synced: false,
      launchable: true,
      elapsedMs: 10,
    }),
    restartProfile: async (profileId) => ({
      profileId,
      browserName: 'Chrome',
      action: 'restart',
      ok: true,
      online: true,
      phase: 'PAUSED',
      synced: true,
      launchable: true,
      elapsedMs: 10,
    }),
    ensureProfilesOnline: async () => ({
      requestedIds: [],
      readyIds: [],
      launchedIds: [],
      failed: [],
      items: [],
    }),
  };

  const cluster = new TabWorkerCluster({ core, profileLifecycle });
  const opts: PluginTabWorkerEnsureOptions = {
    profileId: 'p-offline',
    workerKey: '__system--probe',
    url: 'https://translate.google.com/',
  };

  await assert.rejects(
    () => cluster.ensure({ ...opts, allowAutoLaunch: false }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'BROWSER_OFFLINE',
  );
  assert.equal(launchedCount, 0);

  const handle = await cluster.ensure(opts);
  assert.equal(launchedCount, 1);
  assert.equal(handle.profileId, 'p-offline');

  peers.set('p-old-ext', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['agent-browser-kernel-v1'],
  });
  await assert.rejects(
    () => cluster.ensure({ profileId: 'p-old-ext', workerKey: '__system--probe' }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'CAPABILITY_MISSING',
  );
});

test('TabWorkerCluster rejects on AbortSignal and classifies PluginTaskError codes accurately', async () => {
  const { core, peers } = createFakeCore({
    callTabWorker: async (_profileId, req) => {
      if (req.method === 'quota') return { ok: false, code: 'QUOTA_FULL', error: '50 sources' };
      if (req.method === 'verify') {
        return { ok: false, code: 'VERIFICATION_REQUIRED', error: 'captcha' };
      }
      if (req.method === 'timeout') {
        throw new Error('TAB_WORKER_CALL_TIMEOUT');
      }
      return new Promise(() => {});
    },
  });
  peers.set('p1', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['plugin-tab-workers-v1'],
  });

  const pluginCtrl = new AbortController();
  const cluster = new TabWorkerCluster({ core });
  const facade = cluster.forPlugin(pluginCtrl.signal);

  await assert.rejects(
    () =>
      facade.call({
        profileId: 'p1',
        tabId: 10,
        workerKey: 'notebooklm-transcriber--page',
        method: 'quota',
      }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'QUOTA_FULL',
  );

  await assert.rejects(
    () =>
      facade.call({
        profileId: 'p1',
        tabId: 10,
        workerKey: 'chrome-ocr-translate--page',
        method: 'verify',
      }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'VERIFICATION_REQUIRED',
  );

  await assert.rejects(
    () =>
      facade.call({
        profileId: 'p1',
        tabId: 10,
        workerKey: 'chrome-ocr-translate--page',
        method: 'timeout',
      }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'WORKER_TIMEOUT',
  );

  const pendingCall = facade.call({
    profileId: 'p1',
    tabId: 10,
    workerKey: 'ai-studio-workbench--page',
    method: 'hang',
  });
  pluginCtrl.abort('PLUGIN_DEACTIVATED');
  await assert.rejects(
    () => pendingCall,
    (err: unknown) => err instanceof PluginTaskError && err.code === 'TRANSPORT_ERROR',
  );

  await assert.rejects(
    () => facade.ensure({ profileId: 'p1', workerKey: '__system--probe' }),
    (err: unknown) => err instanceof PluginTaskError && err.code === 'TRANSPORT_ERROR',
  );
});

test('PluginPermissionSchema accepts browser:tab-worker and PLUGIN_CLIENT_JS filters & debounces SSE events', async () => {
  assert.equal(PluginPermissionSchema.safeParse('browser:tab-worker').success, true);

  let clientJs = '';
  const fakeRes = {
    writeHead: () => {},
    end: (chunk?: string | Uint8Array) => {
      clientJs = typeof chunk === 'string' ? chunk : Buffer.from(chunk ?? []).toString('utf8');
    },
  };
  const handled = await handlePluginRoutes(
    {} as Parameters<typeof handlePluginRoutes>[0],
    { method: 'GET', url: '/plugins/_shared/plugin-client.js' } as Parameters<
      typeof handlePluginRoutes
    >[1],
    fakeRes as unknown as Parameters<typeof handlePluginRoutes>[2],
    '/plugins/_shared/plugin-client.js',
    undefined,
  );
  assert.equal(handled, true);
  assert.ok(clientJs.includes('WorkbenchPluginClient'));

  const listeners = new Map<string, (ev: { data: string }) => void>();
  let esClosed = false;
  class FakeEventSource {
    addEventListener(type: string, cb: (ev: { data: string }) => void) {
      listeners.set(type, cb);
    }
    close() {
      esClosed = true;
    }
  }
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:18767' },
    addEventListener: () => {},
    parent: { postMessage: () => {} },
    WorkbenchPluginClient: undefined as
      | {
          subscribeEvents: (
            cb: (data: unknown) => void,
            options?: { pluginId?: string; topics?: string[]; debounceMs?: number },
          ) => () => void;
        }
      | undefined,
  };
  vm.runInNewContext(clientJs, {
    window: fakeWindow,
    EventSource: FakeEventSource,
    setTimeout,
    clearTimeout,
    document: {},
    navigator: {},
    fetch: async () => ({ ok: true, text: async () => '{}' }),
  });

  const client = fakeWindow.WorkbenchPluginClient;
  assert.ok(client);

  // Legacy 1-arg compatibility
  const legacyEvents: unknown[] = [];
  const unsubLegacy = client.subscribeEvents((ev) => legacyEvents.push(ev));
  const emitInvalidate = (payload: unknown) => {
    listeners.get('invalidate')?.({ data: JSON.stringify(payload) });
  };
  emitInvalidate({ topics: ['tasks'], version: 1, reason: 'tasks:start', at: 1 });
  assert.equal(legacyEvents.length, 1);
  unsubLegacy();
  assert.equal(esClosed, true);

  // Filtered + debounced subscription for specific pluginId
  esClosed = false;
  const filteredEvents: unknown[] = [];
  const unsubFiltered = client.subscribeEvents((ev) => filteredEvents.push(ev), {
    pluginId: 'notebooklm-transcriber',
    debounceMs: 30,
  });

  // Unrelated plugin & unrelated tasks events must be filtered out
  emitInvalidate({
    topics: ['plugins', 'runtime-summary'],
    version: 2,
    reason: 'plugin:post-exporter:updated',
    at: 2,
  });
  emitInvalidate({
    topics: ['tasks', 'runtime-summary'],
    version: 3,
    reason: 'tasks:run',
    at: 3,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(filteredEvents.length, 0);

  // Burst of matching events debounces into 1 call with latest event
  emitInvalidate({
    topics: ['plugins', 'runtime-summary'],
    version: 4,
    reason: 'plugin:notebooklm-transcriber:step-1',
    at: 4,
  });
  emitInvalidate({
    topics: ['workspace'],
    version: 5,
    reason: 'state-change',
    at: 5,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(filteredEvents.length, 1);
  assert.equal((filteredEvents[0] as { version: number }).version, 5);

  unsubFiltered();
  assert.equal(esClosed, true);
});

test('TabWorkerCluster.ensure forwards navigateUrl, injectEarly, matchUrlPrefixes, and preventDiscard to Core', async () => {
  const capturedReqs: TabWorkerEnsureReq[] = [];
  const { core, peers } = createFakeCore({
    ensureTabWorker: async (_profileId, req) => {
      capturedReqs.push(req);
      return {
        tabId: req.tabId ?? 201,
        windowId: 1,
        url: req.navigateUrl ?? req.url ?? 'https://www.facebook.com/',
        title: 'FB',
        workerKey: req.workerKey,
        workerVersion: '1.0.0',
        reused: Boolean(req.tabId),
        created: !req.tabId,
      };
    },
  });
  peers.set('p1', {
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: ['plugin-tab-workers-v1'],
  });

  const cluster = new TabWorkerCluster({ core });
  await cluster.ensure({
    profileId: 'p1',
    workerKey: 'post-exporter--interceptor',
    tabId: 201,
    navigateUrl: 'https://www.facebook.com/reel/123',
    injectEarly: true,
    preventDiscard: false,
    reuseExisting: false,
  });
  await cluster.ensure({
    profileId: 'p1',
    workerKey: 'notebooklm-transcriber--notebook',
    url: 'https://notebooklm.google.com/',
    matchUrlPrefixes: ['https://notebooklm.google.com/', 'https://notebook.google.com/'],
  });

  assert.equal(capturedReqs.length, 2);
  assert.equal(capturedReqs[0]?.navigateUrl, 'https://www.facebook.com/reel/123');
  assert.equal(capturedReqs[0]?.injectEarly, true);
  assert.equal(capturedReqs[0]?.preventDiscard, false);
  assert.deepEqual(capturedReqs[1]?.matchUrlPrefixes, [
    'https://notebooklm.google.com/',
    'https://notebook.google.com/',
  ]);
  assert.equal(capturedReqs[1]?.preventDiscard, true);
});
