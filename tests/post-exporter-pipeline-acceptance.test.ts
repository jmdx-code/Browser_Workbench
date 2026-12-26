import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { ensureThinkingAndSearch } from '../plugins/ai-studio-workbench/browser/_studio-dom.js';
import { segmentTextSafely } from '../plugins/ai-studio-workbench/server/text-segmenter.js';
import { SharedStudioSettingsSchema } from '../plugins/ai-studio-workbench/server/types.js';
import chromeOcrPlugin from '../plugins/chrome-ocr-translate/server/index.js';
import {
  GoogleLensProvider,
  isGoogleLensUploadPageUrl,
  isGoogleLensUrl,
} from '../plugins/chrome-ocr-translate/server/providers/google-lens-provider.js';
import {
  COLAB_BRIDGE_PY,
  COLAB_MEDIA_DOWNLOAD_WORKER_PY,
} from '../plugins/notebooklm-transcriber/server/colab-scripts.js';
import type { NotebookDriver } from '../plugins/notebooklm-transcriber/server/notebook-driver.js';
import {
  type NotebookSessionOps,
  runTaskBatchWithOps,
} from '../plugins/notebooklm-transcriber/server/session-batch-ops.js';
import { NotebookLmStore } from '../plugins/notebooklm-transcriber/server/store.js';
import {
  captureFbTimelineTemplateFromBody,
  checkFbGraphqlErrors,
  extractFbPageInfoFromRawNdjson,
} from '../plugins/post-exporter/browser/_fb-graphql.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { LibraryColumnMappingSchema } from '../plugins/post-exporter/server/library-types.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { extractPlatformWithTabWorker } from '../plugins/post-exporter/server/tab-worker-platform-extract.js';
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';
import { ExportEnrichOptionsSchema } from '../plugins/post-exporter/server/types.js';
import type {
  BrowserServiceId,
  PluginBrowserServiceDriver,
  PluginBrowserSessionHandle,
  PluginBrowserSessionOptions,
  PluginBrowserTabInfo,
  PluginCapabilityHandler,
  PluginHostSdk,
  PluginHttpHandler,
  PluginProfileSummary,
  PluginSqliteDatabase,
  PluginTabWorkerEnsureOptions,
  PluginTabWorkerFacade,
  PluginTabWorkerHandle,
} from '../src/shared/plugin-sdk.js';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

function makePngDataUrl(tag: string): string {
  return `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from(tag)]).toString('base64')}`;
}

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
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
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

async function withHappyDomGlobals<T>(win: Window, fn: () => T | Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'NodeFilter',
    'MutationObserver',
    'MouseEvent',
    'getComputedStyle',
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) {
    saved.set(key, g[key]);
  }
  const winRecord = win as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (winRecord[key] !== undefined) {
      g[key] = winRecord[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev === undefined) {
        delete g[key];
      } else {
        g[key] = prev;
      }
    }
  }
}

function patchHappyDomGeometry(win: Window): void {
  const proto = win.HTMLElement.prototype as unknown as {
    getBoundingClientRect: () => DOMRect;
  };
  proto.getBoundingClientRect = function patchedRect(this: HTMLElement): DOMRect {
    const styleDisplay = this.style?.display ?? '';
    const hidden =
      styleDisplay === 'none' ||
      this.hasAttribute('hidden') ||
      this.getAttribute('aria-hidden') === 'true';
    if (hidden) {
      return {
        width: 0,
        height: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      width: 120,
      height: 28,
      top: 24,
      left: 24,
      right: 144,
      bottom: 52,
      x: 24,
      y: 24,
      toJSON: () => ({}),
    } as DOMRect;
  };
  (win.document as unknown as { hasFocus: () => boolean }).hasFocus = () => true;
}

function createOcrAcceptanceMockHost(
  dataDir: string,
  options: {
    readonly readyProfilesByService?: Partial<Record<string, string[]>>;
    readonly workers?: PluginTabWorkerFacade;
    readonly withSession: (
      opts: PluginBrowserSessionOptions,
      fn: (session: PluginBrowserSessionHandle) => Promise<unknown>,
    ) => Promise<unknown>;
    readonly listTabs?: (profileId: string) => Promise<PluginBrowserTabInfo[]>;
  },
) {
  const ctrl = new AbortController();
  const capabilities = new Map<string, PluginCapabilityHandler>();
  const routes = new Map<string, PluginHttpHandler>();
  const dbs: PluginSqliteDatabase[] = [];
  const reserved = new Set<string>();
  const registeredDrivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
  const profiles: PluginProfileSummary[] = [
    {
      id: 'p-lens-1',
      displayName: 'Lens-1',
      alias: 'Lens-1',
      browserName: 'Chrome',
      groupId: null,
      online: true,
      readyForTasks: true,
      supportsAgentBrowser: true,
      supportsTabWorkers: true,
      account: { state: 'unknown', id: null, name: null, identityType: null },
    },
    {
      id: 'p-trans-1',
      displayName: 'Trans-1',
      alias: 'Trans-1',
      browserName: 'Chrome',
      groupId: null,
      online: true,
      readyForTasks: true,
      supportsAgentBrowser: true,
      supportsTabWorkers: true,
      account: { state: 'unknown', id: null, name: null, identityType: null },
    },
  ];

  const host: PluginHostSdk = {
    pluginId: 'chrome-ocr-translate',
    pluginVersion: '0.1.307',
    dataDir,
    signal: ctrl.signal,
    log: () => {},
    storage: {
      openSqlite: (fileName) => {
        const db = createSqliteWrapper(path.join(dataDir, fileName));
        dbs.push(db);
        return db;
      },
    },
    events: { emit: () => {} },
    http: {
      registerRoute: (method, routePath, handler) => {
        routes.set(`${method.toUpperCase()} ${routePath}`, handler);
      },
    },
    capabilities: {
      register: (name, handler) => {
        capabilities.set(name, handler);
      },
      invoke: async (name, input, signal) => {
        const handler = capabilities.get(name);
        if (!handler) throw Error(`CAPABILITY_NOT_FOUND:${name}`);
        return await handler(input, { signal: signal ?? ctrl.signal });
      },
      list: () => Array.from(capabilities.keys()),
    },
    execution: { setParticipant: () => {} },
    profiles: { list: async () => profiles },
    workboard: {
      getBrowserConcurrency: () => 2,
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async (ids) => {
        const reservedIds: string[] = [];
        const busyIds: string[] = [];
        for (const id of ids) {
          if (reserved.has(id)) busyIds.push(id);
          else {
            reserved.add(id);
            reservedIds.push(id);
          }
        }
        return { reservedIds, busyIds };
      },
      releaseReservation: (ids) => {
        for (const id of ids) reserved.delete(id);
      },
    },
    browser: {
      withSession: options.withSession,
      listTabs: options.listTabs ?? (async () => []),
      closeTab: async () => true,
    },
    ...(options.workers ? { workers: options.workers } : {}),
    services: {
      registerDriver: (id, driver) => {
        registeredDrivers.set(id, driver);
      },
      unregisterDriver: (id) => {
        registeredDrivers.delete(id);
      },
      reportStatus: () => {},
      getReadyProfileIds: async (serviceId) => options.readyProfilesByService?.[serviceId] ?? [],
    },
    googleSheets: {
      parseSpreadsheetId: (raw) => raw,
      getSpreadsheetMeta: async () => ({ spreadsheetId: 's', title: 'S', sheets: [] }),
      readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
      appendRows: async () => ({}),
      batchUpdateCells: async () => ({}),
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
  };

  return {
    host,
    closeAll: () => {
      ctrl.abort();
      for (const db of dbs) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    },
  };
}

function createSyntheticLensPageSession(
  scenarios: Array<{
    readonly vsrid: string;
    readonly qfPayload: unknown;
    readonly overlayTokens: readonly string[];
    readonly hasTranslateBtn: boolean;
    readonly hasCopyBtn?: boolean;
  }>,
) {
  let currentUrl = 'https://www.google.com/search?q=good';
  const gotoUrls: string[] = [];
  const win = new Window({ url: currentUrl });
  patchHappyDomGeometry(win);

  let uploadCount = 0;
  let translateClicked = false;
  let totalWaitMs = 0;

  const qfResponsesByUrl = new Map<string, string>();
  const origFetch = async (input: string | URL | Request): Promise<Response> => {
    const reqUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = qfResponsesByUrl.get(reqUrl);
    if (body !== undefined) {
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };
  (win as unknown as { fetch: typeof origFetch }).fetch = origFetch;

  const renderSearchHome = (): void => {
    win.document.body.innerHTML = `
      <div role="button" aria-label="Search by image" tabindex="0">Search by image</div>
      <div id="lens-dialog">
        <input type="file" name="encoded_image" />
      </div>
    `;
  };

  const renderLensResult = (sc: (typeof scenarios)[number]): void => {
    const tokensHtml = sc.overlayTokens
      .map((t) => `<div role="button" tabindex="0">${t}</div>`)
      .join('');
    const translateHtml = sc.hasTranslateBtn
      ? `<button type="button" aria-label="Translate image">Translate image</button>`
      : '';
    const copyHtml = sc.hasCopyBtn
      ? `<button type="button" aria-label="Copy text">Copy text</button>`
      : '';
    win.document.body.innerHTML = `
      <button type="button" aria-label="Collapse Lensed image">Collapse Lensed image</button>
      <div role="button" aria-label="Search by image" style="display:none">Search by image</div>
      ${translateHtml}
      ${copyHtml}
      <div class="lens-overlay">${tokensHtml}</div>
    `;
    const collapseBtn = win.document.querySelector('button[aria-label="Collapse Lensed image"]');
    collapseBtn?.addEventListener('click', () => {
      const searchBtn = win.document.querySelector<HTMLElement>(
        'div[role="button"][aria-label="Search by image"]',
      );
      if (searchBtn) searchBtn.style.display = 'inline-block';
      if (!win.document.querySelector('input[name="encoded_image"]')) {
        const inp = win.document.createElement('input');
        inp.setAttribute('type', 'file');
        inp.setAttribute('name', 'encoded_image');
        win.document.body.appendChild(inp);
      }
    });
    const tBtn = win.document.querySelector('button[aria-label="Translate image"]');
    tBtn?.addEventListener('click', () => {
      translateClicked = true;
    });
  };

  renderSearchHome();

  const session: PluginBrowserSessionHandle = {
    profileId: 'p-lens-1',
    tabId: 401,
    reusedExistingTab: false,
    guard: () => {},
    onResponse: () => () => {},
    captureScreenshot: async () => new Uint8Array(),
    page: {
      url: () => currentUrl,
      title: async () => 'Google',
      content: async () => win.document.documentElement.outerHTML,
      isClosed: () => false,
      goto: async (u) => {
        gotoUrls.push(u);
        currentUrl = u;
        try {
          win.history.replaceState(null, '', u);
        } catch {
          // ignore cross-origin replaceState in test mock
        }
        renderSearchHome();
      },
      waitForTimeout: async (ms) => {
        totalWaitMs += ms;
      },
      evaluate: (async (fnArg: unknown, ...args: unknown[]) =>
        await withHappyDomGlobals(win, () => {
          if (typeof fnArg === 'function') {
            return (fnArg as (...a: unknown[]) => unknown)(...args);
          }
          if (typeof fnArg === 'string') {
            return new Function(`return (${fnArg})`)()(...args);
          }
          return undefined;
        })) as PluginBrowserSessionHandle['page']['evaluate'],
      setInputFiles: async () => {
        const sc = scenarios[uploadCount] ?? scenarios[scenarios.length - 1];
        uploadCount += 1;
        if (!sc) return;
        currentUrl = `https://www.google.com/search?vsrid=${sc.vsrid}&udm=26&lns_mode=un`;
        try {
          win.history.replaceState(null, '', currentUrl);
        } catch {
          // ignore
        }
        const qfUrl = `https://www.google.com/qfmetadata?vsrid=${sc.vsrid}`;
        qfResponsesByUrl.set(qfUrl, `)]}'\n\n${JSON.stringify(sc.qfPayload)}`);
        renderLensResult(sc);
        await (win as unknown as { fetch: (url: string) => Promise<Response> }).fetch(qfUrl);
      },
      click: async (selector) => {
        await withHappyDomGlobals(win, () => {
          const el = win.document.querySelector<HTMLElement>(selector);
          el?.click();
        });
      },
      fill: async () => {},
      press: async () => {},
      addInitScript: async (script) => {
        await withHappyDomGlobals(win, () => {
          if (typeof script === 'function') {
            (script as () => unknown)();
          } else if (typeof script === 'string' && script.trim()) {
            new Function(script)();
          }
        });
      },
      bringToFront: async () => {},
    },
  };

  return {
    session,
    getGotoUrls: () => [...gotoUrls],
    wasTranslateClicked: () => translateClicked,
    getTotalWaitMs: () => totalWaitMs,
    close: async () => {
      await win.happyDOM.close();
    },
  };
}

describe('Post-Exporter Pipeline Black-Box Acceptance (R1–R3)', () => {
  describe('R1: chrome-ocr-translate pure OCR, search?q=good reuse & blank fast-exit', () => {
    it('recognizes www.google.com/search?q=good and vsrid results while strictly rejecting search?q=hello', () => {
      expect(isGoogleLensUrl('https://www.google.com/search?q=good')).toBe(true);
      expect(isGoogleLensUrl('https://www.google.com/search?vsrid=abc123&udm=26&lns_mode=un')).toBe(
        true,
      );
      expect(isGoogleLensUrl('https://www.google.com/search?q=hello')).toBe(false);
      expect(isGoogleLensUrl('https://lens.google.com/')).toBe(true);

      expect(isGoogleLensUploadPageUrl('https://www.google.com/search?q=good')).toBe(true);
      expect(
        isGoogleLensUploadPageUrl('https://www.google.com/search?vsrid=abc123&udm=26&lns_mode=un'),
      ).toBe(false);
      expect(isGoogleLensUploadPageUrl('https://www.google.com/search?q=hello')).toBe(false);
    });

    it('runs skipTranslation: true across multiple images with 0 google-translate calls, pure ocrText, and same-tab reuse', async () => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bw-accept-r1-pure-'));
      let googleTranslateWorkerCalls = 0;
      let googleTranslateSessionCalls = 0;

      const makeQfPayload = (words: string[]) => [
        [null, null, [[[[null, [[words.map((w) => [null, w])]]]]]]],
      ];

      const lensMock = createSyntheticLensPageSession([
        {
          vsrid: 'vs_burmese_1',
          qfPayload: makeQfPayload(['မင်္ဂလာပါ', 'မြန်မာစာ']),
          overlayTokens: ['မင်္ဂလာပါ မြန်မာစာ'],
          hasTranslateBtn: true,
        },
        {
          vsrid: 'vs_burmese_2',
          qfPayload: makeQfPayload(['ကျေးဇူးတင်ပါတယ်']),
          overlayTokens: ['ကျေးဇူးတင်ပါတယ်'],
          hasTranslateBtn: true,
        },
      ]);

      const workers: PluginTabWorkerFacade = {
        isSupported: () => true,
        getActiveWorkers: () => [],
        ensure: async (opts) => {
          if (opts.workerKey === 'chrome-ocr-translate--lens') {
            throw new Error(
              'TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good',
            );
          }
          return {
            profileId: opts.profileId,
            tabId: 501,
            windowId: 1,
            url: 'https://translate.google.com/',
            title: 'Google Translate',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: true,
            created: false,
            close: async () => true,
            call: async <T = unknown>() => {
              googleTranslateWorkerCalls += 1;
              throw Error(
                'google-translate worker must NOT be called when skipTranslation is true',
              );
            },
          };
        },
        call: async (opts) => {
          if (opts.workerKey === 'chrome-ocr-translate--lens') {
            throw new Error(
              'TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good',
            );
          }
          googleTranslateWorkerCalls += 1;
          throw Error('google-translate worker must NOT be called when skipTranslation is true');
        },
      };

      const mock = createOcrAcceptanceMockHost(tmpRoot, {
        workers,
        readyProfilesByService: {
          'google-lens': ['p-lens-1'],
          'google-translate': ['p-trans-1'],
        },
        listTabs: async (profileId) =>
          profileId === 'p-lens-1'
            ? [
                {
                  tabId: 401,
                  windowId: 1,
                  url: lensMock.session.page.url(),
                  title: 'Google',
                  active: false,
                },
              ]
            : [],
        withSession: async (opts, fn) => {
          if (opts.initialUrl.includes('translate.google.com')) {
            googleTranslateSessionCalls += 1;
            throw Error('google-translate CDP session must NOT open when skipTranslation is true');
          }
          return await fn(lensMock.session);
        },
      });

      try {
        await chromeOcrPlugin.activate(mock.host);

        const img1 = makePngDataUrl('burmese-1');
        const img2 = makePngDataUrl('burmese-2');
        const res = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
          images: [img1, img2],
          provider: 'google-lens',
          targetLang: 'zh-CN',
          skipTranslation: true,
          fallbackToTranslateOnFailure: true,
          bypassCache: true,
        })) as {
          status: string;
          results: Array<{
            status: string;
            ocrText: string;
            translatedText: string;
            provider: string;
          }>;
        };

        expect(res.status).toBe('OK');
        expect(res.results).toHaveLength(2);
        expect(res.results[0]?.ocrText).toContain('မင်္ဂလာပါ');
        expect(res.results[0]?.translatedText).toBe('');
        expect(res.results[1]?.ocrText).toContain('ကျေးဇူးတင်ပါတယ်');
        expect(res.results[1]?.translatedText).toBe('');
        expect(lensMock.wasTranslateClicked()).toBe(false);
        expect(googleTranslateWorkerCalls).toBe(0);
        expect(googleTranslateSessionCalls).toBe(0);
        expect(lensMock.getGotoUrls().some((u) => u.includes('lens.google.com'))).toBe(false);

        // Cache isolation: __ocr_only__ entry must NOT satisfy a subsequent translation-enabled request
        const cachedOnly = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
          images: [img1],
          provider: 'google-lens',
          targetLang: 'zh-CN',
          skipTranslation: true,
          bypassCache: false,
        })) as { cacheHits: number; results: Array<{ translatedText: string; cached: boolean }> };
        expect(cachedOnly.cacheHits).toBe(1);
        expect(cachedOnly.results[0]?.cached).toBe(true);
        expect(cachedOnly.results[0]?.translatedText).toBe('');

        await chromeOcrPlugin.deactivate?.();
      } finally {
        await lensMock.close();
        mock.closeAll();
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('exits fast as NO_TEXT on blank images (<8s simulated wait) and never overwrites empty ocrText with translatedText', async () => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bw-accept-r1-blank-'));
      let googleTranslateCalls = 0;

      const blankMock = createSyntheticLensPageSession([
        {
          vsrid: 'vs_blank_4',
          qfPayload: [[null, null, [[[]]]]],
          overlayTokens: [],
          hasTranslateBtn: true,
          hasCopyBtn: false,
        },
      ]);

      const mock = createOcrAcceptanceMockHost(tmpRoot, {
        readyProfilesByService: {
          'google-lens': ['p-lens-1'],
          'google-translate': ['p-trans-1'],
        },
        withSession: async (opts, fn) => {
          if (opts.initialUrl.includes('translate.google.com')) {
            googleTranslateCalls += 1;
          }
          return await fn(blankMock.session);
        },
      });

      try {
        await chromeOcrPlugin.activate(mock.host);

        const blankRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
          images: [makePngDataUrl('blank-4')],
          provider: 'google-lens',
          targetLang: 'zh-CN',
          skipTranslation: true,
          bypassCache: true,
        })) as {
          status: string;
          results: Array<{
            status: string;
            outcomeKind?: string;
            ocrText: string;
            translatedText: string;
          }>;
        };

        expect(blankRes.status).toBe('OK');
        expect(blankRes.results[0]?.status).toBe('OK');
        expect(blankRes.results[0]?.outcomeKind).toBe('NO_TEXT');
        expect(blankRes.results[0]?.ocrText).toBe('');
        expect(blankRes.results[0]?.translatedText).toBe('');
        expect(blankMock.wasTranslateClicked()).toBe(false);
        expect(googleTranslateCalls).toBe(0);
        expect(blankMock.getTotalWaitMs()).toBeLessThan(8_000);

        // Also verify GoogleLensProvider never copies translatedText into ocrText when original OCR is empty
        const lens = new GoogleLensProvider();
        const win = new Window({ url: 'https://www.google.com/search?q=good' });
        patchHappyDomGeometry(win);
        let curUrl = 'https://www.google.com/search?q=good';
        win.document.body.innerHTML = `<input type="file" name="encoded_image" />`;
        const fakeSession: PluginBrowserSessionHandle = {
          profileId: 'p-lens-1',
          tabId: 409,
          reusedExistingTab: true,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => curUrl,
            title: async () => 'Google Lens',
            content: async () => win.document.documentElement.outerHTML,
            isClosed: () => false,
            goto: async (u) => {
              curUrl = u;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown, ...args: unknown[]) => {
              const src = String(fnArg);
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return { text: '仅有中文译文' };
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return { hasCopy: true, langLabel: '目标语言选择器，已选择中文（简体）' };
              }
              return await withHappyDomGlobals(win, () =>
                typeof fnArg === 'function'
                  ? (fnArg as (...a: unknown[]) => unknown)(...args)
                  : true,
              );
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              curUrl = 'https://www.google.com/search?vsrid=vs_trans_only&udm=26&lns_mode=un';
              win.document.body.innerHTML = `
                <button type="button" aria-label="Translate image">Translate image</button>
                <button type="button" aria-label="Copy text">Copy text</button>
              `;
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };

        const directOut = await lens.ocrImages({
          session: fakeSession,
          items: [{ source: 'mem://t1', tempFilePath: 'fake.png', contentHash: 'h1' }],
          sourceLang: 'auto',
          targetLang: 'zh-CN',
        });
        expect(directOut[0]?.status).toBe('OK');
        expect(directOut[0]?.translatedText).toBe('仅有中文译文');
        expect(directOut[0]?.ocrText).toBe('');
        await win.happyDOM.close();

        await chromeOcrPlugin.deactivate?.();
      } finally {
        await blankMock.close();
        mock.closeAll();
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('R2: AI Studio defaults, Burmese 12k budget, adaptive thinking fallback & router forwarding', () => {
    it('defaults SharedStudioSettingsSchema to gemini-3.8-flash + Low and accepts ExportEnrichOptions model overrides', () => {
      const defaults = SharedStudioSettingsSchema.parse({});
      expect(defaults.studioModelId).toBe('gemini-3.8-flash');
      expect(defaults.thinkingLevel).toBe('Low');

      const enrich = ExportEnrichOptionsSchema.parse({
        translateText: true,
        textTranslationEngine: 'ai-studio',
        aiStudioModelId: 'gemini-2.5-pro',
        aiStudioThinkingLevel: 'Medium',
        skipVideoCoverOcrWhenAudioEnabled: true,
      });
      expect(enrich.aiStudioModelId).toBe('gemini-2.5-pro');
      expect(enrich.aiStudioThinkingLevel).toBe('Medium');
      expect(enrich.skipVideoCoverOcrWhenAudioEnabled).toBe(true);
    });

    it('uses 12,000 audio char budget for Burmese-dominant transcripts vs 5,800 for non-Burmese', () => {
      const burmeseSentence = 'မင်္ဂလာပါ ခင်ဗျာ။ ';
      const burmeseTranscript = burmeseSentence.repeat(500);
      expect(burmeseTranscript.length).toBeGreaterThan(8_000);
      expect(burmeseTranscript.length).toBeLessThanOrEqual(12_000);

      const myPlan = segmentTextSafely({ text: burmeseTranscript, field: 'audio' });
      expect(myPlan.maxChars).toBe(12_000);
      expect(myPlan.segments).toHaveLength(1);

      const englishTranscript = 'This is a spoken English transcript sentence. '.repeat(200);
      expect(englishTranscript.length).toBeGreaterThan(8_000);
      expect(englishTranscript.length).toBeLessThan(11_000);

      const enPlan = segmentTextSafely({ text: englishTranscript, field: 'audio' });
      expect(enPlan.maxChars).toBe(5_800);
      expect(enPlan.segments.length).toBeGreaterThanOrEqual(2);
    });

    it('applies deterministic adaptive Thinking Level fallback matrix and skips cleanly when absent', async () => {
      const cases: Array<{
        readonly requested: 'Minimal' | 'Low' | 'Medium' | 'High';
        readonly available: readonly string[];
        readonly expectedSelected: string;
      }> = [
        { requested: 'Minimal', available: ['Low', 'Medium', 'High'], expectedSelected: 'Low' },
        { requested: 'Minimal', available: ['Medium', 'High'], expectedSelected: 'Medium' },
        { requested: 'Low', available: ['Medium', 'High'], expectedSelected: 'Medium' },
        { requested: 'Medium', available: ['Low', 'High'], expectedSelected: 'Low' },
        { requested: 'High', available: ['Medium', 'Low'], expectedSelected: 'Medium' },
      ];

      for (const tc of cases) {
        const win = new Window({ url: 'https://aistudio.google.com/prompts/new_chat' });
        patchHappyDomGeometry(win);
        win.document.body.innerHTML = `
          <button class="model-selector-card">gemini-3.8-flash</button>
          <div role="combobox" aria-label="Thinking Level">Unset</div>
          <div id="thinking-menu"></div>
          <button role="switch" aria-label="Grounding with Google Search" aria-checked="false"></button>
        `;
        const combo = win.document.querySelector('[role="combobox"][aria-label="Thinking Level"]');
        const menu = win.document.querySelector('#thinking-menu');
        combo?.addEventListener('click', () => {
          if (!menu) return;
          menu.innerHTML = tc.available.map((opt) => `<div role="option">${opt}</div>`).join('');
          for (const optEl of Array.from(menu.querySelectorAll('[role="option"]'))) {
            optEl.addEventListener('click', () => {
              if (combo) combo.textContent = optEl.textContent ?? '';
            });
          }
        });

        await withHappyDomGlobals(win, () => ensureThinkingAndSearch(tc.requested));
        expect(combo?.textContent?.trim()).toBe(tc.expectedSelected);
        await win.happyDOM.close();
      }

      // Model with no Thinking Level combobox at all must not throw
      const noComboWin = new Window({ url: 'https://aistudio.google.com/prompts/new_chat' });
      patchHappyDomGeometry(noComboWin);
      noComboWin.document.body.innerHTML = `
        <button class="model-selector-card">gemini-2.0-flash</button>
        <button role="switch" aria-label="Grounding with Google Search" aria-checked="false"></button>
      `;
      await expect(
        withHappyDomGlobals(noComboWin, () => ensureThinkingAndSearch('Low')),
      ).resolves.toMatchObject({
        requestedThinkingLevel: 'Low',
        actualThinkingLevel: null,
        skippedNoCombobox: true,
      });
      await noComboWin.happyDOM.close();
    });

    it('forwards aiStudioModelId and aiStudioThinkingLevel from translation-router with 0 Google Translate fallback', async () => {
      const aiCalls: Array<Record<string, unknown>> = [];
      let googleTranslateCalls = 0;

      const makeHost = (aiMode: 'ok' | 'fail'): PluginHostSdk =>
        ({
          pluginId: 'post-exporter',
          pluginVersion: '0.1.307',
          dataDir: os.tmpdir(),
          signal: new AbortController().signal,
          log: () => {},
          storage: {
            openSqlite: () => {
              throw Error('unused');
            },
          },
          events: { emit: () => {} },
          http: { registerRoute: () => {} },
          execution: { setParticipant: () => {} },
          profiles: { list: async () => [] },
          workboard: {
            getBrowserConcurrency: () => 1,
            sortTargetsOnlineFirst: (ids) => [...ids],
            tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
            releaseReservation: () => {},
          },
          browser: {
            withSession: async () => {
              throw Error('unused');
            },
            listTabs: async () => [],
            closeTab: async () => false,
          },
          services: {
            registerDriver: () => {},
            unregisterDriver: () => {},
            reportStatus: () => {},
            getReadyProfileIds: async (svc) => (svc === 'ai-studio' ? ['p-ai-1'] : ['p-gt-1']),
          },
          capabilities: {
            register: () => {},
            list: () =>
              aiMode === 'ok'
                ? ['ai-studio-workbench:translate-batch', 'chrome-ocr-translate:translate-text']
                : ['chrome-ocr-translate:translate-text'],
            invoke: async (cap, payload) => {
              if (cap === 'chrome-ocr-translate:translate-text') {
                googleTranslateCalls += 1;
                throw Error('Google Translate fallback must remain 0');
              }
              if (cap === 'ai-studio-workbench:translate-batch') {
                const req = payload as Record<string, unknown>;
                aiCalls.push(req);
                const texts = (req.texts as string[]) ?? [];
                return {
                  status: 'OK',
                  results: texts.map((t) => ({
                    sourceText: t,
                    status: 'OK',
                    translatedText: `译文:${t}`,
                  })),
                };
              }
              throw Error(`Unexpected capability: ${cap}`);
            },
          },
          googleSheets: {
            parseSpreadsheetId: (raw) => raw,
            getSpreadsheetMeta: async () => ({ spreadsheetId: 's', title: 'S', sheets: [] }),
            readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
            appendRows: async () => ({}),
            batchUpdateCells: async () => ({}),
            status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
          },
        }) as unknown as PluginHostSdk;

      const okRes = await translateBatchWithRouter({
        host: makeHost('ok'),
        texts: ['မင်္ဂလာပါ'],
        targetLang: 'zh-CN',
        engine: 'ai-studio',
        disallowGoogleFallback: true,
        context: 'post',
        availableCaps: new Set([
          'ai-studio-workbench:translate-batch',
          'chrome-ocr-translate:translate-text',
        ]),
        shouldProbeCap: true,
        signal: new AbortController().signal,
        aiStudioModelId: 'gemini-2.5-pro',
        aiStudioThinkingLevel: 'Medium',
      });

      expect(okRes.engineUsed).toBe('ai-studio');
      expect(okRes.translations).toEqual(['译文:မင်္ဂလာပါ']);
      expect(aiCalls).toHaveLength(1);
      expect(aiCalls[0]?.studioModelId).toBe('gemini-2.5-pro');
      expect(aiCalls[0]?.thinkingLevel).toBe('Medium');
      expect(googleTranslateCalls).toBe(0);

      const noFallbackRes = await translateBatchWithRouter({
        host: makeHost('fail'),
        texts: ['မင်္ဂလာပါ'],
        targetLang: 'zh-CN',
        engine: 'ai-studio',
        disallowGoogleFallback: true,
        context: 'audio',
        availableCaps: new Set(['chrome-ocr-translate:translate-text']),
        shouldProbeCap: true,
        signal: new AbortController().signal,
      });

      expect(noFallbackRes.engineUsed).toBe('none');
      expect(noFallbackRes.ranAny).toBe(false);
      expect(googleTranslateCalls).toBe(0);
    });
  });

  describe('R3: MP3 16kHz 64k mono, dateTo progress token, compact projection & /library/post-detail', () => {
    it('standardizes Colab & local-media-engine NotebookLM audio outputs to 16kHz 64k mono .mp3', () => {
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('libmp3lame');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('16000');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('64k');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('"preferredcodec": "mp3"');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('"--audio-format", "mp3"');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('audio/mpeg');
      expect(COLAB_BRIDGE_PY).toContain('nlm-colab-rpc');

      const localEngineSrc = readFileSync(
        path.resolve('plugins/notebooklm-transcriber/server/local-media-engine.ts'),
        'utf8',
      );
      expect(localEngineSrc).toContain('libmp3lame');
      expect(localEngineSrc).toContain('16000');
      expect(localEngineSrc).toContain('64k');
      expect(localEngineSrc).toContain("'--audio-format',\n              'mp3'");

      const workspacePipelineSrc = readFileSync(
        path.resolve('plugins/notebooklm-transcriber/server/workspace-pipeline.ts'),
        'utf8',
      );
      expect(workspacePipelineSrc).toContain("transcodeMode === 'audio-only' ? '.mp3' : '.mp4'");
    });

    it('runs runTaskBatchWithOps concurrently with maxConcurrency, streaming onItemResult, and .mp3 filenames', async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bw-accept-r3-batch-'));
      const db = createSqliteWrapper(path.join(tmpDir, 'plugin.sqlite'));
      try {
        const store = new NotebookLmStore(db);
        const streamedIds: string[] = [];
        const uploadedNames: string[] = [];
        let activeUploads = 0;
        let peakActiveUploads = 0;

        const mockHost = {
          pluginId: 'notebooklm-transcriber',
          pluginVersion: '0.1.307',
          dataDir: tmpDir,
          signal: new AbortController().signal,
          log: () => {},
          storage: { openSqlite: () => db },
          events: { emit: () => {} },
          http: { registerRoute: () => {} },
          capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
          execution: { setParticipant: () => {} },
          profiles: { list: async () => [] },
          workboard: {
            getBrowserConcurrency: () => 2,
            sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
            tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
            releaseReservation: () => {},
          },
          browser: {
            withSession: async () => {
              throw Error('unused');
            },
            listTabs: async () => [],
            closeTab: async () => false,
          },
          services: {
            registerDriver: () => {},
            unregisterDriver: () => {},
            reportStatus: () => {},
            getReadyProfileIds: async () => [],
          },
          googleSheets: {
            parseSpreadsheetId: (raw: string) => raw,
            getSpreadsheetMeta: async () => ({ spreadsheetId: 's', title: 'S', sheets: [] }),
            readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
            appendRows: async () => ({}),
            batchUpdateCells: async () => ({}),
            status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
          },
        } as unknown as PluginHostSdk;

        const ops: NotebookSessionOps = {
          getSourceSummary: async () => ({ totalSources: 0, sourceIds: [] }),
          pollSources: async () => [],
          prepareUploadSession: async () => ({
            sourceId: 'src_unused',
            uploadUrl: 'https://upload.example.com',
          }),
          waitForTranscript: async ({ sourceId }) => `Transcript for ${sourceId}`,
          getTranscript: async (sourceId) => `Transcript for ${sourceId}`,
          translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
          deleteSource: async () => {},
        };

        const batchRes = await runTaskBatchWithOps({
          host: mockHost,
          store,
          driver: {} as NotebookDriver,
          profileId: 'p-nlm-1',
          sessionNotebookId: 'nb_accept_1',
          sessionOps: ops,
          items: [
            { id: 'item_1', postUrl: 'https://www.facebook.com/reel/1', fileName: 'clip_one' },
            { id: 'item_2', postUrl: 'https://www.facebook.com/reel/2', fileName: 'clip_two' },
            { id: 'item_3', postUrl: 'https://www.facebook.com/reel/3', fileName: 'clip_three' },
          ],
          downloadEngine: 'local',
          transcodeMode: 'audio-only',
          enableTranslation: false,
          targetLang: 'zh-CN',
          autoDeleteSource: false,
          sourcePollTimeoutMs: 10_000,
          maxSourcesPerNotebook: 50,
          customPrompt: '',
          writeToSheet: false,
          signal: new AbortController().signal,
          maxConcurrency: 3,
          onItemResult: (itemRes) => {
            streamedIds.push(itemRes.itemId);
          },
          uploadMedia: async (p) => {
            uploadedNames.push(p.fileName);
            activeUploads += 1;
            peakActiveUploads = Math.max(peakActiveUploads, activeUploads);
            await new Promise((r) => setTimeout(r, 25));
            activeUploads -= 1;
            return {
              sourceId: `src_${p.itemLabel}`,
              engineUsed: 'local',
              backendLabel: 'local-yt-dlp',
            };
          },
        });

        expect(batchRes.gateError).toBeUndefined();
        expect(batchRes.results).toHaveLength(3);
        expect(batchRes.results.every((r) => r.status === 'completed')).toBe(true);
        expect(streamedIds.sort()).toEqual(['item_1', 'item_2', 'item_3']);
        expect(peakActiveUploads).toBeGreaterThanOrEqual(2);
        expect(uploadedNames.every((name) => name.endsWith('.mp3'))).toBe(true);
      } finally {
        db.close();
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('emits advancing onProgress progressToken even when dateTo filters newer posts (acceptedCount === 0)', async () => {
      const progressEvents: Array<{
        readonly extractedCount: number;
        readonly progressToken?: string;
      }> = [];
      let scrollRound = 0;

      const makeIgPacket = (items: Array<{ id: string; code: string; takenAtSec: number }>) => ({
        data: {
          xdt_api__v1__feed__user_timeline_graphql_connection: {
            page_info: { has_next_page: scrollRound < 2 },
            edges: items.map((it) => ({
              node: {
                pk: it.id,
                code: it.code,
                taken_at: it.takenAtSec,
                media_type: 1,
                like_count: 10,
                comment_count: 1,
                caption: { text: `Post ${it.code}` },
                user: { pk: 'u100', username: 'target_creator' },
              },
            })),
          },
        },
      });

      let cursor = 0;
      const packetQueue: Array<{
        readonly seq: number;
        readonly url: string;
        readonly status: number;
        readonly rawText: string;
      }> = [
        {
          seq: 1,
          url: 'https://www.instagram.com/graphql/query',
          status: 200,
          rawText: JSON.stringify(
            makeIgPacket([
              { id: '101', code: 'New1', takenAtSec: Math.floor(Date.UTC(2026, 11, 20) / 1000) },
              { id: '102', code: 'New2', takenAtSec: Math.floor(Date.UTC(2026, 11, 19) / 1000) },
            ]),
          ),
        },
      ];

      const handle: PluginTabWorkerHandle = {
        profileId: 'p1',
        tabId: 77,
        windowId: 1,
        url: 'https://www.instagram.com/target_creator/',
        title: 'IG',
        workerKey: 'post-exporter-ig',
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T>(method: string, params?: unknown): Promise<T> => {
          if (method === 'installInterceptor') {
            return { ok: true, patched: true, bufferedCount: 0 } as T;
          }
          if (method === 'readSsrAndGate') {
            return {
              url: 'https://www.instagram.com/target_creator/',
              title: 'IG',
              gate: { status: 'OK' },
              scripts: [],
            } as T;
          }
          if (method === 'drainPackets') {
            const from = Number((params as { cursor?: number })?.cursor ?? 0);
            const slice = packetQueue.filter((p) => p.seq > from);
            cursor = packetQueue[packetQueue.length - 1]?.seq ?? from;
            return { packets: slice, nextCursor: cursor } as T;
          }
          if (method === 'scrollStep' || method === 'scrollAndDrainStep') {
            scrollRound += 1;
            if (scrollRound === 1) {
              packetQueue.push({
                seq: 2,
                url: 'https://www.instagram.com/graphql/query',
                status: 200,
                rawText: JSON.stringify(
                  makeIgPacket([
                    {
                      id: '103',
                      code: 'New3',
                      takenAtSec: Math.floor(Date.UTC(2026, 11, 18) / 1000),
                    },
                  ]),
                ),
              });
            } else if (scrollRound === 2) {
              packetQueue.push({
                seq: 3,
                url: 'https://www.instagram.com/graphql/query',
                status: 200,
                rawText: JSON.stringify(
                  makeIgPacket([
                    {
                      id: '104',
                      code: 'InWindow',
                      takenAtSec: Math.floor(Date.UTC(2026, 11, 10) / 1000),
                    },
                  ]),
                ),
              });
            }
            if (method === 'scrollAndDrainStep') {
              const from = Number((params as { cursor?: number })?.cursor ?? 0);
              const slice = packetQueue.filter((p) => p.seq > from);
              cursor = packetQueue[packetQueue.length - 1]?.seq ?? from;
              return {
                scroll: {
                  scrollY: scrollRound * 900,
                  scrollHeight: 5000,
                  viewportHeight: 900,
                  inFlightRequests: 0,
                },
                ssrAndGate: {
                  url: 'https://www.instagram.com/target_creator/',
                  title: 'IG',
                  gate: { status: 'OK' },
                  scripts: [],
                },
                drained: {
                  packets: slice,
                  nextCursor: cursor,
                },
              } as T;
            }
            return {
              scrollY: scrollRound * 900,
              scrollHeight: 5000,
              viewportHeight: 900,
              inFlightRequests: 0,
            } as T;
          }
          throw Error(`Unexpected worker call: ${method}`);
        },
      };

      const res = await extractPlatformWithTabWorker({
        platform: 'instagram',
        mode: 'profile',
        targetUrl: 'https://www.instagram.com/target_creator/',
        dateFromMs: Date.UTC(2026, 11, 1),
        dateToMs: Date.UTC(2026, 11, 15),
        maxCount: 20,
        handle,
        signal: new AbortController().signal,
        timing: { initialSettleMs: 0, scrollWaitMs: 0 },
        onProgress: ((extractedCount: number, progressToken?: string) => {
          progressEvents.push({ extractedCount, progressToken });
        }) as (extractedCount: number) => void,
      });

      expect(res.status).toBe('OK');
      expect(res.posts.map((p) => p.postId)).toEqual(['104']);

      const zeroCountTokens = progressEvents
        .filter((ev) => ev.extractedCount === 0)
        .map((ev) => ev.progressToken)
        .filter((tok): tok is string => typeof tok === 'string' && tok.length > 0);
      expect(zeroCountTokens.length).toBeGreaterThanOrEqual(2);
      expect(new Set(zeroCountTokens).size).toBeGreaterThanOrEqual(2);
    });

    it('uses Hybrid dynamic-doc_id FB GraphQL cursor pagination and falls back cleanly to DOM scroll on RPC failure', async () => {
      const tpl = captureFbTimelineTemplateFromBody(
        'https://www.facebook.com/api/graphql/',
        new URLSearchParams({
          fb_api_req_friendly_name: 'ProfileCometTimelineFeedRefetchQuery',
          doc_id: '987654321012345',
          variables: JSON.stringify({ id: '100064599135258', count: 5, cursor: null }),
        }).toString(),
      );
      expect(tpl?.docId).toBe('987654321012345');
      expect(tpl?.pageId).toBe('100064599135258');

      expect(
        captureFbTimelineTemplateFromBody(
          'https://www.facebook.com/api/graphql/',
          new URLSearchParams({
            fb_api_req_friendly_name: 'SomeOtherQuery',
            doc_id: '111',
            variables: '{}',
          }).toString(),
        ),
      ).toBeNull();

      expect(
        extractFbPageInfoFromRawNdjson(
          [
            'for (;;);{"data":{"node":{"feedback":{"comments":{"page_info":{"has_next_page":true,"end_cursor":"comment_noise_cursor"}}}}}}',
            '{"label":"ProfileCometTimelineFeedRefetchQuery$defer$page_info","data":{"timeline_list_feed_units":{"page_info":{"has_next_page":true,"end_cursor":"cur_page_2"}}}}',
          ].join('\n'),
        ),
      ).toEqual({ hasNextPage: true, endCursor: 'cur_page_2' });
      expect(checkFbGraphqlErrors('{"errors":[{"message":"Rate limited"}]}')).toBe('Rate limited');

      const makeStory = (postId: string, epochSec: number) => ({
        __typename: 'Story',
        id: `story_${postId}`,
        post_id: postId,
        url: `https://www.facebook.com/testpage/posts/${postId}`,
        creation_time: epochSec,
        attached_story: null,
        message: { text: `FB Post ${postId}` },
      });

      const dateFromMs = Date.UTC(2026, 9, 1);
      const dateToMs = Date.UTC(2026, 9, 25);
      const inWin1 = Math.floor(Date.UTC(2026, 9, 20) / 1000);
      const inWin2 = Math.floor(Date.UTC(2026, 9, 12) / 1000);
      const newerTop = Math.floor(Date.UTC(2026, 11, 1) / 1000);

      // Subcase A: GraphQL cursor pagination collects multi-page posts directly, falling back to scroll only on failure
      let gqlRound = 0;
      let scrollCalls = 0;
      const cursorsSent: Array<string | null> = [];

      const handle: PluginTabWorkerHandle = {
        profileId: 'p-fb',
        tabId: 801,
        windowId: 1,
        url: 'https://www.facebook.com/testpage/',
        title: 'FB',
        workerKey: 'post-exporter-fb',
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T>(method: string, params?: unknown): Promise<T> => {
          if (method === 'installInterceptor') {
            return { ok: true, patched: true, bufferedCount: 0 } as T;
          }
          if (method === 'readSsrAndGate') {
            return {
              url: 'https://www.facebook.com/testpage/',
              title: 'Test Page',
              gate: { status: 'OK' },
              scripts: [JSON.stringify({ data: { node: makeStory('fb_top_new', newerTop) } })],
            } as T;
          }
          if (method === 'drainPackets') {
            return { packets: [], nextCursor: 0 } as T;
          }
          if (method === 'scrollAndDrainStep') {
            scrollCalls += 1;
            const fallbackPackets =
              scrollCalls === 2
                ? [
                    {
                      seq: 99,
                      url: 'https://www.facebook.com/api/graphql/',
                      status: 200,
                      rawText: JSON.stringify({
                        data: { node: makeStory('fb_scroll_fallback', inWin2) },
                      }),
                    },
                  ]
                : [];
            return {
              scroll: {
                scrollY: scrollCalls * 1200,
                scrollHeight: 6000,
                viewportHeight: 900,
                inFlightRequests: 0,
              },
              ssrAndGate: {
                url: 'https://www.facebook.com/testpage/',
                title: 'Test Page',
                gate: { status: 'OK' },
                scripts: [],
              },
              drained: { packets: fallbackPackets, nextCursor: scrollCalls },
            } as T;
          }
          if (method === 'readFbTimelineTemplate') {
            return { ready: true, docId: '987654321012345', pageId: '100064599135258' } as T;
          }
          if (method === 'fetchFbTimelineCursorPage') {
            gqlRound += 1;
            const reqParams = params as { cursor?: string | null };
            cursorsSent.push(reqParams.cursor ?? null);
            if (gqlRound === 1) {
              return {
                ok: true,
                packets: [
                  {
                    seq: 0,
                    url: 'https://www.facebook.com/api/graphql/',
                    status: 200,
                    rawText: JSON.stringify({ data: { node: makeStory('fb_gql_page1', inWin1) } }),
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: 'cur_next_1' },
              } as T;
            }
            // Page 2 simulates transient GraphQL HTTP failure -> seamless DOM scroll fallback!
            return {
              ok: false,
              packets: [],
              pageInfo: { hasNextPage: false, endCursor: null },
              error: 'FB_GRAPHQL_HTTP_400',
            } as T;
          }
          throw Error(`Unexpected method: ${method}`);
        },
      };

      const fbRes = await extractPlatformWithTabWorker({
        platform: 'facebook',
        mode: 'profile',
        targetUrl: 'https://www.facebook.com/testpage/',
        dateFromMs,
        dateToMs,
        maxCount: 10,
        handle,
        signal: new AbortController().signal,
        timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      });

      expect(fbRes.status).toBe('OK');
      expect(cursorsSent).toEqual([null, 'cur_next_1']);
      expect(fbRes.posts.map((p) => p.postId)).toEqual(['fb_gql_page1', 'fb_scroll_fallback']);
      expect(scrollCalls).toBeGreaterThanOrEqual(2);
    });

    it('preserves search accuracy in compact projection and returns full text via GET /library/post-detail', async () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'bw-accept-r3-compact-'));
      let rawDb: DatabaseSync | null = null;
      try {
        const dbPath = path.join(tmpDir, 'plugin.sqlite');
        rawDb = new DatabaseSync(dbPath);
        const db = {
          exec: (sql: string) => rawDb?.exec(sql),
          prepare: (sql: string) => {
            if (!rawDb) throw Error('DB_CLOSED');
            const stmt = rawDb.prepare(sql);
            return {
              run: (...params: unknown[]) => {
                const info = stmt.run(...(params as []));
                return {
                  changes: Number(info.changes),
                  lastInsertRowid: Number(info.lastInsertRowid),
                };
              },
              get: (...params: unknown[]) =>
                stmt.get(...(params as [])) as Record<string, unknown> | undefined,
              all: (...params: unknown[]) =>
                stmt.all(...(params as [])) as Array<Record<string, unknown>>,
            };
          },
          close: () => rawDb?.close(),
        } as unknown as PluginSqliteDatabase;

        const scope = computeAccountScopeHash('reader-acceptance@example.com');
        const libraryStore = new PostLibraryStore(db, { dataDir: tmpDir });
        const legacyStore = new PostExporterStore(db);
        const metrics = new LibraryRequestMetricsTracker();
        const thumbProxy = new LibraryThumbProxy(tmpDir, metrics);
        const routes = new Map<string, PluginHttpHandler>();

        const host = {
          pluginId: 'post-exporter',
          pluginVersion: '0.1.307',
          dataDir: tmpDir,
          signal: new AbortController().signal,
          log: () => {},
          storage: { openSqlite: () => db },
          events: { emit: () => {} },
          http: {
            registerRoute: (method: string, routePath: string, handler: PluginHttpHandler) => {
              routes.set(`${method.toUpperCase()} ${routePath}`, handler);
            },
          },
          capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
          execution: { setParticipant: () => {} },
          profiles: { list: async () => [] },
          workboard: {
            getBrowserConcurrency: () => 1,
            sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
            tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
            releaseReservation: () => {},
          },
          browser: {
            withSession: async () => {
              throw Error('unused');
            },
            listTabs: async () => [],
            closeTab: async () => false,
          },
          services: {
            registerDriver: () => {},
            unregisterDriver: () => {},
            reportStatus: () => {},
            getReadyProfileIds: async () => [],
          },
          googleSheets: {
            parseSpreadsheetId: (raw: string) => raw,
            getSpreadsheetMeta: async () => ({ spreadsheetId: 'M1', title: 'M1', sheets: [] }),
            readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
            appendRows: async () => ({}),
            batchUpdateCells: async () => ({}),
            status: async () => ({
              authorized: true,
              authorizedEmail: 'reader-acceptance@example.com',
              lastError: null,
            }),
          },
        } as unknown as PluginHostSdk;

        const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
        registerLibraryRoutes({
          host,
          libraryStore,
          syncService,
          thumbProxy,
          metrics,
          legacyStore,
          isLegacyRunning: () => false,
        });

        const colMap = LibraryColumnMappingSchema.parse({});
        const dir = libraryStore.upsertDirectory({
          accountScope: scope,
          name: 'AcceptanceDir',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_ACCEPT/edit#gid=0',
          spreadsheetId: 'MASTER_ACCEPT',
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: colMap,
          setActive: true,
        });
        libraryStore.replaceDirectoryPages({
          accountScope: scope,
          directoryId: dir.id,
          spreadsheetId: dir.spreadsheetId,
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: colMap,
          syncedAtMs: Date.now(),
          pages: [
            {
              sheetRowNumber: 2,
              platform: 'facebook',
              pageName: 'TestPage',
              pageNameZh: '测试专页',
              pageUrl: 'https://www.facebook.com/testpage',
              canonicalPageKey: 'facebook:testpage',
              avatarUrl: '',
              followersRaw: '10K',
              followersCount: 10_000,
              faction: '',
              pageType: 'KOL',
              subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_ACCEPT/edit#gid=0',
              subSheetSpreadsheetId: 'SUB_ACCEPT',
              subSheetGid: 0,
              subSheetTitle: 'Posts',
              subBindingSignature: 'SUB_ACCEPT:gid:0',
              rating: '',
              notes: '',
              collector: '',
              masterLastExportDate: '',
              masterPostCount: null,
              masterPostCountRaw: '',
              reviewNotes: '',
            },
          ],
        });
        const page = libraryStore.listPages({ accountScope: scope, directoryId: dir.id })[0];
        expect(page).toBeDefined();
        if (!page) return;

        const deepAudioText = `${'Original spoken audio transcript segment '.repeat(35)}AUDIO_ORIGIN_END`;
        const deepAudioTextZh = `${'前段音频中文译文铺垫 '.repeat(75)}UNIQUE_MID_BODY_TOKEN_987${' 后段音频总结陈述'.repeat(60)}`;
        const deepContentText = `${'正文首段介绍 '.repeat(70)}正文结尾内容`;
        expect(deepAudioText.length).toBeGreaterThan(1_100);
        expect(deepAudioTextZh.length).toBeGreaterThan(1_100);

        const seedRows: UpsertSubSheetPostInput[] = [
          {
            sheetRowNumber: 2,
            platform: 'facebook',
            postId: 'POST_DEEP_1',
            canonicalPostKey: 'pid:facebook:POST_DEEP_1',
            postUrl: 'https://www.facebook.com/testpage/posts/1001',
            publishedAtText: '2026-12-10',
            publishedAtEpochMs: Date.UTC(2026, 11, 10, 12, 0, 0),
            imageUrl: '',
            likesCount: 250,
            commentsCount: 25,
            sharesCount: 5,
            viewsCount: 1200,
            contentText: deepContentText,
            contentTextZh: '中文译文正文',
            ocrText: '',
            ocrTextZh: '',
            audioText: deepAudioText,
            audioTextZh: deepAudioTextZh,
            postType: '短视频',
            originType: '',
            editedStatus: '',
            authorId: '',
            topicCategory: '',
            reviewNotes: '',
            audioState: 'ready',
            hasZhCopy: true,
            rowFingerprint: 'fp_deep_1',
          },
          {
            sheetRowNumber: 3,
            platform: 'facebook',
            postId: 'POST_OTHER_2',
            canonicalPostKey: 'pid:facebook:POST_OTHER_2',
            postUrl: 'https://www.facebook.com/testpage/posts/1002',
            publishedAtText: '2026-12-09',
            publishedAtEpochMs: Date.UTC(2026, 11, 9, 12, 0, 0),
            imageUrl: '',
            likesCount: 80,
            commentsCount: 4,
            sharesCount: 1,
            viewsCount: 400,
            contentText: '普通短贴文',
            contentTextZh: '普通中文',
            ocrText: '',
            ocrTextZh: '',
            audioText: '',
            audioTextZh: '',
            postType: '图文',
            originType: '',
            editedStatus: '',
            authorId: '',
            topicCategory: '',
            reviewNotes: '',
            audioState: 'missing',
            hasZhCopy: true,
            rowFingerprint: 'fp_other_2',
          },
        ];

        const seeded = libraryStore.replacePagePosts({
          guard: {
            accountScope: page.accountScope,
            directoryId: page.directoryId,
            pageId: page.id,
            subSheetSpreadsheetId: page.subSheetSpreadsheetId,
            subSheetGid: page.subSheetGid,
            subBindingSignature: page.subBindingSignature,
            bindingGeneration: page.bindingGeneration,
          },
          subSpreadsheetId: page.subSheetSpreadsheetId,
          subSheetGid: page.subSheetGid,
          subSheetTitle: page.subSheetTitle,
          posts: seedRows,
          syncedAtMs: Date.now(),
        });
        expect(seeded.committed).toBe(true);

        // 1. Default queryPosts returns full text for TS callers
        const fullRes = libraryStore.queryPosts({
          accountScope: scope,
          directoryId: dir.id,
          search: 'UNIQUE_MID_BODY_TOKEN_987',
        });
        expect(fullRes.total).toBe(1);
        expect(fullRes.posts[0]?.audioText).toBe(deepAudioText);

        // 2. Compact queryPosts preserves exact search hits & snippets while truncating large card fields
        const compactRes = libraryStore.queryPosts({
          accountScope: scope,
          directoryId: dir.id,
          search: 'UNIQUE_MID_BODY_TOKEN_987',
          projection: 'compact',
        });
        expect(compactRes.total).toBe(fullRes.total);
        expect(compactRes.searchFieldCounts).toEqual(fullRes.searchFieldCounts);
        expect(compactRes.posts[0]?.postId).toBe('POST_DEEP_1');
        expect(compactRes.posts[0]?.searchHit?.snippet).toContain('UNIQUE_MID_BODY_TOKEN_987');
        expect(compactRes.posts[0]?.audioText.length).toBeLessThanOrEqual(280);
        expect(compactRes.posts[0]?.audioTextZh.length).toBeLessThanOrEqual(280);
        expect(compactRes.posts[0]?.contentText.length).toBeLessThanOrEqual(280);

        const targetPostRowId = compactRes.posts[0]?.id ?? '';
        expect(targetPostRowId).not.toBe('');

        // 3. HTTP GET /library/posts?projection=compact vs GET /library/post-detail
        const listRoute = routes.get('GET /library/posts');
        const detailRoute = routes.get('GET /library/post-detail');
        expect(listRoute).toBeDefined();
        expect(detailRoute).toBeDefined();
        if (!listRoute || !detailRoute) return;

        const listHttpRes = (await listRoute({
          method: 'GET',
          path: '/library/posts',
          query: {
            directoryId: dir.id,
            projection: 'compact',
            search: 'UNIQUE_MID_BODY_TOKEN_987',
          },
          body: undefined,
        })) as {
          posts: Array<{
            id: string;
            audioText: string;
            audioTextZh: string;
            searchHit?: { snippet: string };
          }>;
        };
        expect(listHttpRes.posts).toHaveLength(1);
        expect(listHttpRes.posts[0]?.audioText.length).toBeLessThanOrEqual(280);
        expect(listHttpRes.posts[0]?.audioTextZh.length).toBeLessThanOrEqual(280);
        expect(listHttpRes.posts[0]?.searchHit?.snippet).toContain('UNIQUE_MID_BODY_TOKEN_987');

        const detailHttpRaw = await detailRoute({
          method: 'GET',
          path: '/library/post-detail',
          query: {
            directoryId: dir.id,
            postRowId: targetPostRowId,
          },
          body: undefined,
        });
        const detailBody =
          detailHttpRaw && typeof detailHttpRaw === 'object' && 'body' in detailHttpRaw
            ? (
                detailHttpRaw as {
                  body: {
                    post?: { audioText?: string; audioTextZh?: string; contentText?: string };
                  };
                }
              ).body
            : (detailHttpRaw as {
                post?: { audioText?: string; audioTextZh?: string; contentText?: string };
              });
        expect(detailBody.post?.audioText).toBe(deepAudioText);
        expect(detailBody.post?.audioTextZh).toBe(deepAudioTextZh);
        expect(detailBody.post?.contentText).toBe(deepContentText);

        const missingDetailRaw = (await detailRoute({
          method: 'GET',
          path: '/library/post-detail',
          query: {
            directoryId: dir.id,
            postRowId: 'non_existent_row_id',
          },
          body: undefined,
        })) as { status?: number };
        expect(missingDetailRaw.status).toBe(404);
      } finally {
        try {
          rawDb?.close();
        } catch {
          // ignore
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('declares every registered capability across all plugins/*/server/index.ts in each plugin.manifest.json', () => {
      const pluginsRoot = path.resolve('plugins');
      const entries = readdirSync(pluginsRoot, { withFileTypes: true }).filter(
        (d) => d.isDirectory() && !d.name.startsWith('_'),
      );
      expect(entries.length).toBeGreaterThanOrEqual(6);

      const capCallRe = /capabilities\.register\(\s*(['"`])([^'"`]+)\1/g;
      for (const dir of entries) {
        const pluginDir = path.join(pluginsRoot, dir.name);
        const manifestPath = path.join(pluginDir, 'plugin.manifest.json');
        const serverIndexPath = path.join(pluginDir, 'server', 'index.ts');
        if (!existsSync(manifestPath) || !existsSync(serverIndexPath)) continue;

        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          readonly capabilities?: ReadonlyArray<string | { readonly id: string }>;
        };
        const declared = new Set(
          (manifest.capabilities ?? []).map((item) => (typeof item === 'string' ? item : item.id)),
        );

        const serverSrc = readFileSync(serverIndexPath, 'utf8');
        const registered: string[] = [];
        for (const match of serverSrc.matchAll(capCallRe)) {
          const capId = match[2];
          if (capId) registered.push(capId);
        }

        for (const capId of registered) {
          expect(
            declared.has(capId),
            `${dir.name}/server/index.ts registers "${capId}" which is missing from ${dir.name}/plugin.manifest.json "capabilities"`,
          ).toBe(true);
        }
      }
    });
  });
});
