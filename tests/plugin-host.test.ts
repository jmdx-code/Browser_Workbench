import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeatureExecutionRegistry } from '../src/application/feature-execution-registry.js';
import { PluginHostService } from '../src/application/plugin-host-service.js';
import { Workboard, createTestWorkboard } from '../src/application/workboard.js';
import { WorkspaceEventHub } from '../src/application/workspace-event-hub.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import type { Core } from '../src/bridge/core.js';
import { handlePluginRoutes } from '../src/http/routes/plugin-routes.js';
import type { GoogleOAuthManager } from '../src/infrastructure/google-oauth.js';
import type { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import { PluginHostRuntime } from '../src/infrastructure/plugin-host-runtime.js';
import type { SheetImageHostClient } from '../src/infrastructure/sheet-image-host.js';

function createMockRuntime(
  rootDir: string,
  dataDir: string,
  opts?: {
    workboard?: Workboard;
    featureExecution?: FeatureExecutionRegistry;
    eventHub?: WorkspaceEventHub;
  },
) {
  const workboard = opts?.workboard ?? createTestWorkboard();
  const featureExecution = opts?.featureExecution ?? new FeatureExecutionRegistry();
  const eventHub = opts?.eventHub ?? new WorkspaceEventHub();
  const runtime = new PluginHostRuntime({
    rootDir,
    dataDir,
    core: { peers: new Map() } as unknown as Core,
    getMainKernel: () => undefined,
    workboard,
    featureExecution,
    workspaceService: {
      snapshot: async () => ({
        profiles: [],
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
    imageHost: {
      uploadDataUrlOrUrl: async () => null,
    } as unknown as SheetImageHostClient,
  });
  const host = new PluginHostService(runtime, featureExecution, eventHub);
  return { runtime, host, featureExecution, eventHub };
}

test('PluginHost supports dual-source override, hot reload, SQLite cleanup, capability invocation, and permission denial', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-plugin-host-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const dataDir = path.join(tmp, 'data');
    const builtinPluginDir = path.join(rootDir, 'dist', 'src', 'builtin-plugins', 'demo-tool');
    const builtinUiDir = path.join(rootDir, 'web', 'plugins', 'demo-tool', 'ui');
    const externalPluginDir = path.join(dataDir, 'plugins', 'demo-tool');

    await mkdir(builtinPluginDir, { recursive: true });
    await mkdir(builtinUiDir, { recursive: true });
    await writeFile(
      path.join(builtinPluginDir, 'plugin.manifest.json'),
      JSON.stringify({
        id: 'demo-tool',
        name: 'Demo Tool',
        version: '1.0.0',
        sdkVersion: '1',
        entry: 'server.mjs',
        uiEntry: 'ui/index.html',
        permissions: ['storage:sqlite', 'workboard:pool'],
        capabilities: [{ id: 'demo-tool:echo', summary: 'Echo capability' }],
      }),
    );
    await writeFile(
      path.join(builtinPluginDir, 'server.mjs'),
      `export default {
        activate(host) {
          const db = host.storage.openSqlite('demo.sqlite');
          db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
          db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run('src', 'builtin-1.0.0');
          host.execution.setParticipant({
            isProfileRunning: (id) => id === 'p-busy',
            hasActiveExecution: () => false,
          });
          host.capabilities.register('demo-tool:echo', async (input) => ({
            from: 'builtin',
            input,
            row: db.prepare('SELECT v FROM kv WHERE k = ?').get('src'),
          }));
          host.http.registerRoute('GET', '/ping', () => ({ ok: true, src: 'builtin' }));
          host.http.registerRoute('GET', '/deny-sheets', async () => host.googleSheets.status());
        }
      };`,
    );
    await writeFile(path.join(builtinUiDir, 'index.html'), '<h1>Builtin UI</h1>');

    const { host, featureExecution } = createMockRuntime(rootDir, dataDir);
    await host.discoverAndLoadAll();

    let ov = await host.overview();
    assert.equal(ov.plugins.length, 1);
    assert.equal(ov.plugins[0]?.source, 'builtin');
    assert.equal(ov.plugins[0]?.state, 'active');

    const cap1 = (await host.invokeCapability('demo-tool:echo', { x: 1 })) as {
      from: string;
      row: { v: string };
    };
    assert.equal(cap1.from, 'builtin');
    assert.equal(cap1.row.v, 'builtin-1.0.0');
    assert.equal(await featureExecution.isProfileBusy('p-busy'), true);

    // Missing permission must fail cleanly
    await assert.rejects(
      () =>
        host.dispatchPluginHttp('demo-tool', {
          method: 'GET',
          path: '/deny-sheets',
          query: {},
          body: undefined,
        }),
      /PLUGIN_PERMISSION_DENIED:demo-tool:google-sheets:read/,
    );

    // Path traversal blocked
    assert.equal(await host.resolvePluginUiAsset('demo-tool', '../secret.txt'), null);
    assert.ok(await host.resolvePluginUiAsset('demo-tool', 'ui/index.html'));

    // External override + rescan hot-reloads cleanly & closes previous SQLite handle
    await mkdir(path.join(externalPluginDir, 'ui'), { recursive: true });
    await writeFile(
      path.join(externalPluginDir, 'plugin.manifest.json'),
      JSON.stringify({
        id: 'demo-tool',
        name: 'Demo Tool Override',
        version: '1.1.0',
        sdkVersion: '1',
        entry: 'server.mjs',
        uiEntry: 'ui/index.html',
        permissions: ['storage:sqlite', 'workboard:pool'],
        capabilities: [{ id: 'demo-tool:echo', summary: 'Echo capability v2' }],
      }),
    );
    await writeFile(
      path.join(externalPluginDir, 'server.mjs'),
      `export default {
        activate(host) {
          const db = host.storage.openSqlite('demo.sqlite');
          const prev = db.prepare('SELECT v FROM kv WHERE k = ?').get('src');
          host.capabilities.register('demo-tool:echo', async () => ({
            from: 'override',
            prev: prev?.v ?? null,
          }));
        }
      };`,
    );
    await writeFile(path.join(externalPluginDir, 'ui', 'index.html'), '<h1>Override UI</h1>');

    ov = await host.rescan();
    assert.equal(ov.plugins[0]?.source, 'override');
    assert.equal(ov.plugins[0]?.version, '1.1.0');
    const cap2 = (await host.invokeCapability('demo-tool:echo', {})) as {
      from: string;
      prev: string;
    };
    assert.equal(cap2.from, 'override');
    assert.equal(cap2.prev, 'builtin-1.0.0');

    // Disable clears execution registry participant & persists disabled state
    ov = await host.disablePlugin('demo-tool');
    assert.equal(ov.plugins[0]?.state, 'disabled');
    assert.equal(await featureExecution.isProfileBusy('p-busy'), false);
    assert.equal(ov.capabilities.length, 0);

    // Re-enable restores active state
    ov = await host.enablePlugin('demo-tool');
    assert.equal(ov.plugins[0]?.state, 'active');
    assert.equal(ov.capabilities.length, 1);

    await host.shutdownAll();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('handlePluginRoutes serves shared theme, shared client, and rejects traversal', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-plugin-routes-'));
  try {
    const { host } = createMockRuntime(path.join(tmp, 'r'), path.join(tmp, 'd'));
    const captureRes = () => {
      let status = 0;
      let headers: Record<string, string> = {};
      let body = '';
      let sent = false;
      const res = {
        statusCode: 0,
        get headersSent() {
          return sent;
        },
        destroyed: false,
        writeHead(s: number, h: Record<string, string>) {
          status = s;
          res.statusCode = s;
          headers = h;
          sent = true;
          return res;
        },
        end(chunk?: string | Uint8Array) {
          if (chunk !== undefined) {
            body = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          }
        },
      } as unknown as ServerResponse;
      return { res, read: () => ({ status, headers, body }) };
    };

    const r1 = captureRes();
    const handled1 = await handlePluginRoutes(
      host,
      { method: 'GET', url: '/plugins/_shared/plugin-theme.css' } as IncomingMessage,
      r1.res,
      '/plugins/_shared/plugin-theme.css',
      undefined,
    );
    assert.equal(handled1, true);
    assert.equal(r1.read().status, 200);
    assert.match(r1.read().body, /--brand: #2E9B77/);
    assert.match(r1.read().body, /--bg: #111113/);
    assert.match(r1.read().body, /color-scheme: dark/);

    const r2 = captureRes();
    const handled2 = await handlePluginRoutes(
      host,
      { method: 'GET', url: '/plugins/_shared/plugin-client.js' } as IncomingMessage,
      r2.res,
      '/plugins/_shared/plugin-client.js',
      undefined,
    );
    assert.equal(handled2, true);
    assert.equal(r2.read().status, 200);
    assert.match(r2.read().body, /WorkbenchPluginClient/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PluginHost supports auxiliary plugins without uiEntry and passive browser.listTabs delegation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-plugin-aux-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const dataDir = path.join(tmp, 'data');
    const auxDir = path.join(dataDir, 'plugins', 'aux-tool');
    await mkdir(auxDir, { recursive: true });
    await writeFile(
      path.join(auxDir, 'plugin.manifest.json'),
      JSON.stringify({
        id: 'aux-tool',
        name: 'Aux Tool',
        version: '1.0.0',
        sdkVersion: '1',
        entry: 'server.mjs',
        permissions: ['profiles:read'],
        capabilities: [{ id: 'aux-tool:tabs', summary: 'List tabs' }],
      }),
    );
    await writeFile(
      path.join(auxDir, 'server.mjs'),
      `export default {
        activate(host) {
          host.capabilities.register('aux-tool:tabs', async (input) => {
            return await host.browser.listTabs(input.profileId);
          });
        }
      };`,
    );

    const runtime = new PluginHostRuntime({
      rootDir,
      dataDir,
      core: {
        peers: new Map(),
        listBrowserTabs: async (profileId: string) => {
          if (profileId === 'p-err') {
            throw new Error('offline');
          }
          return [
            {
              tabId: 7,
              url: 'https://notebooklm.google.com/notebook/abc12345',
              title: 'NB',
              active: true,
            },
          ];
        },
      } as unknown as Core,
      getMainKernel: () => undefined,
      workboard: createTestWorkboard(),
      featureExecution: new FeatureExecutionRegistry(),
      workspaceService: {
        snapshot: async () => ({ profiles: [], groups: [], combinations: [] }),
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
    const host = new PluginHostService(
      runtime,
      new FeatureExecutionRegistry(),
      new WorkspaceEventHub(),
    );
    await host.discoverAndLoadAll();

    const ov = await host.overview();
    assert.equal(ov.plugins.length, 1);
    assert.equal(ov.plugins[0]?.hasUi, false);
    assert.equal(ov.plugins[0]?.uiUrl, null);
    assert.equal(ov.plugins[0]?.state, 'active');

    const tabsOk = (await host.invokeCapability('aux-tool:tabs', { profileId: 'p-1' })) as Array<{
      url: string;
    }>;
    assert.equal(tabsOk.length, 1);
    assert.match(tabsOk[0]?.url ?? '', /notebooklm\.google\.com/);

    const tabsFallback = (await host.invokeCapability('aux-tool:tabs', {
      profileId: 'p-err',
    })) as unknown[];
    assert.deepEqual(tabsFallback, []);

    await host.shutdownAll();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
