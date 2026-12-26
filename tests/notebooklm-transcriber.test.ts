import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Window } from 'happy-dom';
import type {
  BrowserServiceId,
  BrowserServiceStatus,
  PluginBrowserServiceDriver,
  PluginHostSdk,
  PluginHttpHandler,
  PluginSqliteDatabase,
  PluginSqliteStatement,
} from '../src/shared/plugin-sdk.js';
import notebooklmPlugin from '../plugins/notebooklm-transcriber/server/index.js';
import {
  ColabController,
  parseBridgeControlLine,
  parseBridgeFatalLine,
} from '../plugins/notebooklm-transcriber/server/colab-controller.js';
import {
  COLAB_MEDIA_DOWNLOAD_WORKER_PY,
  buildColabBootstrapBundle,
  buildColabBootstrapCode,
} from '../plugins/notebooklm-transcriber/server/colab-scripts.js';
import { NotebookLmJobRunner } from '../plugins/notebooklm-transcriber/server/job-runner.js';
import { LocalMediaEngine } from '../plugins/notebooklm-transcriber/server/local-media-engine.js';
import { NotebookDriver } from '../plugins/notebooklm-transcriber/server/notebook-driver.js';
import {
  NOTEBOOK_RPC,
  buildBatchExecuteFormBody,
  buildBatchExecuteQuery,
  buildResumableUploadStartHeaders,
  buildTranslationPrompt,
  extractCreatedSourceId,
  extractStreamChatText,
  extractTaggedTranslationResponse,
  extractWrbPayload,
  flattenTranscriptFromHizoJc,
  parsePollNotebookSources,
  stripAntiXssiPrefix,
} from '../plugins/notebooklm-transcriber/server/notebook-protocol.js';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_AUDIO_DURATION_SEC,
  DirectTranscribeCapabilityInputSchema,
  PollDirectStreamCapabilityInputSchema,
  detectMediaProviderFromUrl,
  isAudioTooLongErrorMessage,
  parseTsvRows,
  serializeTsvRows,
} from '../plugins/notebooklm-transcriber/server/types.js';
import { runTaskBatchWithOps } from '../plugins/notebooklm-transcriber/server/session-batch-ops.js';
import { NotebookLmStore } from '../plugins/notebooklm-transcriber/server/store.js';
import {
  NotebookLmSettingsPatchSchema,
  NotebookLmSettingsSchema,
  WorkspaceRowUpsertItemSchema,
  deriveAutoDisplayId,
  extractAutoDisplayIdFromUrl,
  extractPostLookupKey,
  isNotebookLandingUrl,
  isNotebookLmUrl,
  joinTranslatedChunks,
  mapTargetLangToGoogleCode,
  mergeNotebookLmSettings,
  normalizeNotebookIds,
  parseNotebookId,
  sanitizeFileName,
  splitTextForGoogleTranslate,
} from '../plugins/notebooklm-transcriber/server/types.js';
import {
  detectColabBlockingDialog,
  detectColabLoginRequired,
  dismissRunAnywayDialogs,
  isRunButtonRunning,
} from '../plugins/notebooklm-transcriber/browser/_colab-dom.js';
import { assertGooglePageAllowed } from '../plugins/notebooklm-transcriber/browser/_common.js';

function createTestPluginSqlite(dbFile: string): PluginSqliteDatabase {
  const nativeDb = new DatabaseSync(dbFile);
  return {
    exec(sql: string) {
      nativeDb.exec(sql);
    },
    prepare(sql: string): PluginSqliteStatement {
      const stmt = nativeDb.prepare(sql);
      return {
        run(...params: unknown[]) {
          const info = stmt.run(...(params as []));
          return {
            changes: Number(info.changes),
            lastInsertRowid: Number(info.lastInsertRowid),
          };
        },
        get(...params: unknown[]) {
          return stmt.get(...(params as [])) as Record<string, unknown> | undefined;
        },
        all(...params: unknown[]) {
          return stmt.all(...(params as [])) as Array<Record<string, unknown>>;
        },
      };
    },
    close() {
      nativeDb.close();
    },
  };
}

test('notebooklm-transcriber: ID parsing, lookup keys, and zero-default patch merge', () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  assert.equal(parseNotebookId(`https://notebooklm.google.com/notebook/${id}`), id);
  assert.equal(parseNotebookId(id), id);
  assert.equal(parseNotebookId('bad'), null);
  assert.deepEqual(normalizeNotebookIds([id, `https://notebook.google.com/notebook/${id}`]), [id]);

  assert.equal(sanitizeFileName('test<>file name', '.m4a'), 'test__file name.m4a');
  assert.equal(
    extractPostLookupKey('https://www.facebook.com/reel/942202521847225/?mibextid=abc'),
    'fb:942202521847225',
  );
  assert.equal(extractPostLookupKey('https://youtu.be/dQw4w9WgXcQ'), 'yt:dQw4w9WgXcQ');

  const initial = NotebookLmSettingsSchema.parse({
    batchCooldownSeconds: 12,
    targetLang: '简体中文',
  });
  const patch = NotebookLmSettingsPatchSchema.parse({ targetLang: '英文' });
  const merged = mergeNotebookLmSettings(initial, patch);
  assert.equal(merged.batchCooldownSeconds, 12);
  assert.equal(merged.targetLang, '英文');
});

test('notebooklm-transcriber: RPC envelope, transcript flattening, and translation tagging', () => {
  const q = buildBatchExecuteQuery({
    rpcId: NOTEBOOK_RPC.createSource,
    projectId: 'proj1',
    bl: 'bl_v1',
    fsid: '42',
    hl: 'zh-CN',
    reqId: 1001,
  });
  assert.ok(q.includes('rpcids=o4cbdc'));
  const body = buildBatchExecuteFormBody(NOTEBOOK_RPC.pollNotebook, ['proj1'], 'at_token_123');
  assert.ok(body.includes('at=at_token_123'));

  const uuid = 'a1b2c3d4-e5f6-4789-9012-abcdefabcdef';
  const rawEnvelope = `)]}'\n\n120\n[["wrb.fr","o4cbdc","[[[\\"${uuid}\\"]]]",null,null,null,"generic"]]\n`;
  assert.equal(stripAntiXssiPrefix(rawEnvelope).trimStart().startsWith('120'), true);
  const wrb = extractWrbPayload(rawEnvelope, NOTEBOOK_RPC.createSource);
  assert.equal(extractCreatedSourceId(wrb), uuid);

  const sources = parsePollNotebookSources([[[[uuid], 'clip.m4a', null, [0, 2]]]]);
  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.ready, true);
  assert.equal(sources[0]?.failed, false);

  const transcript = flattenTranscriptFromHizoJc([null, null, null, [['第一段'], ['第二段']]]);
  assert.equal(transcript, '第一段\n第二段');

  const headersNoSize = buildResumableUploadStartHeaders({
    authUser: '0',
    fileSizeBytes: 0,
    mimeType: 'audio/mp4',
  });
  assert.equal('X-Goog-Upload-Header-Content-Length' in headersNoSize, false);

  const marker = 'abc123_xyz';
  const prompt = buildTranslationPrompt({
    marker,
    sourceName: 'clip.m4a',
    sourceId: uuid,
    targetLang: '简体中文',
    customPrompt: '逐句翻译',
    transcriptText: 'Hello world',
  });
  assert.ok(prompt.includes(`[NLM:${marker}]`));
  assert.equal(
    extractTaggedTranslationResponse(`说明前缀 [NLM:${marker}]\n你好，世界`, marker),
    '你好，世界',
  );
});

test('notebooklm-transcriber: Colab bootstrap, control parsing, local toolchain, and SQLite store', () => {
  const code = buildColabBootstrapCode('sess1', 'tok_secret_123');
  assert.ok(code.includes('tok_secret_123'));
  assert.ok(code.includes('facebook_notebooklm_bridge.py'));

  const parsedCtrl = parseBridgeControlLine(
    'log line\nNLM_BRIDGE:control {"sessionId":"sess1","bridgeUrl":"https://foo.trycloudflare.com","tunnelType":"cloudflared"}\nmore',
  );
  assert.equal(parsedCtrl?.bridgeUrl, 'https://foo.trycloudflare.com');
  assert.equal(parsedCtrl?.tunnelType, 'cloudflared');

  const fakeHost = {
    log: () => {},
  } as unknown as PluginHostSdk;
  const localEngine = new LocalMediaEngine(fakeHost);
  const toolchain = localEngine.inspectToolchain();
  assert.equal(typeof toolchain.ytDlpAvailable, 'boolean');
  assert.ok(toolchain.tempDir.length > 0);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-test-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    const driver = new NotebookDriver(fakeHost);
    const colab = new ColabController(fakeHost);
    const runner = new NotebookLmJobRunner(fakeHost, store, driver, colab, localEngine);
    assert.equal(runner.hasActiveExecution(), false);
    assert.equal(colab.getState().status, 'idle');

    store.insertJob({
      id: 'nlm_job_1',
      title: 'Test',
      status: 'running',
      downloadEngine: 'auto',
      transcodeMode: 'audio-only',
      enableTranslation: true,
      targetLang: '简体中文',
      totalItems: 2,
      completedItems: 0,
      failedItems: 0,
      writeToSheet: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      results: [],
    });
    store.markStaleRunningJobsStopped();
    assert.equal(store.getJob('nlm_job_1')?.status, 'stopped');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notebooklm-transcriber: multi-Colab nodes, workspace SQLite rows, TSV grid, and concurrent run', async () => {
  const parsedTsv = parseTsvRows(
    'id_1\thttps://drive.google.com/file/d/abc/view\tid_2\t"a\nb"\nid_3\thttps://www.tiktok.com/@u/video/123',
  );
  assert.equal(parsedTsv.length, 2);
  assert.equal(parsedTsv[0]?.[3], 'a\nb');
  const serialized = serializeTsvRows([['=cmd', 'https://fb.watch/xyz', 'orig', '译文']]);
  assert.match(serialized, /^'=cmd\t/);
  assert.equal(detectMediaProviderFromUrl('https://drive.google.com/file/d/123/view'), 'drive');
  assert.equal(detectMediaProviderFromUrl('https://www.tiktok.com/@a/video/1'), 'tiktok');
  assert.equal(detectMediaProviderFromUrl('https://www.instagram.com/reel/abc/'), 'instagram');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-ws-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    store.upsertGoogleAccount('p1', 'one@gmail.com');
    store.upsertGoogleAccount('p2', 'two@gmail.com');
    const accounts = store.listGoogleAccounts();
    assert.equal(accounts.get('p1'), 'one@gmail.com');
    assert.equal(accounts.get('p2'), 'two@gmail.com');

    store.upsertWorkspaceRows([
      {
        rowId: 'r1',
        displayId: 'A1',
        url: 'https://www.tiktok.com/@u/video/111',
        phase: 'pending',
        sortOrder: 1,
      },
      {
        rowId: 'r2',
        displayId: 'A2',
        url: 'https://drive.google.com/file/d/222/view',
        phase: 'pending',
        sortOrder: 2,
      },
    ]);
    assert.equal(store.listWorkspaceRows().length, 2);
    assert.equal(store.listWorkspaceRows()[0]?.provider, 'tiktok');
    assert.equal(store.listWorkspaceRows()[1]?.provider, 'drive');

    const ctrl = new AbortController();
    const events: string[] = [];
    const mockHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.1.0',
      signal: ctrl.signal,
      log: () => {},
      events: { emit: (ev: string) => events.push(ev) },
      profiles: {
        list: async () => [
          {
            id: 'p1',
            displayName: 'B1',
            online: true,
            supportsAgentBrowser: true,
            readyForTasks: true,
          },
          {
            id: 'p2',
            displayName: 'B2',
            online: true,
            supportsAgentBrowser: true,
            readyForTasks: true,
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 4,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], skippedIds: [] }),
        releaseReservation: () => {},
        acquireCarrierSlotAndLaunch: async () => () => {},
        runSoldier: async (_id: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: ctrl.signal });
        },
        createPool: <T>(items: T[]) => {
          const queue = [...items];
          return {
            claimNext: () => queue.shift() ?? null,
            requeue: (item: T) => {
              queue.push(item);
            },
            remaining: () => queue.length,
          };
        },
      },
    } as unknown as PluginHostSdk;

    const colab = new ColabController(mockHost);
    colab.hydrate({
      profileId: 'p1',
      status: 'ready',
      bridgeUrl: 'https://c1.trycloudflare.com',
      bridgeToken: 't1',
      lastHeartbeatAt: new Date().toISOString(),
    });
    colab.hydrate({
      profileId: 'p2',
      status: 'ready',
      bridgeUrl: 'https://c2.trycloudflare.com',
      bridgeToken: 't2',
      lastHeartbeatAt: new Date().toISOString(),
    });
    assert.deepEqual(colab.getReadyProfileIds(), ['p1', 'p2']);

    const usedColabNodes: string[] = [];
    const origUploadNode = colab.uploadMediaViaNode.bind(colab);
    assert.equal(typeof origUploadNode, 'function');
    colab.prepareDownloadViaNode = async (profileId) => {
      usedColabNodes.push(profileId);
      return {
        taskId: `task_${profileId}_${Date.now()}`,
        size: 1024,
        mimeType: 'audio/mp4',
        fileName: 'mock_audio.m4a',
        profileId,
      };
    };
    colab.uploadPreparedViaNode = async (profileId) => ({
      ok: true,
      bytes: 1024,
      mime: 'audio/mp4',
      profileId,
    });
    colab.discardPreparedViaNode = async () => {};

    const createdSourcesByNb = new Map<string, string[]>();
    const fakeDriver = {
      getSourceSummary: async () => ({ totalSources: 0, sourceIds: [], readySources: [] }),
      prepareUploadSession: async (opts: { notebookId: string }) => {
        const sid = `src_${opts.notebookId}_${Math.random().toString(36).slice(2, 6)}`;
        const list = createdSourcesByNb.get(opts.notebookId) ?? [];
        list.push(sid);
        createdSourcesByNb.set(opts.notebookId, list);
        return {
          sourceId: sid,
          uploadUrl: 'https://upload.example.com/u',
          context: {
            atToken: 'at',
            bl: 'bl',
            fsid: '1',
            authUser: '0',
            hl: 'zh-CN',
            sourceCount: list.length,
          },
        };
      },
      pollNotebookSources: async (_pid: string, nbId: string) =>
        (createdSourcesByNb.get(nbId) ?? []).map((sid) => ({
          sourceId: sid,
          title: sid,
          ready: true,
          failed: false,
        })),
      getTranscript: async () => 'Mocked Transcript',
      waitForTranscript: async () => 'Mocked Transcript',
      translateInNotebookChat: async () => '模拟中文翻译',
      deleteSource: async () => {},
    } as unknown as NotebookDriver;

    const fakeLocal = {
      inspectToolchain: () => ({
        ytDlpPath: '',
        ytDlpAvailable: false,
        ffmpegPath: '',
        ffmpegAvailable: false,
        ffprobePath: '',
        tempDir: dir,
      }),
      downloadMediaToTemp: async () => ({
        filePath: path.join(dir, 'fake.m4a'),
        mimeType: 'audio/mp4',
        fileSizeBytes: 512,
        cleanup: () => {},
      }),
      uploadTempFileToNotebook: async () => {},
    } as unknown as LocalMediaEngine;

    const runner = new NotebookLmJobRunner(mockHost, store, fakeDriver, colab, fakeLocal);
    const runRes = await runner.startWorkspaceRun({
      notebookTargets: [
        { profileId: 'p1', notebookId: 'nb_11111111' },
        { profileId: 'p2', notebookId: 'nb_22222222' },
      ],
      enabledColabProfileIds: ['p1', 'p2'],
      enableLocalYtDlp: false,
      enableTranslation: true,
      targetLang: '简体中文',
      autoDeleteSource: false,
    });
    assert.equal(runRes.started, true);
    assert.equal(runRes.totalRows, 2);

    const deadline = Date.now() + 5000;
    while (runner.hasActiveExecution() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(runner.hasActiveExecution(), false);

    const updatedRows = store.listWorkspaceRows();
    assert.equal(updatedRows[0]?.phase, 'done');
    assert.equal(updatedRows[0]?.transcript, 'Mocked Transcript');
    assert.equal(updatedRows[0]?.translation, '模拟中文翻译');
    assert.equal(updatedRows[1]?.phase, 'done');
    assert.ok(usedColabNodes.length === 2);

    store.deleteSucceededWorkspaceRows();
    assert.equal(store.listWorkspaceRows().length, 0);

    await colab.stop('p1');
    assert.deepEqual(colab.getReadyProfileIds(), ['p2']);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notebooklm-transcriber: discovers home and /u/0/notebook tabs passively and parses Colab control/fatal events', async () => {
  assert.equal(isNotebookLmUrl('https://notebook.google.com/'), true);
  assert.equal(isNotebookLmUrl('https://notebook.google.com/notebook/AbCdEf123456'), true);
  assert.equal(isNotebookLmUrl('https://notebooklm.google.com/u/0/notebook/AbCdEf123456'), true);
  assert.equal(isNotebookLmUrl('https://example.com/'), false);
  assert.equal(
    parseNotebookId('https://notebooklm.google.com/u/0/notebook/AbCdEf123456'),
    'AbCdEf123456',
  );
  const bundle = buildColabBootstrapBundle('sess_xyz', 'tok_abc_999');
  assert.ok(bundle.marker.startsWith('NLM_BOOTSTRAP_END_'));
  assert.ok(bundle.code.includes(bundle.marker));
  assert.ok(bundle.code.includes('tok_abc_999'));
  assert.equal(
    parseBridgeFatalLine(
      'noise\nNLM_BRIDGE:fatal {"sessionId":"sess_xyz","error":"LocalTunnel failed: npx missing"}\ntail',
    ),
    'LocalTunnel failed: npx missing',
  );
  const parsedBalanced = parseBridgeControlLine(
    'log\nNLM_BRIDGE:control {"sessionId":"s1","bridgeUrl":"https://demo-1.loca.lt","meta":{"a":1}}\nmore',
  );
  assert.equal(parsedBalanced?.bridgeUrl, 'https://demo-1.loca.lt');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-tabs-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  const routes = new Map<string, PluginHttpHandler>();
  const ctrl = new AbortController();

  const mockHost = {
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '1.1.0',
    signal: ctrl.signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: { emit: () => {} },
    capabilities: { register: () => {} },
    execution: { setParticipant: () => {} },
    http: {
      registerRoute: (method: string, routePath: string, handler: PluginHttpHandler) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    },
    profiles: {
      list: async () => [
        {
          id: 'p-home',
          displayName: '004',
          online: true,
          supportsAgentBrowser: true,
          readyForTasks: true,
        },
        {
          id: 'p-ready',
          displayName: '005',
          online: true,
          supportsAgentBrowser: true,
          readyForTasks: true,
        },
      ],
    },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
    browser: {
      listTabs: async (pid: string) =>
        pid === 'p-home'
          ? [
              {
                tabId: 10,
                windowId: 1,
                title: 'Gemini Notebook',
                url: 'https://notebook.google.com/?utm_source=app_launcher&authuser=0',
                active: true,
              },
            ]
          : [
              {
                tabId: 20,
                windowId: 2,
                title: 'Project Audio - Gemini Notebook',
                url: 'https://notebook.google.com/u/0/notebook/nb_98765432',
                active: true,
              },
            ],
    },
  } as unknown as PluginHostSdk;

  try {
    await notebooklmPlugin.activate(mockHost);
    const getState = routes.get('GET /state');
    assert.ok(getState);
    const state = (await getState({
      method: 'GET',
      path: '/state',
      query: {},
      body: undefined,
    })) as {
      discoveredNotebooks: Array<{
        profileId: string;
        status?: string;
        notebookId: string;
        tabTitle: string;
      }>;
    };
    assert.equal(state.discoveredNotebooks.length, 2);
    assert.equal(state.discoveredNotebooks[0]?.profileId, 'p-ready');
    assert.equal(state.discoveredNotebooks[0]?.status, 'ready');
    assert.equal(state.discoveredNotebooks[0]?.notebookId, 'nb_98765432');
    assert.equal(state.discoveredNotebooks[1]?.profileId, 'p-home');
    assert.equal(state.discoveredNotebooks[1]?.status, 'home');
    assert.equal(state.discoveredNotebooks[1]?.notebookId, '');
  } finally {
    await notebooklmPlugin.deactivate?.();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notebooklm-transcriber: Stage 2 TabWorker concurrency, Scheme A Colab, streamChat parser, service drivers & /runtime + /rows split', async () => {
  // Verify GenerateFreeFormStreamed parser
  const streamPayload = [
    ")]}\'\n",
    '120\n',
    JSON.stringify([
      [
        'wrb.fr',
        null,
        JSON.stringify([[`[{"source_name":"clip1.m4a","zh":"第一条译文"}]`, null, ['conv_1']]]),
      ],
    ]),
    '\n',
  ].join('');
  assert.equal(
    extractStreamChatText(streamPayload),
    '[{"source_name":"clip1.m4a","zh":"第一条译文"}]',
  );

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-stage2-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  const routes = new Map<string, PluginHttpHandler>();
  const drivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
  const reportedStatuses: Array<{
    profileId: string;
    serviceId: BrowserServiceId;
    status: BrowserServiceStatus;
    errorCode?: string;
  }> = [];
  const ensureCalls: Array<{
    workerKey: string;
    url?: string;
    tabId?: number;
    matchUrlPrefixes?: readonly string[];
    preventDiscard?: boolean;
  }> = [];
  const pollCounts = new Map<string, number>();
  const ctrl = new AbortController();

  const mockTabs = [
    {
      tabId: 101,
      windowId: 1,
      url: 'https://notebook.google.com/notebook/nb_alpha_111',
      title: 'Alpha - Gemini Notebook',
      active: false,
    },
    {
      tabId: 102,
      windowId: 1,
      url: 'https://notebook.google.com/notebook/nb_beta_222',
      title: 'Beta - Gemini Notebook',
      active: false,
    },
    {
      tabId: 201,
      windowId: 1,
      url: 'https://colab.research.google.com/notebooks/empty.ipynb',
      title: 'Colab',
      active: false,
    },
  ];

  const workersImpl = {
    isSupported: () => true,
    getActiveWorkers: () => [],
    ensure: async (opts: {
      profileId: string;
      workerKey: string;
      url?: string;
      tabId?: number;
      matchUrlPrefixes?: readonly string[];
      preventDiscard?: boolean;
    }) => {
      ensureCalls.push({
        workerKey: opts.workerKey,
        url: opts.url,
        tabId: opts.tabId,
        matchUrlPrefixes: opts.matchUrlPrefixes,
        preventDiscard: opts.preventDiscard,
      });
      const resolvedTabId =
        opts.tabId ??
        (opts.workerKey.endsWith('--colab') ? 201 : opts.url?.includes('nb_beta_222') ? 102 : 101);
      const tab = mockTabs.find((t) => t.tabId === resolvedTabId) ?? mockTabs[0];
      return {
        profileId: opts.profileId,
        tabId: resolvedTabId,
        windowId: 1,
        url: tab?.url ?? opts.url ?? 'https://notebook.google.com/',
        title: tab?.title ?? 'Tab',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: true,
        created: false,
        call: async (method: string, params?: unknown) =>
          workersImpl.call({
            profileId: opts.profileId,
            tabId: resolvedTabId,
            workerKey: opts.workerKey,
            method,
            params,
          }),
        close: async () => true,
      };
    },
    call: async (opts: {
      profileId: string;
      tabId: number;
      workerKey: string;
      method: string;
      params?: unknown;
    }) => {
      const p = (opts.params ?? {}) as Record<string, unknown>;
      if (opts.workerKey === 'notebooklm-transcriber--colab') {
        if (opts.method === 'bootstrap') {
          return {
            ok: true,
            sessionId: p['sessionId'],
            totalColdStartMs: 120,
            email: 'colab004@gmail.com',
            health: { ok: true, protocol: 'colab-callback-v1' },
          };
        }
        if (opts.method === 'health') {
          return { ok: true, protocol: 'colab-callback-v1' };
        }
        if (opts.method === 'submitJob') {
          return { ok: true, jobId: `job_${String(p['action'])}`, status: 'pending' };
        }
        if (opts.method === 'pollJob') {
          const jid = String(p['jobId'] ?? '');
          const c = (pollCounts.get(jid) ?? 0) + 1;
          pollCounts.set(jid, c);
          if (c < 2) return { ok: true, jobId: jid, status: 'running' };
          if (jid.includes('prepare_download')) {
            return {
              ok: true,
              jobId: jid,
              status: 'done',
              result: {
                ok: true,
                task_id: 'prep_1',
                file_name: 'v.m4a',
                mime_type: 'audio/mp4',
                size: 2048,
              },
            };
          }
          return { ok: true, jobId: jid, status: 'done', result: { ok: true, bytes: 2048 } };
        }
        if (opts.method === 'discardPrepared') return { ok: true, discarded: true };
        if (opts.method === 'shutdown') return { ok: true, accepted: true };
      }

      if (opts.workerKey === 'notebooklm-transcriber--notebook') {
        const nbId = opts.tabId === 102 ? 'nb_beta_222' : 'nb_alpha_111';
        if (opts.method === 'readContext') {
          return {
            ok: true,
            url: `https://notebook.google.com/notebook/${nbId}`,
            title: nbId,
            notebookId: nbId,
            at: 'at_tok',
            bl: 'bl_v1',
            sid: '123',
            authUser: '0',
            hl: 'zh-CN',
            email: 'user004@gmail.com',
            domSourceCount: 0,
          };
        }
        if (opts.method === 'initResumableUpload') {
          return {
            uploadUrl: `https://notebooklm.google.com/upload/_/${nbId}`,
            sourceId: '11111111-1111-1111-1111-111111111111',
            headers: { 'Content-Type': 'audio/mp4' },
          };
        }
        if (opts.method === 'batchExecute') {
          const rpcId = String(p['rpcId']);
          if (rpcId === NOTEBOOK_RPC.pollNotebook) {
            return {
              status: 200,
              ok: true,
              text: `)]}'\n100\n[["wrb.fr","rLM1Ne",${JSON.stringify(
                JSON.stringify([
                  [[['11111111-1111-1111-1111-111111111111'], 'clip1.m4a', null, [0, 2]]],
                ]),
              )}]]`,
            };
          }
          if (rpcId === NOTEBOOK_RPC.getTranscript) {
            return {
              status: 200,
              ok: true,
              text: `)]}'\n100\n[["wrb.fr","hizoJc",${JSON.stringify(
                JSON.stringify([null, null, null, [[`transcript_${nbId}`]]]),
              )}]]`,
            };
          }
          return { status: 200, ok: true, text: `)]}'\n20\n[["wrb.fr","${rpcId}","[]"]]` };
        }
        if (opts.method === 'streamChat') {
          return { status: 200, ok: true, text: streamPayload };
        }
      }
      throw new Error(`Unexpected worker call: ${opts.workerKey}.${opts.method}`);
    },
  };

  const fakeHost = {
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '1.1.0',
    signal: ctrl.signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: { emit: () => {} },
    capabilities: { register: () => {} },
    execution: { setParticipant: () => {} },
    http: {
      registerRoute: (method: string, routePath: string, handler: PluginHttpHandler) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    },
    profiles: {
      list: async () => [
        {
          id: 'p004',
          displayName: '004',
          alias: '',
          browserName: 'Chrome',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          account: { state: 'logged-in', id: '1', name: 'Test', identityType: null },
        },
      ],
    },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
    workboard: {
      tryReserve: async () => {
        throw new Error('SHOULD_NOT_LOCK_PROFILE_IN_TAB_WORKER_MODE');
      },
      releaseReservation: () => {},
    },
    browser: {
      listTabs: async () => mockTabs,
      closeTab: async () => true,
      withSession: async () => {
        throw new Error('SHOULD_NOT_USE_CDP_IN_TAB_WORKER_MODE');
      },
    },
    services: {
      registerDriver: (sid: BrowserServiceId, drv: PluginBrowserServiceDriver) => {
        drivers.set(sid, drv);
      },
      unregisterDriver: (sid: BrowserServiceId) => {
        drivers.delete(sid);
      },
      reportStatus: (input: {
        profileId: string;
        serviceId: BrowserServiceId;
        status: BrowserServiceStatus;
        errorCode?: string;
      }) => {
        reportedStatuses.push(input);
      },
    },
    workers: workersImpl,
  } as unknown as PluginHostSdk;

  try {
    await notebooklmPlugin.activate(fakeHost);

    // 1. Both service drivers registered & matchUrlPrefixes/preventDiscard propagated
    const nlmDriver = drivers.get('notebooklm');
    const colabDriver = drivers.get('colab');
    assert.ok(nlmDriver);
    assert.ok(colabDriver);

    const nlmReady = await nlmDriver.ensureReady({ profileId: 'p004', signal: ctrl.signal });
    assert.equal(nlmReady.ok, true);
    assert.equal(nlmReady.tabId, 101);
    const colabReady = await colabDriver.ensureReady({ profileId: 'p004', signal: ctrl.signal });
    assert.equal(colabReady.ok, true);
    assert.equal(colabReady.tabId, 201);
    assert.ok(
      ensureCalls.some(
        (c) =>
          c.workerKey === 'notebooklm-transcriber--notebook' &&
          c.matchUrlPrefixes?.includes('https://notebook.google.com') &&
          c.preventDiscard === true,
      ),
    );

    // 2. Reconcile handles redirect URL & missing tab
    const recOk = await nlmDriver.reconcile?.({ profileId: 'p004', tabs: mockTabs });
    assert.equal(recOk?.status, 'ready');
    const recClosed = await nlmDriver.reconcile?.({ profileId: 'p004', tabs: [] });
    assert.equal(recClosed?.status, 'error');
    assert.equal(recClosed?.errorCode, 'TAB_CLOSED');

    // 3. Colab Scheme A submitJob + Node pollJob works with ColabController directly
    const colabCtrl = new ColabController(fakeHost);
    await colabCtrl.start({ profileId: 'p004', keepTabAlive: true });
    assert.equal(colabCtrl.getNode('p004')?.tunnelType, 'native-callback');
    const prep = await colabCtrl.prepareDownloadViaNode('p004', {
      mediaUrl: 'facebook.com/reel/2065513264111146',
      transcodeMode: 'audio-only',
    });
    assert.equal(prep.taskId, 'prep_1');
    const up = await colabCtrl.uploadPreparedViaNode('p004', {
      taskId: prep.taskId,
      uploadUrl: 'https://notebooklm.google.com/upload/_/nb_alpha_111',
    });
    assert.equal(up.ok, true);
    assert.equal(colabCtrl.getNode('p004')?.activeUploads, 0);

    // 4. Same-profile concurrent execution across 2 notebooks via TabWorker (no CDP / no KERNEL_PROFILE_BUSY)
    const nbDriver = new NotebookDriver(fakeHost);
    const [txA, txB] = await Promise.all([
      nbDriver.withNotebookSession(
        { profileId: 'p004', notebookId: 'nb_alpha_111', signal: ctrl.signal, purpose: 't1' },
        async (ctxSession) => {
          await nbDriver.prepareUploadSessionInSession(ctxSession, {
            notebookId: 'nb_alpha_111',
            fileName: 'clip1.m4a',
            fileSizeBytes: 2048,
            mimeType: 'audio/mp4',
          });
          const tx = await nbDriver.waitForTranscriptInSession(ctxSession, {
            notebookId: 'nb_alpha_111',
            sourceId: '11111111-1111-1111-1111-111111111111',
            timeoutMs: 10_000,
          });
          const tr = await nbDriver.translateBatchInNotebookChatInSession(ctxSession, {
            notebookId: 'nb_alpha_111',
            items: [
              {
                rowId: 'r1',
                sourceId: '11111111-1111-1111-1111-111111111111',
                sourceName: 'clip1.m4a',
                transcriptText: tx,
              },
            ],
            targetLang: '简体中文',
            customPrompt: '',
          });
          return { tx, tr: tr.translations.get('r1') };
        },
      ),
      nbDriver.withNotebookSession(
        { profileId: 'p004', notebookId: 'nb_beta_222', signal: ctrl.signal, purpose: 't2' },
        async (ctxSession) => {
          return nbDriver.waitForTranscriptInSession(ctxSession, {
            notebookId: 'nb_beta_222',
            sourceId: '11111111-1111-1111-1111-111111111111',
            timeoutMs: 10_000,
          });
        },
      ),
    ]);
    assert.equal(txA.tx, 'transcript_nb_alpha_111');
    assert.equal(txA.tr, '第一条译文');
    assert.equal(txB, 'transcript_nb_beta_222');

    // 5. /runtime & /rows split routes
    const upsert = routes.get('POST /rows/upsert');
    const getRuntime = routes.get('GET /runtime');
    const getRows = routes.get('GET /rows');
    assert.ok(upsert && getRuntime && getRows);
    await upsert({
      method: 'POST',
      path: '/rows/upsert',
      query: {},
      body: {
        rows: [
          { rowId: 'r1', url: 'https://www.tiktok.com/@u/video/1', sortOrder: 1 },
          { rowId: 'r2', url: 'https://www.tiktok.com/@u/video/2', sortOrder: 2 },
          { rowId: 'r3', url: 'https://www.tiktok.com/@u/video/3', sortOrder: 3 },
        ],
      },
    });
    const runtimeRes = (await getRuntime({
      method: 'GET',
      path: '/runtime',
      query: {},
      body: undefined,
    })) as Record<string, unknown>;
    assert.equal('workspaceRows' in runtimeRes, false);
    assert.ok(Array.isArray(runtimeRes['logs']));
    assert.deepEqual(runtimeRes['rowStats'], { total: 3, succeeded: 0, failed: 0 });

    const pageRes = (await getRows({
      method: 'GET',
      path: '/rows',
      query: { offset: '1', limit: '2' },
      body: undefined,
    })) as { rows: Array<{ rowId: string }>; total: number; offset: number; limit: number };
    assert.equal(pageRes.total, 3);
    assert.equal(pageRes.offset, 1);
    assert.equal(pageRes.limit, 2);
    assert.deepEqual(
      pageRes.rows.map((r) => r.rowId),
      ['r2', 'r3'],
    );
    assert.ok(reportedStatuses.some((s) => s.serviceId === 'colab' && s.status === 'ready'));

    // 6. Idempotent retry once on transient EMPTY_INVOKE_RESULT for health, submitJob & pollJob
    let transientHealthFail = true;
    let transientSubmitFail = true;
    let transientPollFail = true;
    const retryCtrl = new ColabController({
      ...fakeHost,
      workers: {
        ...workersImpl,
        call: async (opts: Parameters<typeof workersImpl.call>[0]) => {
          if (opts.method === 'health' && transientHealthFail) {
            transientHealthFail = false;
            throw new Error('EMPTY_INVOKE_RESULT');
          }
          if (opts.method === 'submitJob' && transientSubmitFail) {
            transientSubmitFail = false;
            throw new Error('EMPTY_INVOKE_RESULT');
          }
          if (opts.method === 'pollJob' && transientPollFail) {
            transientPollFail = false;
            throw new Error('EMPTY_INVOKE_RESULT');
          }
          return workersImpl.call(opts);
        },
      },
    } as unknown as PluginHostSdk);
    await retryCtrl.start({ profileId: 'p004', keepTabAlive: true });
    const recoveredHealth = await retryCtrl.checkHealth('p004');
    assert.equal(recoveredHealth.healthy, true);
    assert.equal(transientHealthFail, false);
    const recoveredPrep = await retryCtrl.prepareDownloadViaNode('p004', {
      mediaUrl: 'facebook.com/reel/2065513264111146',
      transcodeMode: 'audio-only',
    });
    assert.equal(recoveredPrep.taskId, 'prep_1');
    assert.equal(transientSubmitFail, false);
    assert.equal(transientPollFail, false);
    // Double EMPTY_INVOKE_RESULT still surfaces error cleanly
    const alwaysEmptyCtrl = new ColabController({
      ...fakeHost,
      workers: {
        ...workersImpl,
        call: async (opts: Parameters<typeof workersImpl.call>[0]) => {
          if (opts.method === 'health') throw new Error('EMPTY_INVOKE_RESULT');
          return workersImpl.call(opts);
        },
      },
    } as unknown as PluginHostSdk);
    await alwaysEmptyCtrl.start({ profileId: 'p004', keepTabAlive: true });
    const failedHealth = await alwaysEmptyCtrl.checkHealth('p004');
    assert.equal(failedHealth.healthy, false);
    assert.ok(String(failedHealth.detail['error'] ?? '').includes('EMPTY_INVOKE_RESULT'));
  } finally {
    await notebooklmPlugin.deactivate?.();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notebooklm-transcriber: landing URLs, reconcile never fakes green, and Shadow DOM Colab login detection fails fast', async () => {
  assert.equal(isNotebookLandingUrl('https://notebook.google.com/trynow'), true);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/trynow?hl=zh-CN'), true);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/u/0/welcome'), true);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/about'), true);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/promo'), true);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/'), false);
  assert.equal(isNotebookLandingUrl('https://notebooklm.google.com/notebook/AbCdEf123456'), false);

  // 1. Server driver reconcile must never return ready on unverified cache or /trynow
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-auth-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  const drivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
  const ctrl = new AbortController();
  const mockHost = {
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '1.1.0',
    signal: ctrl.signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: { emit: () => {} },
    capabilities: { register: () => {} },
    execution: { setParticipant: () => {} },
    http: { registerRoute: () => {} },
    profiles: { list: async () => [] },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
    browser: {
      listTabs: async () => [
        {
          tabId: 501,
          windowId: 1,
          url: 'https://notebook.google.com/trynow',
          title: 'NotebookLM',
          active: true,
        },
      ],
      closeTab: async () => true,
    },
    services: {
      registerDriver: (sid: BrowserServiceId, drv: PluginBrowserServiceDriver) => {
        drivers.set(sid, drv);
      },
      unregisterDriver: (sid: BrowserServiceId) => {
        drivers.delete(sid);
      },
      reportStatus: () => {},
    },
    workers: {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async () => ({
        profileId: 'p12',
        tabId: 501,
        windowId: 1,
        url: 'https://notebook.google.com/trynow',
        title: 'NotebookLM',
        workerKey: 'notebooklm-transcriber--notebook',
        workerVersion: '1.0.0',
        reused: true,
        created: false,
        call: async () => {
          throw new Error('should fail immediately on /trynow');
        },
        close: async () => true,
      }),
      call: async () => ({}),
    },
  } as unknown as PluginHostSdk;

  try {
    await notebooklmPlugin.activate(mockHost);
    const nlmDriver = drivers.get('notebooklm');
    assert.ok(nlmDriver);

    // Unverified notebook tab must NOT reconcile as ready
    const unverifiedRec = await nlmDriver.reconcile?.({
      profileId: 'p12',
      tabs: [
        {
          tabId: 502,
          windowId: 1,
          url: 'https://notebooklm.google.com/notebook/nb_unverified_1',
          title: 'NB',
          active: true,
        },
      ],
    });
    assert.equal(unverifiedRec?.status, 'error');

    // /trynow ensureReady -> LOGIN_REQUIRED, and subsequent reconcile stays LOGIN_REQUIRED
    const trynowReady = await nlmDriver.ensureReady({ profileId: 'p12', signal: ctrl.signal });
    assert.equal(trynowReady.ok, false);
    assert.equal(trynowReady.errorCode, 'LOGIN_REQUIRED');
    const trynowRec = await nlmDriver.reconcile?.({
      profileId: 'p12',
      tabs: [
        {
          tabId: 501,
          windowId: 1,
          url: 'https://notebook.google.com/trynow',
          title: 'NotebookLM',
          active: true,
        },
      ],
    });
    assert.equal(trynowRec?.status, 'error');
    assert.equal(trynowRec?.errorCode, 'LOGIN_REQUIRED');
  } finally {
    await notebooklmPlugin.deactivate?.();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Browser workers: NotebookLM /trynow & Colab Shadow DOM login detection
  const win = new Window({ url: 'https://notebook.google.com/trynow' });
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, val: unknown): void => {
    savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, val);
  };
  setGlobal('window', win);
  setGlobal('document', win.document);
  setGlobal('Element', win.Element);
  setGlobal('HTMLElement', win.HTMLElement);
  setGlobal('HTMLInputElement', win.HTMLInputElement);
  setGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement);
  setGlobal('ShadowRoot', win.ShadowRoot);
  setGlobal('getComputedStyle', win.getComputedStyle.bind(win));

  try {
    await import('../plugins/notebooklm-transcriber/browser/notebook.js');
    await import('../plugins/notebooklm-transcriber/browser/colab.js');
    const workers = Reflect.get(win, '__WB_WORKERS__') as Record<
      string,
      { call: (m: string, p?: unknown) => Promise<unknown> }
    >;
    const nbWorker = workers['notebooklm-transcriber--notebook'];
    const colabWorker = workers['notebooklm-transcriber--colab'];
    assert.ok(nbWorker && colabWorker);

    // NotebookLM /trynow throws LOGIN_REQUIRED immediately
    await assert.rejects(
      () => nbWorker.call('readContext', { waitForTokenMs: 12_000 }),
      /LOGIN_REQUIRED/,
    );
    await assert.rejects(
      () => nbWorker.call('openOrCreateNotebook', { timeoutMs: 25_000 }),
      /LOGIN_REQUIRED/,
    );

    // NotebookLM home with ServiceLogin link and no email throws LOGIN_REQUIRED immediately
    win.happyDOM.setURL('https://notebooklm.google.com/');
    win.document.body.innerHTML =
      '<header><a class="gb_Ua" href="https://accounts.google.com/ServiceLogin">登录</a></header>';
    assert.throws(() => assertGooglePageAllowed('NotebookLM', 'notebook'), /LOGIN_REQUIRED/);

    // Colab anonymous scratchpad with Shadow DOM <colab-header> login link throws LOGIN_REQUIRED fast
    win.happyDOM.setURL('https://colab.research.google.com/notebooks/empty.ipynb');
    win.document.body.innerHTML = '<colab-header id="hdr"></colab-header>';
    const hdr = win.document.getElementById('hdr');
    const hdrShadow = hdr?.attachShadow({ mode: 'open' });
    if (hdrShadow) {
      hdrShadow.innerHTML = '<a href="https://accounts.google.com/ServiceLogin">登录</a>';
    }
    const t0 = Date.now();
    await assert.rejects(
      () =>
        colabWorker.call('bootstrap', {
          sessionId: 's1',
          bridgeToken: 't1',
          code: 'print(1)',
          readyTimeoutMs: 90_000,
        }),
      /LOGIN_REQUIRED/,
    );
    assert.ok(Date.now() - t0 < 2000);

    // Colab Monaco + Run button rendered anonymously, clicking Run opens Shadow DOM login dialog
    win.document.body.innerHTML = `
      <colab-run-button id="run-host"></colab-run-button>
      <div class="monaco-editor"><textarea></textarea></div>
      <mwc-dialog id="auth-dlg"></mwc-dialog>
    `;
    const runHost = win.document.getElementById('run-host');
    const runShadow = runHost?.attachShadow({ mode: 'open' });
    const runInnerBtn = win.document.createElement('button');
    runInnerBtn.textContent = 'Run';
    runShadow?.appendChild(runInnerBtn);
    const authDlg = win.document.getElementById('auth-dlg');
    const authShadow = authDlg?.attachShadow({ mode: 'open' });
    let fakeCode = '';
    Reflect.set(win, 'monaco', {
      editor: {
        getModels: () => [
          {
            getLanguageId: () => 'python',
            setValue: (v: string) => {
              fakeCode = v;
            },
            getValue: () => fakeCode,
          },
        ],
      },
    });
    runInnerBtn.addEventListener('click', () => {
      authDlg?.setAttribute('open', '');
      if (authShadow)
        authShadow.innerHTML = '<div>登录即可运行此笔记本 (You must be signed in)</div>';
    });
    const t1 = Date.now();
    await assert.rejects(
      () =>
        colabWorker.call('bootstrap', {
          sessionId: 's2',
          bridgeToken: 't2',
          code: 'print(1)',
          readyTimeoutMs: 90_000,
        }),
      /LOGIN_REQUIRED/,
    );
    assert.ok(Date.now() - t1 < 3000);

    // Logged-in Colab header avatar in Shadow DOM must NOT false-trigger LOGIN_REQUIRED
    win.document.body.innerHTML = '<colab-header id="hdr-ok"></colab-header>';
    const hdrOk = win.document.getElementById('hdr-ok');
    const hdrOkShadow = hdrOk?.attachShadow({ mode: 'open' });
    if (hdrOkShadow) {
      hdrOkShadow.innerHTML = '<a aria-label="Google 账号: user004@gmail.com"></a>';
    }
    assert.doesNotThrow(() => detectColabLoginRequired());

    // dismissRunAnywayDialogs strictly clicks Run anyway / 仍然运行 / 仍要运行, never Continue / 继续
    let clickedLabels: string[] = [];
    win.document.body.innerHTML = `
      <mwc-dialog open>
        <button id="b1">继续</button>
        <button id="b2">Continue</button>
        <button id="b3">仍然运行</button>
      </mwc-dialog>
    `;
    for (const id of ['b1', 'b2', 'b3']) {
      const btn = win.document.getElementById(id);
      btn?.addEventListener('click', () => clickedLabels.push(btn.textContent ?? ''));
    }
    dismissRunAnywayDialogs();
    assert.deepEqual(clickedLabels, ['仍然运行']);

    // isRunButtonRunning detects interrupt/stop/executing/running states on button & host
    win.document.body.innerHTML =
      '<colab-run-button id="rh-run" status="executing"><button id="rb-idle">Run</button><button id="rb-stop" aria-label="Interrupt execution">Stop</button></colab-run-button>';
    const rbStop = win.document.getElementById('rb-stop') as unknown as HTMLElement | null;
    const rbIdle = win.document.getElementById('rb-idle') as unknown as HTMLElement | null;
    assert.ok(rbStop && rbIdle);
    assert.equal(isRunButtonRunning(rbStop), true);
    assert.equal(isRunButtonRunning(rbIdle), true); // host has status="executing"
    win.document.body.innerHTML =
      '<colab-run-button><button id="rb-clean">Run</button></colab-run-button>';
    const rbClean = win.document.getElementById('rb-clean') as unknown as HTMLElement | null;
    assert.ok(rbClean);
    assert.equal(isRunButtonRunning(rbClean), false);

    // detectColabBlockingDialog detects captcha -> VERIFICATION_REQUIRED and session limit -> QUOTA_FULL
    win.document.body.innerHTML = '<mwc-dialog open id="cap-dlg"></mwc-dialog>';
    const capShadow = win.document.getElementById('cap-dlg')?.attachShadow({ mode: 'open' });
    if (capShadow) capShadow.innerHTML = '<div>Please verify you are human (reCAPTCHA)</div>';
    assert.equal(detectColabBlockingDialog()?.code, 'VERIFICATION_REQUIRED');

    win.document.body.innerHTML =
      '<md-dialog open>Too many sessions: manage sessions first</md-dialog>';
    assert.equal(detectColabBlockingDialog()?.code, 'QUOTA_FULL');
  } finally {
    for (const [k, v] of savedGlobals.entries()) {
      Reflect.set(globalThis, k, v);
    }
    win.close();
  }

  // 3. ColabController.reconcileProfileTabs('p1', ...) must not clear ready 'p2' node
  const colabMulti = new ColabController({
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '1.1.0',
    signal: new AbortController().signal,
    log: () => {},
  } as unknown as PluginHostSdk);
  colabMulti.hydrate({
    profileId: 'p1',
    status: 'ready',
    tabId: 101,
    bridgeUrl: 'native-callback://colab/s1',
    bridgeToken: 't1',
  });
  colabMulti.hydrate({
    profileId: 'p2',
    status: 'ready',
    tabId: 202,
    bridgeUrl: 'native-callback://colab/s2',
    bridgeToken: 't2',
  });
  colabMulti.reconcileProfileTabs('p1', new Set([999]));
  assert.equal(colabMulti.getNode('p1')?.status, 'stopped');
  assert.equal(colabMulti.getNode('p2')?.status, 'ready');
  assert.equal(colabMulti.getNode('p2')?.tabId, 202);
});

test('notebooklm-transcriber: translateProvider, legacy importBatchSize compatibility, displayId 300, chunking & Auto-ID', () => {
  // 1. Legacy importBatchSize in saved SQLite JSON must not crash or reset settings
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-legacy-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    db.prepare('INSERT INTO nlm_settings (key, json_value, updated_at_ms) VALUES (?, ?, ?)').run(
      'default',
      JSON.stringify({ importBatchSize: 10, targetLang: '繁体中文', batchCooldownSeconds: 9 }),
      Date.now(),
    );
    const loaded = store.getSettings();
    assert.equal(loaded.targetLang, '繁体中文');
    assert.equal(loaded.batchCooldownSeconds, 9);
    assert.equal(loaded.translateProvider, 'notebooklm');
    assert.equal('importBatchSize' in loaded, false);

    const updated = store.updateSettings(
      NotebookLmSettingsPatchSchema.parse({ translateProvider: 'google' }),
    );
    assert.equal(updated.translateProvider, 'google');
    assert.equal(updated.targetLang, '繁体中文');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. displayId max length raised to 300
  const id300 = 'x'.repeat(300);
  const id301 = 'x'.repeat(301);
  assert.equal(
    WorkspaceRowUpsertItemSchema.safeParse({ rowId: 'r1', displayId: id300 }).success,
    true,
  );
  assert.equal(
    WorkspaceRowUpsertItemSchema.safeParse({ rowId: 'r1', displayId: id301 }).success,
    false,
  );

  // 3. Language mapping & <=3800-char paragraph/line-preserving chunking
  assert.equal(mapTargetLangToGoogleCode('简体中文'), 'zh-CN');
  assert.equal(mapTargetLangToGoogleCode('繁体中文'), 'zh-TW');
  assert.equal(mapTargetLangToGoogleCode('English'), 'en');
  assert.equal(mapTargetLangToGoogleCode('ja'), 'ja');

  const p1 = 'A'.repeat(2100);
  const p2 = 'B'.repeat(2100);
  const p3 = 'C'.repeat(1200);
  const fullText = `${p1}\n\n${p2}\n${p3}`;
  const { chunks, joiners } = splitTextForGoogleTranslate(fullText, 3800);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((c) => c.length <= 3800));
  assert.equal(joinTranslatedChunks(chunks, joiners), fullText);

  // 4. Auto-ID derivation for Drive files & social links
  assert.equal(
    deriveAutoDisplayId({
      url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view',
      fileName: 'My Keynote Speech 2026.mp4',
    }),
    'My Keynote Speech 2026',
  );
  assert.equal(
    deriveAutoDisplayId({
      url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view',
      fileName: 'drive_1AbCdEfGhIjKlMnOpQr.mp4',
    }),
    '1AbCdEfGhIjKlMnOpQr',
  );
  assert.equal(
    deriveAutoDisplayId({
      url: 'https://www.facebook.com/reel/942202521847225/',
      videoId: 'ytdlp_942202521847225',
    }),
    'ytdlp_942202521847225',
  );
  assert.equal(
    extractAutoDisplayIdFromUrl('https://www.instagram.com/reel/C8abcXYZ123/'),
    'C8abcXYZ123',
  );
  assert.equal(
    extractAutoDisplayIdFromUrl('https://www.tiktok.com/@user/video/7701685101532335368'),
    '7701685101532335368',
  );
});

test('notebooklm-transcriber: AUDIO_TOO_LONG skipped status, duration/size schema defaults, and strict downloadEngine=colab no local yt-dlp fallback', async () => {
  const parsedCap = DirectTranscribeCapabilityInputSchema.parse({
    items: [{ postUrl: 'https://www.facebook.com/reel/123456/' }],
    downloadEngine: 'colab',
    enableTranslation: false,
    maxAudioDurationSec: 600,
    maxAudioBytes: 15 * 1024 * 1024,
  });
  assert.equal(parsedCap.downloadEngine, 'colab');
  assert.equal(parsedCap.enableTranslation, false);
  assert.equal(parsedCap.maxAudioDurationSec, 600);
  assert.equal(parsedCap.maxAudioBytes, 15 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_AUDIO_DURATION_SEC, 900);
  assert.equal(DEFAULT_MAX_AUDIO_BYTES, 30 * 1024 * 1024);

  assert.equal(isAudioTooLongErrorMessage('AUDIO_TOO_LONG: 视频时长 5400s 超过上限 900s'), true);
  assert.equal(isAudioTooLongErrorMessage('NETWORK_ERROR: timeout'), false);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-guard-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    const fakeHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.0.0',
      signal: new AbortController().signal,
      log: () => {},
      events: { emit: () => {} },
      profiles: {
        list: async () => [
          {
            id: 'p-004',
            displayName: '004',
            alias: '004',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            supportsTabWorkers: true,
            account: { state: 'logged-in', id: '1', name: '004', identityType: null },
          },
        ],
      },
      services: {
        getReadyProfileIds: async () => [],
      },
      workboard: {
        getBrowserConcurrency: () => 2,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
        releaseReservation: () => {},
      },
    } as unknown as PluginHostSdk;

    const driver = new NotebookDriver(fakeHost);
    const nbId = '12345678-1234-1234-1234-123456789abc';
    let forwardedDuration: number | undefined;
    let forwardedBytes: number | undefined;
    let forwardedEnableLocal: boolean | undefined;

    const batchOut = await runTaskBatchWithOps({
      host: fakeHost,
      store,
      driver,
      uploadMedia: async (p) => {
        forwardedDuration = p.maxAudioDurationSec;
        forwardedBytes = p.maxAudioBytes;
        forwardedEnableLocal = p.enableLocalYtDlp;
        throw Error('AUDIO_TOO_LONG: 视频时长 5400s 超过上限 900s');
      },
      profileId: 'p-004',
      sessionNotebookId: nbId,
      sessionOps: {
        getSourceSummary: async () => ({ totalSources: 0, sourceIds: [] }),
        pollSources: async () => [],
        prepareUploadSession: async () => {
          throw Error('NOT_CALLED');
        },
        waitForTranscript: async () => '',
        getTranscript: async () => '',
        translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
        deleteSource: async () => {},
      },
      items: [
        {
          postUrl: 'https://www.youtube.com/watch?v=longlive90m',
          videoUrl: 'https://www.youtube.com/watch?v=longlive90m',
          authorName: 'Test',
          fileName: 'longlive90m.m4a',
          notebookId: nbId,
        },
      ],
      downloadEngine: 'colab',
      transcodeMode: 'audio-only',
      enableTranslation: false,
      targetLang: 'zh-CN',
      autoDeleteSource: true,
      sourcePollTimeoutMs: 10_000,
      maxSourcesPerNotebook: 45,
      maxAudioDurationSec: 900,
      maxAudioBytes: 30 * 1024 * 1024,
      enableLocalYtDlp: false,
      customPrompt: '',
      writeToSheet: false,
      signal: new AbortController().signal,
    });

    assert.equal(forwardedDuration, 900);
    assert.equal(forwardedBytes, 30 * 1024 * 1024);
    assert.equal(forwardedEnableLocal, false);
    assert.equal(batchOut.gateError, undefined);
    assert.equal(batchOut.results.length, 1);
    assert.equal(batchOut.results[0]?.status, 'skipped');
    assert.ok(batchOut.results[0]?.error?.includes('AUDIO_TOO_LONG'));

    // Also verify Colab-only downloadEngine NEVER invokes localMedia.downloadMediaToTemp
    let localYtDlpCalls = 0;
    const localEngine = new LocalMediaEngine(fakeHost);
    localEngine.downloadMediaToTemp = async () => {
      localYtDlpCalls += 1;
      throw Error('LOCAL_YTDLP_MUST_NOT_BE_CALLED');
    };
    driver.withNotebookSession = async (_opts, fn) =>
      fn({
        profileId: 'p-004',
        notebookId: nbId,
        context: {
          notebookId: nbId,
          authUser: '0',
          at: 'at',
          bl: 'bl',
          fsid: 'fsid',
          hl: 'zh-CN',
          pageUrl: `https://notebooklm.google.com/notebook/${nbId}`,
        },
        fetchInPage: async () => ({ ok: true, status: 200, text: '' }),
        uploadBytesInPage: async () => ({ ok: true, status: 200, text: '' }),
      } as unknown as Parameters<typeof fn>[0]);
    driver.getSourceSummaryInSession = async () => ({ totalSources: 0, sourceIds: [] });
    const colab = new ColabController(fakeHost);
    const runner = new NotebookLmJobRunner(fakeHost, store, driver, colab, localEngine);
    const directRes = await runner.runDirectTranscribeBatch({
      items: [{ postUrl: 'https://www.facebook.com/reel/999/' }],
      profileId: 'p-004',
      notebookUrl: `https://notebooklm.google.com/notebook/${nbId}`,
      downloadEngine: 'colab',
      enableTranslation: false,
      targetLang: 'zh-CN',
      maxAudioDurationSec: 900,
    });
    assert.equal(localYtDlpCalls, 0);
    assert.equal(directRes.length, 1);
    assert.equal(directRes[0]?.status, 'failed');
    assert.match(directRes[0]?.error ?? '', /colab/i);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notebooklm-transcriber M3: Colab/local MP3 16kHz 64k standardization + single-reservation poll-direct-stream', async () => {
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('COLAB_SCRIPT_VERSION = "2.0.2"'));
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('"libmp3lame"'));
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('"16000"'));
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('"64k"'));
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('"media_compact.mp3"'));
  assert.ok(COLAB_MEDIA_DOWNLOAD_WORKER_PY.includes('"preferredcodec": "mp3"'));

  const parsedInput = DirectTranscribeCapabilityInputSchema.parse({
    items: [
      { postUrl: 'https://www.youtube.com/watch?v=vid_1' },
      { postUrl: 'https://www.youtube.com/watch?v=vid_2' },
    ],
    streamBatchId: 'stream_m3_01',
  });
  assert.equal(parsedInput.streamBatchId, 'stream_m3_01');
  const parsedPoll = PollDirectStreamCapabilityInputSchema.parse({
    streamBatchId: 'stream_m3_01',
  });
  assert.equal(parsedPoll.afterSeq, 0);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-stream-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    const nbId = '77889900-1122-3344-5566-778899001122';
    const emitted: string[] = [];
    const reserveCalls: string[][] = [];
    const releaseCalls: string[][] = [];
    let pollAfterCreate: ReturnType<NotebookLmJobRunner['pollDirectStream']> | null = null;

    const fakeHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      events: {
        emit: (name: string) => {
          emitted.push(name);
        },
      },
      profiles: {
        list: async () => [
          {
            id: 'p-stream',
            name: 'P-Stream',
            online: true,
            readyForTasks: true,
            supportsTabWorkers: false,
            supportsAgentBrowser: true,
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => {
          reserveCalls.push([...ids]);
          return { reservedIds: [...ids] };
        },
        releaseReservation: (ids: readonly string[]) => {
          releaseCalls.push([...ids]);
        },
        getBrowserConcurrency: () => 1,
      },
    } as unknown as PluginHostSdk;

    const driver = new NotebookDriver(fakeHost);
    let sourceSeq = 0;
    const createdIds: string[] = [];
    let runnerRef: NotebookLmJobRunner | null = null;
    driver.withNotebookSession = async (_opts, fn) =>
      fn({
        profileId: 'p-stream',
        notebookId: nbId,
        context: {
          notebookId: nbId,
          authUser: '0',
          at: 'at',
          bl: 'bl',
          fsid: 'fsid',
          hl: 'zh-CN',
          pageUrl: `https://notebooklm.google.com/notebook/${nbId}`,
        },
        fetchInPage: async () => ({ ok: true, status: 200, text: '' }),
        uploadBytesInPage: async () => ({ ok: true, status: 200, text: '' }),
      } as unknown as Parameters<typeof fn>[0]);
    driver.getSourceSummaryInSession = async () => ({ totalSources: 0, sourceIds: [] });
    driver.addYoutubeSourceInSession = async (_sess, params) => {
      sourceSeq += 1;
      const sourceId = `src_${sourceSeq}_${params.youtubeUrl.slice(-5)}`;
      createdIds.push(sourceId);
      return { sourceId };
    };
    driver.pollNotebookSourcesInSession = async () =>
      createdIds.map((id) => ({ sourceId: id, ready: true, failed: false, title: id }));
    driver.waitForTranscriptInSession = async (_sess, p) => {
      const tx = `Transcript for ${p.sourceId}`;
      if (sourceSeq === 1 && runnerRef) {
        pollAfterCreate = runnerRef.pollDirectStream('stream_m3_01', 0);
      }
      return tx;
    };
    driver.getTranscriptInSession = async (_sess, _nb, id) => {
      const tx = `Transcript for ${id}`;
      // On first source completion, stream queue should not yet contain item 2
      if (sourceSeq === 1 && runnerRef) {
        pollAfterCreate = runnerRef.pollDirectStream('stream_m3_01', 0);
      }
      return tx;
    };
    driver.deleteSourceInSession = async () => {};

    const colab = new ColabController(fakeHost);
    const localEngine = new LocalMediaEngine(fakeHost);
    const runner = new NotebookLmJobRunner(fakeHost, store, driver, colab, localEngine);
    runnerRef = runner;

    const results = await runner.runDirectTranscribeBatch({
      items: [
        { postUrl: 'https://www.youtube.com/watch?v=aaaa1111111' },
        { postUrl: 'https://www.youtube.com/watch?v=bbbb2222222' },
      ],
      profileId: 'p-stream',
      notebookUrl: `https://notebooklm.google.com/notebook/${nbId}`,
      enableTranslation: false,
      targetLang: 'zh-CN',
      streamBatchId: 'stream_m3_01',
    });

    assert.equal(reserveCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(results.length, 2);
    assert.ok(results[0]?.transcript.includes('src_1_11111'));
    assert.ok(results[1]?.transcript.includes('src_2_22222'));
    assert.ok(pollAfterCreate !== null);
    assert.ok(emitted.filter((e) => e === 'notebooklm-transcriber:direct-item').length >= 3);

    const finalPoll = runner.pollDirectStream('stream_m3_01', 0);
    assert.equal(finalPoll.found, true);
    assert.equal(finalPoll.done, true);
    assert.equal(finalPoll.nextSeq, 2);
    assert.equal(finalPoll.items.length, 2);

    const deltaPoll = runner.pollDirectStream('stream_m3_01', 1);
    assert.equal(deltaPoll.items.length, 1);
    assert.equal(deltaPoll.items[0]?.itemIndex, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Breakthrough 2: runTaskBatchWithOps uses .mp3 extension and concurrent workers stream onItemResult', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-conc-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  try {
    const store = new NotebookLmStore(db);
    const nbId = '77889900-1122-3344-5566-778899001122';
    const fakeHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      events: { emit: () => {} },
    } as unknown as PluginHostSdk;

    let inFlight = 0;
    let peakInFlight = 0;
    const uploadedNames: string[] = [];
    const streamedEvents: Array<{ idx: number; transcript: string }> = [];

    const out = await runTaskBatchWithOps({
      host: fakeHost,
      store,
      driver: {} as unknown as NotebookDriver,
      uploadMedia: async (p) => {
        uploadedNames.push(p.fileName);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, p.itemLabel === 'c_0' ? 40 : 10));
        inFlight -= 1;
        return { sourceId: `src_${p.itemLabel}`, engineUsed: 'colab', backendLabel: 'Colab' };
      },
      profileId: 'p1',
      sessionNotebookId: nbId,
      sessionOps: {
        getSourceSummary: async () => ({ totalSources: 0, sourceIds: [] }),
        pollSources: async () => [],
        prepareUploadSession: async () => {
          throw Error('unused');
        },
        waitForTranscript: async ({ sourceId }) => `TX_${sourceId}`,
        getTranscript: async () => '',
        translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
        deleteSource: async () => {},
      },
      items: [
        {
          id: 'c_0',
          postUrl: 'https://www.facebook.com/reel/100',
          videoUrl: 'https://www.facebook.com/reel/100',
          authorName: 'A',
          fileName: 'vid_0',
          notebookId: nbId,
        },
        {
          id: 'c_1',
          postUrl: 'https://www.facebook.com/reel/101',
          videoUrl: 'https://www.facebook.com/reel/101',
          authorName: 'A',
          fileName: 'vid_1',
          notebookId: nbId,
        },
        {
          id: 'c_2',
          postUrl: 'https://www.facebook.com/reel/102',
          videoUrl: 'https://www.facebook.com/reel/102',
          authorName: 'A',
          fileName: 'vid_2',
          notebookId: nbId,
        },
      ],
      downloadEngine: 'colab',
      transcodeMode: 'audio-only',
      enableTranslation: false,
      targetLang: 'zh-CN',
      autoDeleteSource: true,
      sourcePollTimeoutMs: 10_000,
      maxSourcesPerNotebook: 48,
      customPrompt: '',
      writeToSheet: false,
      signal: new AbortController().signal,
      maxConcurrency: 3,
      onItemResult: (res, itemIndex) => {
        streamedEvents.push({ idx: itemIndex, transcript: res.transcript });
      },
    });

    assert.ok(peakInFlight >= 2, `Expected concurrent peak >= 2, got ${peakInFlight}`);
    assert.ok(uploadedNames.every((name) => name.endsWith('.mp3')));
    assert.equal(out.results.length, 3);
    assert.deepEqual(
      out.results.map((r) => r.transcript),
      ['TX_src_c_0', 'TX_src_c_1', 'TX_src_c_2'],
    );
    assert.equal(streamedEvents.length, 3);
    // Item 1 or 2 should finish and emit BEFORE slower item 0
    assert.notEqual(streamedEvents[0]?.idx, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 repairs: Colab start reuses ready node without script_version, ctx.signal aborts direct batch, and pre-try failure seals directStreams', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-nlm-r3-fix-'));
  const dbPath = path.join(dir, 'nlm.sqlite');
  const db = createTestPluginSqlite(dbPath);
  try {
    let healthVersion: string | undefined = undefined;
    let ensureCalls = 0;
    const fakeColabHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      events: { emit: () => {} },
      services: { reportStatus: () => {} },
      workers: {
        isSupported: () => true,
        call: async (opts: { method: string }) => {
          if (opts.method === 'health') {
            return {
              ok: true,
              protocol: 'colab-callback-v1',
              ...(healthVersion ? { script_version: healthVersion } : {}),
            };
          }
          return { ok: true, accepted: true };
        },
        ensure: async (opts: { profileId: string; workerKey: string }) => {
          ensureCalls += 1;
          return {
            profileId: opts.profileId,
            tabId: 500 + ensureCalls,
            windowId: 1,
            url: 'https://colab.research.google.com/notebooks/empty.ipynb',
            title: 'Colab',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: false,
            created: true,
            call: async (method: string) => {
              if (method === 'bootstrap') {
                return { ok: true, health: { ok: true, protocol: 'colab-callback-v1' } };
              }
              if (method === 'health') {
                return {
                  ok: true,
                  protocol: 'colab-callback-v1',
                  ...(healthVersion ? { script_version: healthVersion } : {}),
                };
              }
              return { ok: true, accepted: true };
            },
            close: async () => true,
          };
        },
      },
    } as unknown as PluginHostSdk;

    const colab = new ColabController(fakeColabHost);
    await colab.start({ profileId: 'p1', keepTabAlive: true });
    await colab.start({ profileId: 'p1', keepTabAlive: true });
    assert.equal(ensureCalls, 1, 'Ready Colab node without script_version must be reused');

    // Outdated script_version explicitly forces re-bootstrap
    healthVersion = '2.0.1';
    await colab.start({ profileId: 'p1', keepTabAlive: true });
    assert.equal(ensureCalls, 2);

    // Pre-try failure (NO_NOTEBOOK_CONFIGURED) + caller abort seal streamState cleanly (`done: true`) without hanging
    const registeredCaps = new Map<
      string,
      (raw: unknown, ctx: { signal: AbortSignal; callerPluginId: string }) => Promise<unknown>
    >();
    const capHost = {
      pluginId: 'notebooklm-transcriber',
      pluginVersion: '1.1.0',
      dataDir: dir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: { list: async () => [{ id: 'p_on', name: 'P1', online: true }] },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
        releaseReservation: () => {},
      },
      browser: {
        listTabs: async () => [],
        closeTab: async () => true,
        withSession: async () => {},
      },
      workers: { isSupported: () => false },
      capabilities: {
        register: (
          id: string,
          fn: (
            raw: unknown,
            ctx: { signal: AbortSignal; callerPluginId: string },
          ) => Promise<unknown>,
        ) => {
          registeredCaps.set(id, fn);
        },
        list: () => [],
      },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    await notebooklmPlugin.activate(capHost);
    const transcribeCap = registeredCaps.get('notebooklm-transcriber:transcribe');
    const pollCap = registeredCaps.get('notebooklm-transcriber:poll-direct-stream');
    assert.ok(transcribeCap && pollCap);

    await assert.rejects(
      () =>
        transcribeCap(
          { items: [{ postUrl: 'https://www.facebook.com/reel/1' }], streamBatchId: 'sb_fail' },
          { signal: new AbortController().signal, callerPluginId: 'test' },
        ),
      /NO_NOTEBOOK_CONFIGURED/,
    );
    const failedStream = (await pollCap(
      { streamBatchId: 'sb_fail', afterSeq: 0 },
      { signal: new AbortController().signal, callerPluginId: 'test' },
    )) as { done: boolean; error?: string | null };
    assert.equal(failedStream.done, true);
    assert.ok(String(failedStream.error ?? '').includes('NO_NOTEBOOK_CONFIGURED'));

    const abortedCtrl = new AbortController();
    abortedCtrl.abort('CALLER_CANCELLED');
    await assert.rejects(
      () =>
        transcribeCap(
          {
            items: [{ postUrl: 'https://www.facebook.com/reel/2' }],
            notebookUrl:
              'https://notebooklm.google.com/notebook/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
            streamBatchId: 'sb_abort',
          },
          { signal: abortedCtrl.signal, callerPluginId: 'test' },
        ),
      /DIRECT_ABORTED/,
    );
    const abortedStream = (await pollCap(
      { streamBatchId: 'sb_abort', afterSeq: 0 },
      { signal: new AbortController().signal, callerPluginId: 'test' },
    )) as { done: boolean; error?: string | null };
    assert.equal(abortedStream.done, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
