import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { Core } from '../src/bridge/core.js';
import { VERSION } from '../src/bridge/protocol.js';
import { Store } from '../src/bridge/store.js';
import { attachBridgeWsGateway } from '../src/bridge/ws-peer-gateway.js';
import { bridgeCapabilities, bridgeHelloCapabilities } from '../src/shared/bridge-capabilities.js';
import { callTabWorker, ensureTabWorker } from '../extension/tab-worker-host.js';
import { TabWorkerCluster } from '../src/infrastructure/tab-worker-cluster.js';

type WorkerEntry = {
  version: string;
  call: (method: string, params?: unknown) => Promise<unknown> | unknown;
};

type FakeWindow = {
  __WB_WORKERS__?: Record<string, WorkerEntry>;
  __WB_WORKER_EPOCHS__?: Record<string, string | undefined>;
  location: { href: string };
  document: { title: string; readyState: string };
};

test('bridgeCapabilities gates plugin-tab-workers-v1 behind CHALLENGE support', () => {
  assert.ok(bridgeCapabilities.includes('plugin-tab-workers-v1'));
  assert.equal(bridgeHelloCapabilities([]).includes('plugin-tab-workers-v1'), false);
  assert.equal(
    bridgeHelloCapabilities(['plugin-tab-workers-v1']).includes('plugin-tab-workers-v1'),
    true,
  );
  assert.equal(
    bridgeHelloCapabilities(bridgeCapabilities).includes('task-window-occlusion-focus-v1'),
    false,
  );
});

test('extension/manifest.json keeps version 0.3.93, key, and expanded host_permissions', async () => {
  const manifest = JSON.parse(await readFile('extension/manifest.json', 'utf8')) as {
    version: string;
    key: string;
    host_permissions: string[];
  };
  assert.equal(manifest.version, '0.3.93');
  assert.ok(manifest.key.length > 100);
  for (const expected of [
    'http://127.0.0.1/*',
    'http://localhost/*',
    'https://www.facebook.com/*',
    'https://notebooklm.google.com/*',
    'https://notebook.google.com/*',
    'https://aistudio.google.com/*',
    'https://colab.research.google.com/*',
    'https://translate.google.com/*',
    'https://lens.google.com/*',
    'https://www.google.com/*',
    'https://www.instagram.com/*',
    'https://www.tiktok.com/*',
    'https://www.youtube.com/*',
  ]) {
    assert.ok(manifest.host_permissions.includes(expected), `missing host_permission: ${expected}`);
  }
});

test('Core.ensureTabWorker and Core.callTabWorker enforce capability and support concurrent tab RPCs', async () => {
  const store = new Store(':memory:');
  const core = new Core(store, 200);
  const sent: Array<Record<string, unknown>> = [];
  const profileId = randomUUID();
  const peer = core.connect(
    profileId,
    (msg) => {
      const m = msg as Record<string, unknown>;
      sent.push(m);
      if (m.type === 'TAB_WORKER_ENSURE' && typeof m.requestId === 'string') {
        queueMicrotask(() =>
          core.tabWorkerEnsured(peer, m.requestId as string, {
            tabId: 101,
            windowId: 1,
            url: 'https://translate.google.com/',
            title: 'Google Translate',
            workerKey: String(m.workerKey),
            workerVersion: '1.0.0',
            reused: false,
            created: true,
          }),
        );
      }
    },
    () => {},
  );

  try {
    await assert.rejects(
      core.ensureTabWorker(profileId, {
        workerKey: '__system--probe',
        url: 'https://aistudio.google.com/',
      }),
      /PLUGIN_TAB_WORKERS_CAPABILITY_MISSING/,
    );
    await assert.rejects(
      core.callTabWorker(profileId, { tabId: 1, workerKey: '__system--probe', method: '__ping__' }),
      /PLUGIN_TAB_WORKERS_CAPABILITY_MISSING/,
    );
    await assert.rejects(
      core.ensureTabWorker(randomUUID(), { workerKey: '__system--probe' }),
      /BROWSER_OFFLINE/,
    );

    peer.capabilities = ['plugin-tab-workers-v1'];
    const ensured = await core.ensureTabWorker(profileId, {
      workerKey: 'chrome-ocr-translate--dom',
      url: 'https://translate.google.com/',
      navigateUrl: 'https://translate.google.com/?op=translate',
      matchUrlPrefix: 'https://translate.google.com/',
      matchUrlPrefixes: ['https://translate.google.com/', 'https://translate.google.cn/'],
      preventDiscard: false,
      injectEarly: true,
    });
    assert.equal(ensured.tabId, 101);
    assert.equal(ensured.created, true);
    assert.equal(ensured.workerVersion, '1.0.0');
    const ensureSent = sent.find((m) => m.type === 'TAB_WORKER_ENSURE');
    assert.deepEqual(ensureSent?.matchUrlPrefixes, [
      'https://translate.google.com/',
      'https://translate.google.cn/',
    ]);
    assert.equal(ensureSent?.preventDiscard, false);
    assert.equal(ensureSent?.navigateUrl, 'https://translate.google.com/?op=translate');
    assert.equal(ensureSent?.injectEarly, true);

    // Concurrent calls on two different tabs must stay in-flight simultaneously without serial queueing.
    const pendingByTab = new Map<number, string>();
    peer.send = (msg) => {
      const m = msg as Record<string, unknown>;
      if (
        m.type === 'TAB_WORKER_CALL' &&
        typeof m.requestId === 'string' &&
        typeof m.tabId === 'number'
      ) {
        pendingByTab.set(m.tabId, m.requestId);
      }
    };
    const p1 = core.callTabWorker<{ okTab: number }>(profileId, {
      tabId: 101,
      workerKey: 'chrome-ocr-translate--dom',
      method: 'translate',
      params: { text: 'hello' },
      timeoutMs: 1000,
    });
    const p2 = core.callTabWorker<{ okTab: number }>(profileId, {
      tabId: 202,
      workerKey: 'notebooklm-transcriber--studio',
      method: 'status',
      timeoutMs: 1000,
    });

    assert.equal(pendingByTab.size, 2);
    const req1 = pendingByTab.get(101);
    const req2 = pendingByTab.get(202);
    assert.ok(req1 && req2);

    // Forged peer reply must be ignored; resolve out-of-order (tab 202 first, then tab 101).
    core.tabWorkerResult({ ...peer }, req2, { ok: true, result: { okTab: 999 } });
    core.tabWorkerResult(peer, req2, { ok: true, result: { okTab: 202 }, reinjected: true });
    core.tabWorkerResult(peer, req1, {
      ok: false,
      error: 'RATE_LIMITED',
      code: 'BUSINESS_ERROR',
      tabUrl: 'https://translate.google.com/',
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r2, { ok: true, result: { okTab: 202 }, reinjected: true });
    assert.deepEqual(r1, {
      ok: false,
      error: 'RATE_LIMITED',
      code: 'BUSINESS_ERROR',
      tabUrl: 'https://translate.google.com/',
    });
  } finally {
    await core.shutdown();
    store.close();
  }
});

test('ws-peer-gateway accepts TAB_WORKER_ENSURED and TAB_WORKER_RESULT with long URLs and errors', async () => {
  const store = new Store(':memory:');
  const core = new Core(store, 2000);
  const server = http.createServer();
  const extId = 'b'.repeat(32);
  const wss = attachBridgeWsGateway({
    server,
    core,
    store,
    kernel: undefined,
    host: '',
    extensionIds: [extId],
    pendingRecovery: new Map(),
    connectionFailures: new Map(),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  // Rebuild gateway host check using actual bound port by updating host header validation via connect
  wss.close();
  server.removeAllListeners('upgrade');
  attachBridgeWsGateway({
    server,
    core,
    store,
    kernel: undefined,
    host: `127.0.0.1:${addr.port}`,
    extensionIds: [extId],
    pendingRecovery: new Map(),
    connectionFailures: new Map(),
  });

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/bridge`, {
    origin: `chrome-extension://${extId}`,
  });
  const profileId = randomUUID();
  const longUrl = `https://colab.research.google.com/drive/abc?token=${'x'.repeat(2500)}`;
  const longErr = `ERR:${'y'.repeat(1200)}`;

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (m.type === 'CHALLENGE') {
          assert.ok(
            Array.isArray(m.capabilities) && m.capabilities.includes('plugin-tab-workers-v1'),
          );
          ws.send(
            JSON.stringify({
              type: 'HELLO',
              version: VERSION,
              extensionVersion: '0.3.93',
              capabilities: [...bridgeCapabilities].filter(
                (c) => c !== 'task-window-occlusion-focus-v1',
              ),
              profileId,
            }),
          );
        } else if (m.type === 'WELCOME') {
          resolve();
        } else if (m.type === 'TAB_WORKER_ENSURE') {
          ws.send(
            JSON.stringify({
              type: 'TAB_WORKER_ENSURED',
              requestId: m.requestId,
              connectionEpoch: m.connectionEpoch,
              tabId: 55,
              windowId: 3,
              url: longUrl,
              title: 'Colab',
              workerKey: '__system--probe',
              workerVersion: 'system-probe-1',
              reused: true,
              created: false,
            }),
          );
        } else if (m.type === 'TAB_WORKER_CALL') {
          ws.send(
            JSON.stringify({
              type: 'TAB_WORKER_RESULT',
              requestId: m.requestId,
              connectionEpoch: m.connectionEpoch,
              ok: false,
              error: longErr,
              code: 'BUSINESS_ERROR',
              tabUrl: longUrl,
              reinjected: true,
            }),
          );
        }
      });
    });

    const ensured = await core.ensureTabWorker(profileId, {
      workerKey: '__system--probe',
      matchUrlPrefix: 'https://colab.research.google.com/',
    });
    assert.equal(ensured.tabId, 55);
    assert.equal(ensured.url.length, longUrl.length);

    const callRes = await core.callTabWorker(profileId, {
      tabId: 55,
      workerKey: '__system--probe',
      method: '__ping__',
    });
    assert.equal(callRes.ok, false);
    assert.equal(callRes.error, longErr);
    assert.equal(callRes.reinjected, true);
    assert.equal(callRes.tabUrl, longUrl);
    // Keep createHmac reference used only if needed; check no connection failures recorded.
    assert.equal(typeof createHmac, 'function');
  } finally {
    ws.close();
    await core.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test('extension tab-worker-host handles reuse priority, group placement, injection, __ping__, and auto-reinject', async () => {
  const prevChrome = globalThis.chrome;
  const prevWindow = (globalThis as { window?: unknown }).window;

  const tabs: Array<{
    id: number;
    windowId: number;
    groupId: number;
    url: string;
    title: string;
    active: boolean;
    status: string;
  }> = [
    {
      id: 1,
      windowId: 10,
      groupId: -1,
      url: 'chrome://extensions/',
      title: 'Extensions',
      active: true,
      status: 'complete',
    },
    {
      id: 2,
      windowId: 10,
      groupId: -1,
      url: 'https://translate.google.com/?sl=auto&tl=zh-CN',
      title: 'Translate Ungrouped',
      active: true,
      status: 'complete',
    },
    {
      id: 3,
      windowId: 10,
      groupId: 77,
      url: 'https://translate.google.com/?sl=en&tl=zh-CN',
      title: 'Translate Workbench',
      active: false,
      status: 'complete',
    },
  ];
  const groups = [{ id: 77, windowId: 10, title: '浏览器工作台', color: 'grey' }];
  const injectedFiles: Array<{ tabId: number; files: string[] }> = [];
  const updatedTabs: Array<{
    tabId: number;
    props: { autoDiscardable?: boolean; url?: string; active?: boolean };
  }> = [];
  const updatedWindows: Array<{ windowId: number; props: { focused?: boolean; state?: string } }> =
    [];
  let winState: { id: number; state: string; focused: boolean } = {
    id: 10,
    state: 'normal',
    focused: true,
  };
  const storageValues: Record<string, unknown> = {};
  const tabWindows = new Map<number, FakeWindow>();
  for (const t of tabs) {
    tabWindows.set(t.id, {
      location: { href: t.url },
      document: { title: t.title, readyState: 'complete' },
    });
  }

  globalThis.chrome = {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: storageValues[k] }),
        set: async (next: object) => Object.assign(storageValues, next),
      },
    },
    tabGroups: {
      query: async () => groups,
      update: async (id: number, opts: { title?: string; color?: string }) => {
        const g = groups.find((item) => item.id === id);
        if (g && opts.title) g.title = opts.title;
        return g ?? {};
      },
    },
    windows: {
      get: async (windowId: number) => (windowId === winState.id ? { ...winState } : null),
      update: async (windowId: number, props: { focused?: boolean; state?: string }) => {
        updatedWindows.push({ windowId, props });
        if (windowId === winState.id) {
          if (props.focused !== undefined) winState.focused = props.focused;
          if (props.state !== undefined) winState.state = props.state;
        }
        return { ...winState };
      },
    },
    tabs: {
      query: async () => tabs,
      get: async (tabId: number) => {
        const t = tabs.find((item) => item.id === tabId);
        if (!t) throw Error(`No tab with id: ${tabId}`);
        return t;
      },
      create: async (opts: { url: string; active?: boolean }) => {
        const nextId = tabs.length + 10;
        const created = {
          id: nextId,
          windowId: 10,
          groupId: -1,
          url: opts.url,
          title: 'Created Tab',
          active: Boolean(opts.active),
          status: 'complete',
        };
        tabs.push(created);
        tabWindows.set(nextId, {
          location: { href: opts.url },
          document: { title: 'Created Tab', readyState: 'complete' },
        });
        return created;
      },
      update: async (
        tabId: number,
        props: { autoDiscardable?: boolean; url?: string; active?: boolean },
      ) => {
        updatedTabs.push({ tabId, props });
        const t = tabs.find((item) => item.id === tabId);
        if (t && props.url) t.url = props.url;
        if (t && props.active !== undefined) t.active = props.active;
        return t ?? { id: tabId };
      },
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        const targetGroupId = groupId ?? 88;
        for (const id of tabIds) {
          const t = tabs.find((item) => item.id === id);
          if (t) t.groupId = targetGroupId;
        }
        return targetGroupId;
      },
    },
    scripting: {
      executeScript: async (injection: {
        target: { tabId: number };
        world?: string;
        files?: string[];
        func?: (...args: unknown[]) => Promise<unknown> | unknown;
        args?: unknown[];
      }) => {
        assert.equal(injection.world, 'MAIN');
        const win = tabWindows.get(injection.target.tabId);
        if (!win) throw Error(`No tab with id: ${injection.target.tabId}`);
        if (injection.files) {
          injectedFiles.push({ tabId: injection.target.tabId, files: injection.files });
          for (const file of injection.files) {
            const m = /^workers\/(.+)\.js$/.exec(file);
            if (m?.[1]) {
              win.__WB_WORKERS__ = {
                ...(win.__WB_WORKERS__ ?? {}),
                [m[1]]: {
                  version: '1.2.0',
                  call: async (method, params) => ({ echoMethod: method, params }),
                },
              };
            }
          }
          return [{ frameId: 0, result: null }];
        }
        (globalThis as { window?: unknown }).window = win;
        const result = await injection.func?.(...(injection.args ?? []));
        return [{ frameId: 0, result }];
      },
    },
  } as unknown as typeof chrome;

  try {
    // 1. Invalid workerKey rejected
    await assert.rejects(
      ensureTabWorker({ workerKey: '../evil', url: 'https://translate.google.com/' }),
      /TAB_WORKER_KEY_INVALID/,
    );

    // 2. Reuses existing tab preferring workbench group (tab 3 over active tab 2) and injects worker
    const ensured = await ensureTabWorker({
      workerKey: 'chrome-ocr-translate--dom',
      matchUrlPrefix: 'https://translate.google.com/',
    });
    assert.equal(ensured.tabId, 3);
    assert.equal(ensured.reused, true);
    assert.equal(ensured.created, false);
    assert.equal(ensured.workerVersion, '1.2.0');
    assert.deepEqual(injectedFiles, [
      { tabId: 3, files: ['workers/chrome-ocr-translate--dom.js'] },
    ]);

    // 3. __system--probe + __ping__ works without injecting any worker file
    const probed = await ensureTabWorker({
      workerKey: '__system--probe',
      url: 'https://notebooklm.google.com/',
    });
    assert.equal(probed.created, true);
    assert.equal(probed.workerVersion, 'system-probe-1');
    const createdTab = tabs.find((t) => t.id === probed.tabId);
    assert.equal(createdTab?.groupId, 77);

    const ping = await callTabWorker({
      tabId: probed.tabId,
      workerKey: '__system--probe',
      method: '__ping__',
    });
    assert.equal(ping.ok, true);
    assert.equal((ping.result as { url: string }).url, 'https://notebooklm.google.com/');

    // 4. Simulate page refresh wiping window.__WB_WORKERS__ -> callTabWorker auto-reinjects once
    const w3 = tabWindows.get(3);
    assert.ok(w3);
    delete w3.__WB_WORKERS__;
    const healed = await callTabWorker({
      tabId: 3,
      workerKey: 'chrome-ocr-translate--dom',
      method: 'translate',
      params: { text: 'abc' },
    });
    assert.equal(healed.ok, true);
    assert.equal(healed.reinjected, true);
    assert.deepEqual(healed.result, { echoMethod: 'translate', params: { text: 'abc' } });

    // 5. Redirected tab reuse via matchUrlPrefixes + preventDiscard toggle
    const redirectedTab = tabs.find((t) => t.id === probed.tabId);
    assert.ok(redirectedTab);
    redirectedTab.url = 'https://notebook.google.com/notebook/xyz';
    const beforeUpdates = updatedTabs.length;
    const redirectedReuse = await ensureTabWorker({
      workerKey: '__system--probe',
      url: 'https://notebooklm.google.com/',
      matchUrlPrefix: 'https://notebooklm.google.com/',
      matchUrlPrefixes: ['https://notebooklm.google.com/', 'https://notebook.google.com/'],
    });
    assert.equal(redirectedReuse.tabId, probed.tabId);
    assert.equal(redirectedReuse.reused, true);
    assert.equal(redirectedReuse.created, false);
    assert.deepEqual(updatedTabs.slice(beforeUpdates), [
      { tabId: probed.tabId, props: { autoDiscardable: false } },
    ]);

    const noPreventDiscard = await ensureTabWorker({
      workerKey: '__system--probe',
      tabId: probed.tabId,
      preventDiscard: false,
    });
    assert.equal(noPreventDiscard.tabId, probed.tabId);
    assert.equal(updatedTabs.length, beforeUpdates + 1);

    // 6. Missing tab returns TAB_CLOSED without throwing
    const closedRes = await callTabWorker({
      tabId: 99999,
      workerKey: 'chrome-ocr-translate--dom',
      method: 'translate',
    });
    assert.deepEqual(closedRes, { ok: false, error: 'TAB_CLOSED', code: 'TAB_CLOSED' });

    // 7. navigateUrl + injectEarly: skips about:blank during loading, pre-injects on web URL loading, idempotent on complete
    tabs.push({
      id: 70,
      windowId: 10,
      groupId: 77,
      url: 'about:blank',
      title: '',
      active: false,
      status: 'loading',
    });
    tabWindows.set(70, {
      location: { href: 'about:blank' },
      document: { title: '', readyState: 'loading' },
    });
    const listeners = new Set<(id: number, info: { status?: string }) => void>();
    (globalThis.chrome.tabs as unknown as Record<string, unknown>).onUpdated = {
      addListener: (fn: (id: number, info: { status?: string }) => void) => listeners.add(fn),
      removeListener: (fn: (id: number, info: { status?: string }) => void) => listeners.delete(fn),
    };
    const origUpdate = globalThis.chrome.tabs.update;
    (globalThis.chrome.tabs as unknown as Record<string, unknown>).update = async (
      tabId: number,
      props: { autoDiscardable?: boolean; url?: string },
    ) => {
      updatedTabs.push({ tabId, props });
      const t = tabs.find((item) => item.id === tabId);
      if (t && props.url) {
        t.status = 'loading';
        t.url = 'about:blank';
        setTimeout(() => {
          t.url = props.url as string;
          t.status = 'loading';
          for (const fn of listeners) fn(tabId, { status: 'loading' });
        }, 15);
        setTimeout(() => {
          t.status = 'complete';
          t.title = 'FB Target';
          const w = tabWindows.get(tabId);
          if (w) w.location.href = props.url as string;
          for (const fn of listeners) fn(tabId, { status: 'complete' });
        }, 35);
      }
      return t ?? { id: tabId };
    };
    const injBefore = injectedFiles.length;
    const updBefore = updatedTabs.length;
    const navRes = await ensureTabWorker({
      workerKey: 'post-exporter--interceptor',
      tabId: 70,
      navigateUrl: 'https://www.facebook.com/groups/123',
      injectEarly: true,
      preventDiscard: false,
    });
    (globalThis.chrome.tabs as unknown as Record<string, unknown>).update = origUpdate;
    assert.equal(navRes.tabId, 70);
    assert.equal(navRes.reused, true);
    assert.equal(navRes.created, false);
    assert.equal(navRes.url, 'https://www.facebook.com/groups/123');
    assert.deepEqual(updatedTabs.slice(updBefore), [
      { tabId: 70, props: { url: 'https://www.facebook.com/groups/123' } },
    ]);
    assert.deepEqual(injectedFiles.slice(injBefore), [
      { tabId: 70, files: ['workers/post-exporter--interceptor.js'] },
    ]);

    // 8. Reused inactive tab activates only when req.active === true
    const actBefore = updatedTabs.length;
    await ensureTabWorker({
      workerKey: '__system--probe',
      tabId: 3,
      preventDiscard: false,
    });
    assert.equal(updatedTabs.length, actBefore);
    await ensureTabWorker({
      workerKey: '__system--probe',
      tabId: 3,
      active: true,
      preventDiscard: false,
    });
    assert.deepEqual(updatedTabs.slice(actBefore), [{ tabId: 3, props: { active: true } }]);
    await ensureTabWorker({
      workerKey: '__system--probe',
      tabId: 3,
      active: true,
      preventDiscard: false,
    });
    assert.equal(updatedTabs.length, actBefore + 1);
    assert.equal(updatedWindows.length, 0);

    // 9. When tab.active is already true (or created with active: true) in a minimized/unfocused window, unminimize + focus it
    winState = { id: 10, state: 'minimized', focused: false };
    await ensureTabWorker({
      workerKey: '__system--probe',
      tabId: 3,
      active: true,
      preventDiscard: false,
    });
    assert.equal(updatedTabs.length, actBefore + 1);
    assert.deepEqual(updatedWindows, [{ windowId: 10, props: { focused: true, state: 'normal' } }]);
    assert.equal(winState.state, 'normal');
    assert.equal(winState.focused, true);

    // Unfocused (but normal) window focuses without setting state: 'normal'
    winState = { id: 10, state: 'normal', focused: false };
    await ensureTabWorker({
      workerKey: '__system--probe',
      url: 'https://aistudio.google.com/prompts/new_chat',
      reuseExisting: false,
      active: true,
      preventDiscard: false,
    });
    assert.deepEqual(updatedWindows.slice(1), [{ windowId: 10, props: { focused: true } }]);
  } finally {
    globalThis.chrome = prevChrome;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('extension tab-worker-host enforces session epoch reinjection and fast-fails unpermitted origin redirects', async () => {
  const prevChrome = globalThis.chrome;
  const prevWindow = (globalThis as { window?: unknown }).window;

  const sessionStorageValues: Record<string, unknown> = { wbTabWorkerHostEpoch: 'epoch-new-1' };
  const injectedFiles: Array<{ tabId: number; files: string[] }> = [];
  const tabs: Array<{
    id: number;
    windowId: number;
    groupId: number;
    url: string;
    title: string;
    active: boolean;
    status: string;
  }> = [
    {
      id: 11,
      windowId: 10,
      groupId: -1,
      url: 'https://colab.research.google.com/notebooks/empty.ipynb',
      title: 'Colab',
      active: false,
      status: 'complete',
    },
    {
      id: 12,
      windowId: 10,
      groupId: -1,
      url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faistudio.google.com%2F',
      title: 'Sign in',
      active: false,
      status: 'complete',
    },
  ];
  const tabWindows = new Map<number, FakeWindow>();
  tabWindows.set(11, {
    __WB_WORKERS__: {
      'notebooklm-transcriber--colab': {
        version: '0.9.0-stale',
        call: async () => ({ ok: true, stale: true }),
      },
    },
    __WB_WORKER_EPOCHS__: {
      'notebooklm-transcriber--colab': 'epoch-old-0',
    },
    location: { href: tabs[0]!.url },
    document: { title: 'Colab', readyState: 'complete' },
  });
  tabWindows.set(12, {
    location: { href: tabs[1]!.url },
    document: { title: 'Sign in', readyState: 'complete' },
  });

  globalThis.chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async (k: string) => ({ [k]: sessionStorageValues[k] }),
        set: async (next: object) => Object.assign(sessionStorageValues, next),
      },
    },
    permissions: {
      contains: async (query: { origins?: string[] }) =>
        Boolean(query.origins?.every((o) => !o.includes('accounts.google.com'))),
    },
    tabGroups: { query: async () => [], update: async () => ({}) },
    tabs: {
      query: async () => tabs,
      get: async (id: number) => {
        const t = tabs.find((x) => x.id === id);
        if (!t) throw Error(`No tab with id: ${id}`);
        return t;
      },
      create: async (opts: { url: string; active?: boolean }) => {
        const created = {
          id: 13,
          windowId: 10,
          groupId: -1,
          url: 'https://accounts.google.com/v3/signin',
          title: 'Sign in',
          active: Boolean(opts.active),
          status: 'complete',
        };
        tabs.push(created);
        tabWindows.set(13, {
          location: { href: created.url },
          document: { title: 'Sign in', readyState: 'complete' },
        });
        return created;
      },
      update: async () => ({}),
      group: async () => 1,
    },
    scripting: {
      executeScript: async (injection: {
        target: { tabId: number };
        world?: string;
        files?: string[];
        func?: (...args: unknown[]) => Promise<unknown> | unknown;
        args?: unknown[];
      }) => {
        const win = tabWindows.get(injection.target.tabId);
        if (!win) throw Error(`No tab with id: ${injection.target.tabId}`);
        if (injection.files) {
          injectedFiles.push({ tabId: injection.target.tabId, files: injection.files });
          for (const file of injection.files) {
            const m = /^workers\/(.+)\.js$/.exec(file);
            if (m?.[1]) {
              win.__WB_WORKERS__ = {
                ...(win.__WB_WORKERS__ ?? {}),
                [m[1]]: {
                  version: '2.0.0-fresh',
                  call: async (method) => ({ fresh: true, method }),
                },
              };
            }
          }
          return [{ frameId: 0, result: null }];
        }
        (globalThis as { window?: unknown }).window = win;
        const result = await injection.func?.(...(injection.args ?? []));
        return [{ frameId: 0, result }];
      },
    },
  } as unknown as typeof chrome;

  try {
    // 1. Stale epoch in old tab forces reinject in ensureTabWorker
    const ensured = await ensureTabWorker({
      workerKey: 'notebooklm-transcriber--colab',
      tabId: 11,
      preventDiscard: false,
    });
    assert.equal(ensured.workerVersion, '2.0.0-fresh');
    assert.deepEqual(injectedFiles, [
      { tabId: 11, files: ['workers/notebooklm-transcriber--colab.js'] },
    ]);
    assert.equal(
      tabWindows.get(11)?.__WB_WORKER_EPOCHS__?.['notebooklm-transcriber--colab'],
      'epoch-new-1',
    );

    // 2. Stale epoch on existing worker forces reinject in callTabWorker
    const w11 = tabWindows.get(11);
    if (w11?.__WB_WORKER_EPOCHS__) {
      w11.__WB_WORKER_EPOCHS__['notebooklm-transcriber--colab'] = 'epoch-older';
    }
    const callRes = await callTabWorker({
      tabId: 11,
      workerKey: 'notebooklm-transcriber--colab',
      method: 'ping',
    });
    assert.equal(callRes.ok, true);
    assert.equal(callRes.reinjected, true);
    assert.equal(injectedFiles.length, 2);

    // 3. Redirect to unpermitted accounts.google.com fast-fails with TAB_REDIRECTED_NO_HOST_PERMISSION
    await assert.rejects(
      ensureTabWorker({
        workerKey: 'ai-studio-workbench--studio',
        url: 'https://aistudio.google.com/prompts/new_chat',
        loadTimeoutMs: 40_000,
      }),
      /TAB_REDIRECTED_NO_HOST_PERMISSION:https:\/\/accounts\.google\.com\/v3\/signin/,
    );

    // 3b. When Chrome MV3 redacts tab.url to undefined on unpermitted origin, fallback to chrome.debugger.getTargets()
    const origCreate = globalThis.chrome.tabs.create;
    (globalThis.chrome.tabs as unknown as Record<string, unknown>).create = async (opts: {
      url: string;
      active?: boolean;
    }) => {
      const created = {
        id: 14,
        windowId: 10,
        groupId: -1,
        url: undefined as unknown as string,
        title: '',
        active: Boolean(opts.active),
        status: 'complete',
      };
      tabs.push(created);
      return created;
    };
    (globalThis.chrome as unknown as Record<string, unknown>).debugger = {
      getTargets: async () => [
        {
          id: 'target-14',
          tabId: 14,
          type: 'page',
          url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faistudio.google.com%2F',
          attached: false,
          title: 'Sign in',
        },
      ],
    };
    try {
      await assert.rejects(
        ensureTabWorker({
          workerKey: 'ai-studio-workbench--studio',
          url: 'https://aistudio.google.com/prompts/new_chat',
          loadTimeoutMs: 40_000,
        }),
        /TAB_REDIRECTED_NO_HOST_PERMISSION:https:\/\/accounts\.google\.com\/v3\/signin\/identifier/,
      );
    } finally {
      (globalThis.chrome.tabs as unknown as Record<string, unknown>).create = origCreate;
    }

    // 4. TabWorkerCluster maps TAB_REDIRECTED_NO_HOST_PERMISSION:https://accounts.google.com/... to LOGIN_REQUIRED
    const cluster = new TabWorkerCluster({
      core: {
        peers: new Map([
          [
            'p-auth',
            {
              online: true,
              synced: true,
              phase: 'PAUSED',
              capabilities: ['plugin-tab-workers-v1'],
            },
          ],
        ]),
        listBrowserTabs: async () => [],
        closeBrowserTab: async () => true,
        ensureTabWorker: async () => {
          throw new Error(
            'TAB_REDIRECTED_NO_HOST_PERMISSION:https://accounts.google.com/v3/signin',
          );
        },
        callTabWorker: async () => ({ ok: true }),
      },
    });
    await assert.rejects(
      () =>
        cluster.ensure({
          profileId: 'p-auth',
          workerKey: 'ai-studio-workbench--studio',
          url: 'https://aistudio.google.com/prompts/new_chat',
        }),
      (err: unknown) =>
        Boolean(
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string }).code === 'LOGIN_REQUIRED',
        ),
    );
  } finally {
    globalThis.chrome = prevChrome;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('extension tab-worker-host injectEarly skips dying prevUrl document and injects on newly committed URL via onUpdated info.url', async () => {
  const prevChrome = globalThis.chrome;
  const prevWindow = (globalThis as { window?: unknown }).window;

  const sessionStorageValues: Record<string, unknown> = { wbTabWorkerHostEpoch: 'epoch-ig-1' };
  const injectionLog: Array<{ tabId: number; files: string[]; url: string; status: string }> = [];
  const callOrder: string[] = [];
  const listeners = new Set<(id: number, info: { status?: string; url?: string }) => void>();
  const tabs: Array<{
    id: number;
    windowId: number;
    groupId: number;
    url: string;
    title: string;
    active: boolean;
    status: string;
  }> = [
    {
      id: 80,
      windowId: 10,
      groupId: 77,
      url: 'https://www.instagram.com/',
      title: 'Instagram',
      active: false,
      status: 'complete',
    },
  ];
  const tabWindows = new Map<number, FakeWindow>();
  tabWindows.set(80, {
    __WB_WORKERS__: {
      'post-exporter--interceptor': {
        version: '1.0.0',
        call: async () => ({ ok: true, oldDoc: true }),
      },
    },
    __WB_WORKER_EPOCHS__: { 'post-exporter--interceptor': 'epoch-ig-1' },
    location: { href: 'https://www.instagram.com/' },
    document: { title: 'Instagram', readyState: 'complete' },
  });

  globalThis.chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async (k: string) => {
          callOrder.push('session.get');
          return { [k]: sessionStorageValues[k] };
        },
        set: async (next: object) => Object.assign(sessionStorageValues, next),
      },
    },
    permissions: { contains: async () => true },
    tabGroups: {
      query: async () => {
        callOrder.push('tabGroups.query');
        return [];
      },
      update: async () => ({}),
    },
    tabs: {
      query: async () => tabs,
      get: async (id: number) => {
        const t = tabs.find((x) => x.id === id);
        if (!t) throw Error(`No tab with id: ${id}`);
        return { ...t };
      },
      onUpdated: {
        addListener: (fn: (id: number, info: { status?: string; url?: string }) => void) => {
          callOrder.push('onUpdated.addListener');
          listeners.add(fn);
        },
        removeListener: (fn: (id: number, info: { status?: string; url?: string }) => void) =>
          listeners.delete(fn),
      },
      update: async (tabId: number, props: { url?: string }) => {
        if (props.url) callOrder.push(`tabs.update:${props.url}`);
        const t = tabs.find((x) => x.id === tabId);
        if (t && props.url) {
          const nextUrl = props.url;
          // Phase 1: Immediately after tabs.update, status becomes 'loading' while url is STILL prevUrl
          t.status = 'loading';
          for (const fn of listeners) fn(tabId, { status: 'loading' });

          // Phase 2: Navigation commits -> new clean window, url updates to nextUrl (status stays 'loading')
          setTimeout(() => {
            t.url = nextUrl;
            tabWindows.set(tabId, {
              location: { href: nextUrl },
              document: { title: '', readyState: 'loading' },
            });
            for (const fn of listeners) fn(tabId, { url: nextUrl });
          }, 20);

          // Phase 3: Document finishes loading
          setTimeout(() => {
            t.status = 'complete';
            t.title = 'myanmar_worship • Instagram';
            const w = tabWindows.get(tabId);
            if (w) {
              w.document.title = t.title;
              w.document.readyState = 'complete';
            }
            for (const fn of listeners) fn(tabId, { status: 'complete' });
          }, 45);
        }
        return t ?? { id: tabId };
      },
      group: async () => 77,
    },
    scripting: {
      executeScript: async (injection: {
        target: { tabId: number };
        world?: string;
        files?: string[];
        func?: (...args: unknown[]) => Promise<unknown> | unknown;
        args?: unknown[];
      }) => {
        const t = tabs.find((x) => x.id === injection.target.tabId);
        const win = tabWindows.get(injection.target.tabId);
        if (injection.files && t) {
          injectionLog.push({
            tabId: injection.target.tabId,
            files: injection.files,
            url: t.url,
            status: t.status,
          });
          if (win) {
            win.__WB_WORKERS__ = win.__WB_WORKERS__ ?? {};
            win.__WB_WORKERS__['post-exporter--interceptor'] = {
              version: '1.0.0',
              call: async () => ({ ok: true, capturedUrl: t.url }),
            };
          }
          return [{ result: undefined }];
        }
        if (injection.func && win) {
          (globalThis as { window?: unknown }).window = win;
          const result = await injection.func(...(injection.args ?? []));
          return [{ result }];
        }
        return [];
      },
    },
  } as unknown as typeof chrome;

  try {
    const res = await ensureTabWorker({
      workerKey: 'post-exporter--interceptor',
      tabId: 80,
      navigateUrl: 'https://www.instagram.com/myanmar_worship/',
      injectEarly: true,
      preventDiscard: false,
      loadTimeoutMs: 5_000,
    });
    assert.equal(res.tabId, 80);
    assert.equal(res.url, 'https://www.instagram.com/myanmar_worship/');
    assert.equal(res.workerVersion, '1.0.0');
    // assignGroup & onUpdated.addListener MUST run BEFORE chrome.tabs.update(url) so reused-tab navigation never races!
    const navIdx = callOrder.indexOf('tabs.update:https://www.instagram.com/myanmar_worship/');
    const listenerIdx = callOrder.indexOf('onUpdated.addListener');
    const groupIdx = callOrder.indexOf('tabGroups.query');
    assert.ok(navIdx > 0, `Expected tabs.update in callOrder: ${callOrder.join(', ')}`);
    assert.ok(
      listenerIdx >= 0 && listenerIdx < navIdx,
      `onUpdated.addListener (${listenerIdx}) must precede tabs.update (${navIdx})`,
    );
    assert.ok(
      groupIdx >= 0 && groupIdx < navIdx,
      `assignGroup/tabGroups.query (${groupIdx}) must precede tabs.update (${navIdx})`,
    );
    // Must NEVER inject on the dying old prevUrl document, and MUST inject during 'loading' on the new committed URL
    assert.deepEqual(injectionLog, [
      {
        tabId: 80,
        files: ['workers/post-exporter--interceptor.js'],
        url: 'https://www.instagram.com/myanmar_worship/',
        status: 'loading',
      },
    ]);
  } finally {
    globalThis.chrome = prevChrome;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});
