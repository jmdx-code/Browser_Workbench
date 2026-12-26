import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { AiStudioJobRunner } from '../plugins/ai-studio-workbench/server/job-runner.js';
import { AiStudioStore } from '../plugins/ai-studio-workbench/server/store.js';
import { runStudioPromptInSession } from '../plugins/ai-studio-workbench/server/studio-driver.js';
import { OcrCacheStore } from '../plugins/chrome-ocr-translate/server/cache-store.js';
import { GoogleTranslateProvider } from '../plugins/chrome-ocr-translate/server/providers/google-translate-provider.js';
import { OcrTranslateService } from '../plugins/chrome-ocr-translate/server/service.js';
import { ColabController } from '../plugins/notebooklm-transcriber/server/colab-controller.js';
import { NotebookDriver } from '../plugins/notebooklm-transcriber/server/notebook-driver.js';
import { createFacebookAdapter } from '../plugins/post-exporter/server/adapters/fb-adapter.js';
import { createTikTokAdapter } from '../plugins/post-exporter/server/adapters/tt-adapter.js';
import { runEnrichmentPipeline } from '../plugins/post-exporter/server/enrichment-pipeline.js';
import { runWorkerSessionLoop } from '../plugins/post-exporter/server/worker-session-loop.js';
import type {
  PluginBrowserPage,
  PluginBrowserSessionHandle,
  PluginBrowserSessionOptions,
  PluginBrowserTabInfo,
  PluginHostSdk,
  PluginSqliteDatabase,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';

function createSqliteWrapper(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => {
          const info = stmt.run(...(params as Array<string | number | null | Uint8Array>));
          return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
        },
        get: (...params) =>
          stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
            Record<string, unknown> | undefined,
        all: (...params) =>
          stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
            Record<string, unknown>
          >,
      };
    },
    close: () => raw.close(),
  };
}

function createFakeHost(input: {
  dataDir: string;
  tabs?: PluginBrowserTabInfo[];
  onWithSession?: (
    opts: PluginBrowserSessionOptions,
  ) => { tabId?: number; reused?: boolean; page?: Partial<PluginBrowserPage> } | void;
  onCloseTab?: (profileId: string, tabId: number) => void;
  onCapabilityInvoke?: (capId: string, payload: unknown) => Promise<unknown> | unknown;
  capabilitiesList?: Array<{ id: string; pluginId: string; pluginName: string; summary: string }>;
  workers?: PluginHostSdk['workers'];
}): {
  host: PluginHostSdk;
  sessionCalls: PluginBrowserSessionOptions[];
  closedTabs: Array<{ profileId: string; tabId: number }>;
  capabilityCalls: Array<{ capId: string; payload: unknown }>;
  closeDbs: () => void;
} {
  const sessionCalls: PluginBrowserSessionOptions[] = [];
  const closedTabs: Array<{ profileId: string; tabId: number }> = [];
  const capabilityCalls: Array<{ capId: string; payload: unknown }> = [];
  const openDbs: PluginSqliteDatabase[] = [];
  const tabs = input.tabs ?? [];

  const host: PluginHostSdk = {
    pluginId: 'test-plugin',
    pluginVersion: '1.0.0',
    dataDir: input.dataDir,
    signal: new AbortController().signal,
    storage: {
      openSqlite: (filename = 'plugin.sqlite') => {
        const db = createSqliteWrapper(path.join(input.dataDir, filename));
        openDbs.push(db);
        return db;
      },
    },
    profiles: {
      list: async () => [
        {
          id: 'p1',
          displayName: '004',
          alias: '',
          browserName: '004',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          account: { state: 'logged-in', id: '1', name: 'Test', identityType: null },
        },
      ],
    },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: (initial = []) => {
        const items = [...initial];
        return {
          enqueue: (next) => {
            items.push(...next);
            return next.length;
          },
          claimNext: (pred) => {
            const idx = pred ? items.findIndex(pred) : items.length > 0 ? 0 : -1;
            if (idx < 0) return undefined;
            return items.splice(idx, 1)[0];
          },
          requeue: (item, front) => {
            if (front) items.unshift(item);
            else items.push(item);
          },
          remaining: () => items.length,
          totalAdded: () => items.length,
        };
      },
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async (ids) => ({ reservedIds: [...ids], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async (_id, work) => {
        const value = await work({
          carrierId: _id,
          signal: new AbortController().signal,
          permitHeld: true,
        });
        return { ok: true, value };
      },
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      listTabs: async () => tabs,
      closeTab: async (profileId, tabId) => {
        closedTabs.push({ profileId, tabId });
        input.onCloseTab?.(profileId, tabId);
        return true;
      },
      withSession: async (opts, fn) => {
        sessionCalls.push(opts);
        const hook = input.onWithSession?.(opts) ?? {};
        const defaultPage: PluginBrowserPage = {
          url: () => opts.initialUrl,
          title: async () => 'Mock',
          content: async () => '<html><body></body></html>',
          isClosed: () => false,
          goto: async () => null,
          waitForTimeout: async () => {},
          evaluate: (async () => null) as PluginBrowserPage['evaluate'],
          setInputFiles: async () => {},
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
          ...hook.page,
        };
        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: hook.tabId ?? opts.reuseTabId ?? 101,
          reusedExistingTab: hook.reused ?? opts.reuseTabId !== undefined,
          signal: opts.signal,
          page: defaultPage,
          guard: () => {
            if (opts.signal.aborted) throw Error('ABORTED');
          },
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
        };
        return await fn(session);
      },
    },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
      parseSpreadsheetId: (s) => s,
      getSpreadsheetMeta: async (id) => ({ spreadsheetId: id, title: id, sheets: [] }),
      readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
      ensureSheetTab: async () => ({ sheetId: 0, created: false }),
      appendRows: async () => {},
      batchUpdateCells: async () => {},
    },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    capabilities: {
      register: () => {},
      invoke: async (capId, payload) => {
        capabilityCalls.push({ capId, payload });
        return input.onCapabilityInvoke ? await input.onCapabilityInvoke(capId, payload) : {};
      },
      list: () => input.capabilitiesList ?? [],
    },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
    ...(input.workers ? { workers: input.workers } : {}),
  };

  return {
    host,
    sessionCalls,
    closedTabs,
    capabilityCalls,
    closeDbs: () => {
      for (const db of openDbs) db.close();
    },
  };
}

describe('v0.1.305 plugin tab lifecycle & risk-control convergence', () => {
  it('post-exporter: fb-adapter uses about:blank initialUrl, tt-adapter skips redundant /explore warmup, worker loop reuses 1 tab for N items, Stage 4 batches transcribe', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bw-conv-pe-'));
    const closers: Array<() => void> = [];
    try {
      const fb = createFacebookAdapter();
      expect(fb.resolveInitialUrl?.('https://www.facebook.com/reel/123')).toBe('about:blank');

      const tt = createTikTokAdapter();
      const gotos: string[] = [];
      const ttSession: PluginBrowserSessionHandle = {
        profileId: 'p1',
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: () => () => {},
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://www.tiktok.com/@already_open',
          title: async () => 'TikTok',
          content: async () => '<html><body></body></html>',
          isClosed: () => false,
          goto: async (u) => {
            gotos.push(u);
            return null;
          },
          waitForTimeout: async () => {},
          evaluate: (async (fnArg: string | ((a: unknown) => unknown)) => {
            const src = String(fnArg);
            if (
              src.includes('__UNIVERSAL_DATA_FOR_REHYDRATION__') ||
              src.includes('onlySlardarShell')
            ) {
              return {
                universalText: null,
                sigiText: null,
                hasCaptchaElement: false,
                scriptCount: 0,
                onlySlardarShell: false,
              };
            }
            return 'normal tiktok page content';
          }) as PluginBrowserPage['evaluate'],
          setInputFiles: async () => {},
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      };
      await tt.extract({
        mode: 'single',
        targetUrl: 'https://www.tiktok.com/@target/video/1',
        dateFromMs: null,
        dateToMs: null,
        maxCount: 1,
        session: ttSession,
        signal: new AbortController().signal,
      });
      expect(gotos).toEqual(['https://www.tiktok.com/@target/video/1']);

      const fake = createFakeHost({
        dataDir: tmpDir,
        capabilitiesList: [
          {
            id: 'notebooklm-transcriber:transcribe',
            pluginId: 'notebooklm-transcriber',
            pluginName: 'NLM',
            summary: 'transcribe',
          },
        ],
        onCapabilityInvoke: async () => ({
          ok: true,
          status: 'OK',
          results: [
            { postUrl: 'https://www.tiktok.com/@a/video/1', transcript: 'T1', translation: 'Z1' },
            { postUrl: 'https://www.tiktok.com/@a/video/2', transcript: 'T2', translation: 'Z2' },
          ],
        }),
      });
      closers.push(fake.closeDbs);
      const items = [1, 2, 3];
      const ran: number[] = [];
      await runWorkerSessionLoop<number>({
        host: fake.host,
        profileId: 'p1',
        purpose: 'test-loop',
        jobSignal: new AbortController().signal,
        soldierSignal: new AbortController().signal,
        isStopped: () => false,
        claimNext: () => items.shift(),
        getTimeoutMs: () => 5000,
        onItemStart: () => {},
        runItem: async (item) => {
          ran.push(item);
        },
        onItemAbortedByJob: () => {},
        onItemFailed: () => {},
        onItemFinally: () => {},
      });
      expect(ran).toEqual([1, 2, 3]);
      expect(fake.sessionCalls.length).toBe(1);
      expect(fake.sessionCalls[0]?.initialUrl).toBe('about:blank');

      const posts: UnifiedPostRecord[] = [
        {
          platform: 'tiktok',
          postId: '1',
          postUrl: 'https://www.tiktok.com/@a/video/1',
          publishedAtIso: null,
          publishedAtEpochMs: null,
          imageUrls: [],
          hostedImageUrl: null,
          likesCount: 0,
          commentsCount: 0,
          sharesCount: 0,
          viewsCount: 0,
          contentText: '',
          contentTextTranslated: '',
          ocrText: '',
          ocrTextTranslated: '',
          audioText: '',
          audioTextTranslated: '',
          postType: '短视频',
          originType: '原创贴',
          editedStatus: '无法识别',
          authorId: 'a',
          authorName: 'a',
          sourceType: 'single',
          sourceUrl: 'https://www.tiktok.com/@a/video/1',
          rawPacketSource: 'test',
          capturedAtMs: Date.now(),
        },
        {
          platform: 'tiktok',
          postId: '2',
          postUrl: 'https://www.tiktok.com/@a/video/2',
          publishedAtIso: null,
          publishedAtEpochMs: null,
          imageUrls: [],
          hostedImageUrl: null,
          likesCount: 0,
          commentsCount: 0,
          sharesCount: 0,
          viewsCount: 0,
          contentText: '',
          contentTextTranslated: '',
          ocrText: '',
          ocrTextTranslated: '',
          audioText: '',
          audioTextTranslated: '',
          postType: '短视频',
          originType: '原创贴',
          editedStatus: '无法识别',
          authorId: 'a',
          authorName: 'a',
          sourceType: 'single',
          sourceUrl: 'https://www.tiktok.com/@a/video/2',
          rawPacketSource: 'test',
          capturedAtMs: Date.now(),
        },
      ];
      const enriched = await runEnrichmentPipeline({
        host: fake.host,
        posts,
        options: {
          autoEnrich: true,
          rehostImages: false,
          translateText: false,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: true,
          targetLang: 'zh-CN',
        },
        signal: new AbortController().signal,
      });
      expect(fake.capabilityCalls.length).toBe(1);
      expect(enriched.posts[0]?.audioText).toBe('T1');
      expect(enriched.posts[1]?.audioTextTranslated).toBe('Z2');
    } finally {
      for (const closeFn of closers) closeFn();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ai-studio-workbench: reuses open tab with keepTabOpen, dispose closes only managed tab, in-place New chat skips goto & bringToFront', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bw-conv-ais-'));
    const closers: Array<() => void> = [];
    try {
      // 1. User already has an open AI Studio tab -> adopt it, do NOT close on dispose
      const userTab: PluginBrowserTabInfo = {
        tabId: 77,
        windowId: 1,
        url: 'https://aistudio.google.com/prompts/new_chat',
        title: 'AI Studio',
        active: false,
      };
      const fakeUser = createFakeHost({ dataDir: tmpDir, tabs: [userTab] });
      closers.push(fakeUser.closeDbs);
      const store = new AiStudioStore(fakeUser.host.storage.openSqlite('ais.sqlite'));
      const runnerUser = new AiStudioJobRunner(fakeUser.host, store, {
        discoverModels: async () => ({ currentModelId: 'gemini-2.5-flash', models: [] }),
        runPrompt: async () => ({ responseText: '[]', elapsedMs: 10 }),
      });
      await runnerUser.discoverModels('p1');
      expect(fakeUser.sessionCalls[0]?.reuseTabId).toBe(77);
      expect(fakeUser.sessionCalls[0]?.keepTabOpen).toBe(true);
      await runnerUser.dispose();
      expect(fakeUser.closedTabs).toEqual([]);

      // 2. No open tab -> plugin creates persistent tab 305, second call reuses 305, dispose closes 305
      const liveTabs: PluginBrowserTabInfo[] = [];
      const fakeManaged = createFakeHost({
        dataDir: tmpDir,
        tabs: liveTabs,
        onWithSession: (opts) => {
          if (opts.reuseTabId !== undefined) {
            return { tabId: opts.reuseTabId, reused: true };
          }
          liveTabs.push({
            tabId: 305,
            windowId: 1,
            url: 'https://aistudio.google.com/prompts/new_chat',
            title: 'AI Studio',
            active: false,
          });
          return { tabId: 305, reused: false };
        },
      });
      closers.push(fakeManaged.closeDbs);
      const runnerManaged = new AiStudioJobRunner(fakeManaged.host, store, {
        discoverModels: async () => ({ currentModelId: 'gemini-2.5-flash', models: [] }),
        runPrompt: async () => ({
          responseText: '[{"row":2,"my":"a","zh-ch":"b"}]',
          elapsedMs: 10,
        }),
      });
      await runnerManaged.discoverModels('p1');
      await runnerManaged.discoverModels('p1');
      expect(fakeManaged.sessionCalls.length).toBe(2);
      expect(fakeManaged.sessionCalls[0]?.reuseTabId).toBeUndefined();
      expect(fakeManaged.sessionCalls[1]?.reuseTabId).toBe(305);
      await runnerManaged.dispose();
      expect(fakeManaged.closedTabs).toEqual([{ profileId: 'p1', tabId: 305 }]);

      // 3. runStudioPromptInSession on existing AI Studio DOM resets via New chat with 0 goto & 0 bringToFront
      const win = new Window({ url: 'https://aistudio.google.com/prompts/123' });
      win.document.body.innerHTML = `
        <a href="/prompts/new_chat" id="nc">New chat</a>
        <ms-chat-turn><div class="chat-turn-container model"><div class="turn-content">old</div></div></ms-chat-turn>
        <textarea aria-label="Enter a prompt"></textarea>
        <button class="model-selector-card" type="button"><span data-test-id="model-name">gemini-3.5-flash-lite</span></button>
        <button aria-label="Grounding with Google Search" aria-checked="false" role="switch"></button>
        <button class="run-button" type="button">Run</button>
      `;
      let turnsCleared = false;
      const nc = win.document.getElementById('nc');
      nc?.addEventListener('click', () => {
        win.document.querySelectorAll('ms-chat-turn').forEach((el) => el.remove());
        turnsCleared = true;
      });
      const runBtn = win.document.querySelector('.run-button');
      runBtn?.addEventListener('click', () => {
        const turn = win.document.createElement('ms-chat-turn');
        turn.innerHTML =
          '<div class="chat-turn-container model render"><ms-text-chunk>hello</ms-text-chunk><ms-chat-turn-options></ms-chat-turn-options></div>';
        win.document.body.appendChild(turn);
      });
      let driverGotos = 0;
      let driverBrings = 0;
      const domSession: PluginBrowserSessionHandle = {
        profileId: 'p1',
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: () => () => {},
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://aistudio.google.com/prompts/123',
          title: async () => 'AI Studio',
          content: async () => win.document.documentElement.outerHTML,
          isClosed: () => false,
          goto: async () => {
            driverGotos++;
            return null;
          },
          waitForTimeout: async (ms) => {
            await new Promise<void>((r) => setTimeout(r, Math.min(ms, 250)));
          },
          evaluate: (async (fnArg: string | ((a: unknown) => unknown), arg?: unknown) => {
            const prevDoc = Reflect.get(globalThis, 'document');
            const prevTa = Reflect.get(globalThis, 'HTMLTextAreaElement');
            const prevEl = Reflect.get(globalThis, 'HTMLElement');
            const prevElement = Reflect.get(globalThis, 'Element');
            const prevNode = Reflect.get(globalThis, 'Node');
            const prevInputEv = Reflect.get(globalThis, 'InputEvent');
            const prevEv = Reflect.get(globalThis, 'Event');
            Reflect.set(globalThis, 'document', win.document);
            Reflect.set(globalThis, 'HTMLTextAreaElement', win.HTMLTextAreaElement);
            Reflect.set(globalThis, 'HTMLElement', win.HTMLElement);
            Reflect.set(globalThis, 'Element', win.Element);
            Reflect.set(globalThis, 'Node', win.Node);
            Reflect.set(globalThis, 'InputEvent', win.InputEvent);
            Reflect.set(globalThis, 'Event', win.Event);
            try {
              return typeof fnArg === 'function' ? await fnArg(arg) : null;
            } finally {
              Reflect.set(globalThis, 'document', prevDoc);
              Reflect.set(globalThis, 'HTMLTextAreaElement', prevTa);
              Reflect.set(globalThis, 'HTMLElement', prevEl);
              Reflect.set(globalThis, 'Element', prevElement);
              Reflect.set(globalThis, 'Node', prevNode);
              Reflect.set(globalThis, 'InputEvent', prevInputEv);
              Reflect.set(globalThis, 'Event', prevEv);
            }
          }) as PluginBrowserPage['evaluate'],
          setInputFiles: async () => {},
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {
            driverBrings++;
          },
        },
      };
      const out = await runStudioPromptInSession(domSession, {
        prompt: 'ping',
        modelId: 'gemini-3.5-flash-lite',
        thinkingLevel: 'Medium',
        timeoutMs: 15_000,
        signal: new AbortController().signal,
      });
      expect(turnsCleared).toBe(true);
      expect(driverGotos).toBe(0);
      expect(driverBrings).toBe(0);
      expect(out.ok).toBe(true);
      expect(out.text).toBe('hello');
    } finally {
      for (const closeFn of closers) closeFn();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('notebooklm-transcriber: adopts existing notebook tab, caches context inside 1 session, Colab reuses ready node & stop closes tabId', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bw-conv-nlm-'));
    const closers: Array<() => void> = [];
    try {
      const nbId = '0bfbca5c-adb6-4a67-8741-635d3dfe095f';
      let evalCalls = 0;
      const fake = createFakeHost({
        dataDir: tmpDir,
        tabs: [
          {
            tabId: 88,
            windowId: 1,
            groupId: 500,
            groupTitle: '浏览器工作台',
            url: `https://notebooklm.google.com/notebook/${nbId}`,
            title: 'Notebook',
            active: false,
          },
        ],
        onWithSession: () => ({
          tabId: 88,
          reused: true,
          page: {
            url: () => `https://notebooklm.google.com/notebook/${nbId}`,
            evaluate: (async () => {
              evalCalls++;
              return {
                href: `https://notebooklm.google.com/notebook/${nbId}`,
                atToken: 'at_1',
                bl: 'bl_1',
                fsid: 'fsid_1',
                authUser: '0',
                hl: 'en',
                email: 'maudmax32@gmail.com',
              };
            }) as PluginBrowserPage['evaluate'],
          },
        }),
      });
      const driver = new NotebookDriver(fake.host);
      closers.push(fake.closeDbs);
      await driver.withNotebookSession(
        {
          profileId: 'p1',
          notebookId: nbId,
          signal: new AbortController().signal,
          purpose: 'test-cache',
        },
        async (ctxSession) => {
          const c1 = await ctxSession.ensureContext();
          const c2 = await ctxSession.ensureContext();
          expect(c1.atToken).toBe('at_1');
          expect(c2).toBe(c1);
        },
      );
      expect(fake.sessionCalls.length).toBe(1);
      expect(fake.sessionCalls[0]?.reuseTabId).toBe(88);
      expect(fake.sessionCalls[0]?.skipInitialGotoIfReused).toBe(true);
      expect(fake.sessionCalls[0]?.keepTabOpen).toBe(true);
      expect(evalCalls).toBe(1);

      let ensureCount = 0;
      let healthCalls = 0;
      let shutdownCalls = 0;
      let nextCreated = true;
      let nextTabId = 199;
      const workerCallFn = async (opts: { method: string; params?: unknown }) => {
        if (opts.method === 'bootstrap') {
          return {
            ok: true,
            email: 'colab@example.com',
            health: { ok: true, protocol: 'colab-callback-v1' },
          };
        }
        if (opts.method === 'health') {
          healthCalls++;
          return { ok: true, protocol: 'colab-callback-v1' };
        }
        if (opts.method === 'shutdown') {
          shutdownCalls++;
          return { ok: true, accepted: true };
        }
        throw new Error(`Unexpected colab worker method: ${opts.method}`);
      };
      const fakeColab = createFakeHost({
        dataDir: tmpDir,
        workers: {
          isSupported: () => true,
          getActiveWorkers: () => [],
          ensure: async (opts) => {
            ensureCount++;
            const created = nextCreated;
            const tabId = nextTabId;
            return {
              profileId: opts.profileId,
              tabId,
              windowId: 1,
              url: 'https://colab.research.google.com/notebooks/empty.ipynb',
              title: 'Colab',
              workerKey: opts.workerKey,
              workerVersion: '1.0.0',
              reused: !created,
              created,
              call: (method, params) => workerCallFn({ method, params }),
              close: async () => true,
            };
          },
          call: (opts) =>
            workerCallFn({ method: opts.method, params: opts.params }) as Promise<never>,
        },
      });
      closers.push(fakeColab.closeDbs);

      const colab = new ColabController(fakeColab.host);
      const started = await colab.start({ profileId: 'p1', keepTabAlive: true });
      expect(started.status).toBe('ready');
      expect(started.tunnelType).toBe('native-callback');
      expect(started.tabId).toBe(199);

      const reused = await colab.start({ profileId: 'p1', keepTabAlive: true });
      expect(reused.status).toBe('ready');
      expect(ensureCount).toBe(1);
      expect(healthCalls).toBe(1);
      expect(fakeColab.sessionCalls.length).toBe(0);

      const stopped = await colab.stop('p1');
      expect(stopped.status).toBe('stopped');
      expect(stopped.tabId).toBeNull();
      expect(shutdownCalls).toBe(1);
      expect(fakeColab.closedTabs).toEqual([{ profileId: 'p1', tabId: 199 }]);

      // Reusing a user-opened Colab tab (created: false) must NOT close it on stop
      nextCreated = false;
      nextTabId = 299;
      const attached = await colab.start({ profileId: 'p1', keepTabAlive: true });
      expect(attached.status).toBe('ready');
      await colab.stop('p1');
      expect(shutdownCalls).toBe(2);
      expect(fakeColab.closedTabs).toEqual([{ profileId: 'p1', tabId: 199 }]);

      fakeColab.closeDbs();
      fake.closeDbs();
    } finally {
      for (const closeFn of closers) closeFn();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('chrome-ocr-translate: reuses persistent translate.google.com tab across calls, skips goto on matching page, and dispose closes managed tab', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bw-conv-ocr-'));
    const closers: Array<() => void> = [];
    try {
      const fakeTabs: PluginBrowserTabInfo[] = [];
      let gotoCount = 0;
      const fake = createFakeHost({
        dataDir: tmpDir,
        tabs: fakeTabs,
        onWithSession: (opts) => {
          if (opts.reuseTabId !== undefined) {
            return { tabId: opts.reuseTabId, reused: true };
          }
          fakeTabs.push({
            tabId: 412,
            windowId: 1,
            url: 'https://translate.google.com/?sl=auto&tl=zh-CN&op=translate',
            title: 'Google Translate',
            active: false,
          });
          return { tabId: 412, reused: false };
        },
      });
      closers.push(fake.closeDbs);
      const cacheStore = new OcrCacheStore(fake.host);
      const service = new OcrTranslateService({
        host: fake.host,
        cacheStore,
        providers: {
          'google-translate': {
            id: 'google-translate',
            displayName: 'Google Translate',
            supportsTextTranslate: true,
            buildInitialOcrUrl: () => 'https://translate.google.com/?op=images',
            buildInitialTextUrl: () => 'https://translate.google.com/?op=translate',
            ocrImages: async ({ items }) =>
              items.map((it) => ({
                source: it.source,
                status: 'OK',
                ocrText: 'img text',
                translatedText: '图片文本',
                detectedLang: 'en',
              })),
            translateTexts: async ({ texts }) =>
              texts.map((t) => ({
                sourceText: t,
                status: 'OK',
                translatedText: `译:${t}`,
                detectedLang: 'en',
              })),
          },
          'google-lens': {
            id: 'google-lens',
            displayName: 'Google Lens',
            supportsTextTranslate: false,
            buildInitialOcrUrl: () => 'https://lens.google.com/',
            buildInitialTextUrl: () => 'https://translate.google.com/?op=translate',
            ocrImages: async () => [],
            translateTexts: async () => [],
          },
        },
      });
      await service.translateTexts({ texts: ['first text'], targetLang: 'zh-CN' });
      await service.translateTexts({ texts: ['second text'], targetLang: 'zh-CN' });
      expect(fake.sessionCalls.length).toBe(2);
      expect(fake.sessionCalls[0]?.initialUrl).toBe('about:blank');
      expect(fake.sessionCalls[0]?.keepTabOpen).toBe(true);
      expect(fake.sessionCalls[1]?.reuseTabId).toBe(412);
      expect(fake.sessionCalls[1]?.skipInitialGotoIfReused).toBe(true);
      await service.dispose();
      expect(fake.closedTabs).toEqual([{ profileId: 'p1', tabId: 412 }]);

      // Provider-level zero-goto check when already on matching translate.google.com page with textarea
      const provider = new GoogleTranslateProvider();
      let capturedListener:
        | ((res: { url: () => string; status: () => number; text: () => Promise<string> }) => void)
        | undefined;
      const win = new Window({
        url: 'https://translate.google.com/?sl=auto&tl=zh-CN&op=translate',
      });
      win.document.body.innerHTML = '<textarea aria-label="原文"></textarea>';
      const directSession: PluginBrowserSessionHandle = {
        profileId: 'p1',
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: (filter, handler) => {
          capturedListener = (res) => {
            const snap = {
              url: res.url(),
              status: res.status(),
              method: 'POST',
              resourceType: 'xhr',
              contentType: 'application/json',
              text: res.text,
            };
            if (filter(snap)) void handler(snap);
          };
          return () => {};
        },
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://translate.google.com/?sl=auto&tl=zh-CN&op=translate',
          title: async () => 'Google Translate',
          content: async () => '<html></html>',
          isClosed: () => false,
          goto: async () => {
            gotoCount++;
            return null;
          },
          waitForTimeout: async () => {},
          evaluate: (async (fnArg: string | ((a: unknown) => unknown), arg?: unknown) => {
            const prevDoc = Reflect.get(globalThis, 'document');
            const prevTa = Reflect.get(globalThis, 'HTMLTextAreaElement');
            const prevNode = Reflect.get(globalThis, 'Node');
            const prevEl = Reflect.get(globalThis, 'Element');
            Reflect.set(globalThis, 'document', win.document);
            Reflect.set(globalThis, 'HTMLTextAreaElement', win.HTMLTextAreaElement);
            Reflect.set(globalThis, 'Node', win.Node);
            Reflect.set(globalThis, 'Element', win.Element);
            try {
              return typeof fnArg === 'function' ? await fnArg(arg) : null;
            } finally {
              Reflect.set(globalThis, 'document', prevDoc);
              Reflect.set(globalThis, 'HTMLTextAreaElement', prevTa);
              Reflect.set(globalThis, 'Node', prevNode);
              Reflect.set(globalThis, 'Element', prevEl);
            }
          }) as PluginBrowserPage['evaluate'],
          setInputFiles: async () => {},
          click: async () => {},
          fill: async (_sel, val) => {
            const ta = win.document.querySelector('textarea');
            if (ta) ta.value = val;
            if (val.trim()) {
              const payload = JSON.stringify([
                [
                  'wrb.fr',
                  'MkEWBc',
                  JSON.stringify([
                    [null, null, 'en'],
                    [[[null, null, null, null, null, [['你好', null]]]]],
                  ]),
                  null,
                  null,
                  null,
                  'generic',
                ],
              ]);
              capturedListener?.({
                url: () =>
                  'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc',
                status: () => 200,
                text: async () => `)]}'\n\n${payload.length}\n${payload}\n`,
              });
            }
          },
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      };
      const translated = await provider.translateTexts({
        session: directSession,
        texts: ['hello'],
        sourceLang: 'auto',
        targetLang: 'zh-CN',
      });
      expect(gotoCount).toBe(0);
      expect(translated[0]?.status).toBe('OK');
      expect(translated[0]?.translatedText).toBe('你好');
    } finally {
      for (const closeFn of closers) closeFn();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
