import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { OcrCacheStore } from '../plugins/chrome-ocr-translate/server/cache-store.js';
import {
  detectImageFormat,
  fetchAndValidateImage,
  withMaterializedTempImages,
} from '../plugins/chrome-ocr-translate/server/image-fetcher.js';
import pluginModule from '../plugins/chrome-ocr-translate/server/index.js';
import {
  extractLensOriginalTextBeforeTranslate,
  isAiModeReplyText,
  readLensOverlayTokens,
  safeClickLensControl,
} from '../plugins/chrome-ocr-translate/server/providers/google-lens-dom.js';
import {
  LENS_CARRIER_CONSECUTIVE_FAILURE_LIMIT,
  executeOcrBatchWithSlots,
} from '../plugins/chrome-ocr-translate/server/ocr-batch-runner.js';
import {
  GoogleLensProvider,
  isGoogleLensUploadPageUrl,
  isGoogleLensUrl,
  isTargetLanguageSelectorLabel,
  matchesExpectedTargetScript,
} from '../plugins/chrome-ocr-translate/server/providers/google-lens-provider.js';
import {
  extractVsridFromUrl,
  isDebuggerDetachedError,
  parseQfmetadataFromHtml,
  parseQfmetadataPayload,
  pollQfmetadataForUpload,
  readQfmetadataRingBaseline,
  vsridsMatch,
} from '../plugins/chrome-ocr-translate/server/providers/lens-fast-ocr-helper.js';
import {
  detectVerificationGate,
  parseBatchexecuteMkEwbc,
  parseBatchexecuteMkEwbcs,
  parseBatchexecuteMkEwbcsIndexed,
  parseBatchexecuteWqWdpb,
} from '../plugins/chrome-ocr-translate/server/providers/google-translate-provider.js';
import { OcrTranslateService } from '../plugins/chrome-ocr-translate/server/service.js';
import { DEFAULT_PLUGIN_SETTINGS } from '../plugins/chrome-ocr-translate/server/types.js';
import {
  PluginManifestSchema,
  type BrowserServiceId,
  type PluginBrowserResponseSnapshot,
  type PluginBrowserServiceDriver,
  type PluginBrowserSessionHandle,
  type PluginBrowserSessionOptions,
  type PluginBrowserTabInfo,
  type PluginCapabilityHandler,
  type PluginHostSdk,
  type PluginHttpHandler,
  type PluginProfileSummary,
  type PluginServicesFacade,
  type PluginSqliteDatabase,
  type PluginTabWorkerFacade,
} from '../src/shared/plugin-sdk.js';
import { readFile } from 'node:fs/promises';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_MAGIC = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const GIF_MAGIC = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

function createSqliteWrapper(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => stmt.run(...(params as Array<string | number | null | Uint8Array>)),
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

function createMockHost(
  dataDir: string,
  options?: {
    profiles?: PluginProfileSummary[];
    withSession?: (
      opts: PluginBrowserSessionOptions,
      fn: (session: PluginBrowserSessionHandle) => Promise<unknown>,
    ) => Promise<unknown>;
    listTabs?: (profileId: string) => Promise<PluginBrowserTabInfo[]>;
    closeTab?: (profileId: string, tabId: number) => Promise<boolean>;
    workers?: PluginTabWorkerFacade;
    readyProfilesByService?: Partial<Record<string, string[]>>;
    onLog?: (level: string, event: string, data?: Record<string, unknown>) => void;
  },
) {
  const ctrl = new AbortController();
  const capabilities = new Map<string, PluginCapabilityHandler>();
  const routes = new Map<string, PluginHttpHandler>();
  const emittedEvents: string[] = [];
  const dbs: PluginSqliteDatabase[] = [];
  const reserved = new Set<string>();
  const reserveCalls: string[][] = [];
  const closedTabs: Array<{ profileId: string; tabId: number }> = [];
  const registeredDrivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
  const reportedStatuses: Array<Parameters<PluginServicesFacade['reportStatus']>[0]> = [];
  const profiles: PluginProfileSummary[] = options?.profiles ?? [
    {
      id: 'p-004',
      displayName: '004',
      alias: '004',
      browserName: 'Chrome 004',
      groupId: null,
      online: true,
      readyForTasks: true,
      supportsAgentBrowser: true,
      account: { state: 'logged-in', id: '1000', name: 'Tester', identityType: null },
    },
  ];

  const host: PluginHostSdk = {
    pluginId: 'chrome-ocr-translate',
    pluginVersion: '1.0.0',
    dataDir,
    signal: ctrl.signal,
    storage: {
      openSqlite: (filename = 'plugin.sqlite') => {
        const db = createSqliteWrapper(path.join(dataDir, filename));
        dbs.push(db);
        return db;
      },
    },
    profiles: {
      list: async (opts) => (opts?.onlineOnly ? profiles.filter((p) => p.online) : [...profiles]),
    },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: () => {
        throw Error('NOT_USED');
      },
      sortTargetsOnlineFirst: (ids) => {
        const online = ids.filter((id) => profiles.find((p) => p.id === id)?.online);
        const offline = ids.filter((id) => !online.includes(id));
        return [...online, ...offline];
      },
      tryReserve: async (ids) => {
        reserveCalls.push([...ids]);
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
      runSoldier: async () => {
        throw Error('NOT_USED');
      },
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      ...(options?.listTabs ? { listTabs: options.listTabs } : {}),
      closeTab: async (profileId, tabId) => {
        closedTabs.push({ profileId, tabId });
        if (options?.closeTab) {
          return await options.closeTab(profileId, tabId);
        }
        return true;
      },
      withSession: async (opts, fn) => {
        if (!options?.withSession) throw Error('WITH_SESSION_NOT_MOCKED');
        return (await options.withSession(
          opts,
          fn as (s: PluginBrowserSessionHandle) => Promise<unknown>,
        )) as never;
      },
    },
    ...(options?.workers ? { workers: options.workers } : {}),
    services: {
      registerDriver: (serviceId, driver) => {
        registeredDrivers.set(serviceId, driver);
      },
      unregisterDriver: (serviceId) => {
        registeredDrivers.delete(serviceId);
      },
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async (serviceId) => {
        return [...(options?.readyProfilesByService?.[String(serviceId)] ?? [])];
      },
      reportStatus: (input) => {
        reportedStatuses.push(input);
      },
      toggle: async () => {
        throw Error('NOT_USED');
      },
      recheck: async () => {
        throw Error('NOT_USED');
      },
    },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
      parseSpreadsheetId: () => '',
      getSpreadsheetMeta: async () => ({ spreadsheetId: '', title: '', sheets: [] }),
      readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
      ensureSheetTab: async () => ({ sheetId: 0, created: false }),
      appendRows: async () => {},
      batchUpdateCells: async () => {},
    },
    imageHost: {
      uploadDataUrlOrUrl: async () => null,
    },
    capabilities: {
      register: (id, handler) => {
        capabilities.set(id, handler);
      },
      invoke: async (id, input, signal) => {
        const h = capabilities.get(id);
        if (!h) throw Error(`CAPABILITY_NOT_FOUND:${id}`);
        return await h(input, { signal: signal ?? ctrl.signal, callerPluginId: 'test' });
      },
      list: () => [],
    },
    http: {
      registerRoute: (method, subPath, handler) => {
        routes.set(`${method}:${subPath}`, handler);
      },
    },
    events: {
      emit: (reason) => {
        if (reason) emittedEvents.push(reason);
      },
    },
    execution: {
      setParticipant: () => {},
    },
    log: (level, event, data) => {
      options?.onLog?.(level, event, data);
    },
  };

  return {
    host,
    capabilities,
    routes,
    emittedEvents,
    reserved,
    reserveCalls,
    closedTabs,
    registeredDrivers,
    reportedStatuses,
    closeAll: () => {
      for (const db of dbs) {
        try {
          db.close();
        } catch {}
      }
    },
  };
}

describe('chrome-ocr-translate manifest & Stage 0 protocol parsers', () => {
  it('validates plugin.manifest.json strictly against PluginManifestSchema', async () => {
    const raw = await readFile(
      path.resolve('plugins', 'chrome-ocr-translate', 'plugin.manifest.json'),
      'utf8',
    );
    const parsed = PluginManifestSchema.parse(JSON.parse(raw) as unknown);
    expect(parsed.id).toBe('chrome-ocr-translate');
    expect(parsed.uiEntry).toBeUndefined();
    expect(DEFAULT_PLUGIN_SETTINGS.provider).toBe('google-lens');
    expect(parsed.icon).toBe('scan-text');
    expect(parsed.permissions).toEqual([
      'browser:agent-session',
      'browser:tab-worker',
      'workboard:pool',
      'profiles:read',
      'storage:sqlite',
    ]);
    expect(parsed.capabilities.map((c) => c.id)).toEqual([
      'chrome-ocr-translate:ocr-image',
      'chrome-ocr-translate:translate-text',
    ]);
  });

  it('parses Stage 0 WqWDPb Burmese OCR + translation batchexecute packet', () => {
    const burmeseOcr = 'ထပါ၊ လင်းပါ - စိန်ခေါ်ခြင်း (35)\nယနေ့ ဆုတောင်းချက်';
    const chineseTrans = '崛起，闪耀——挑战（35）\n今日祷告';
    const innerPayload = JSON.stringify([['iVBORw0KGgo=', 'image/png'], burmeseOcr, chineseTrans]);
    const outer = JSON.stringify([['wrb.fr', 'WqWDPb', innerPayload, null, null, null, 'generic']]);
    const rawBody = `)]}'\n\n${outer.length}\n${outer}\n25\n[["di",42]]`;

    const parsed = parseBatchexecuteWqWdpb(rawBody);
    expect(parsed).not.toBeNull();
    expect(parsed?.ocrText).toBe(burmeseOcr);
    expect(parsed?.translatedText).toBe(chineseTrans);
    expect(parsed?.renderedImageMime).toBe('image/png');
  });

  it('parses Stage 0 MkEWBc Burmese text translation batchexecute packet', () => {
    const inner = JSON.stringify([
      ['my', null, 'my'],
      [[[null, null, null, null, null, [['崛起，闪耀——挑战（35）\n'], ['愿平安与你同在。']]]]],
    ]);
    const outer = JSON.stringify([['wrb.fr', 'MkEWBc', inner, null, null, null, 'generic']]);
    const rawBody = `)]}'\n${outer.length}\n${outer}\n`;

    const parsed = parseBatchexecuteMkEwbc(rawBody);
    expect(parsed).toEqual({
      detectedLang: 'my',
      translatedText: '崛起，闪耀——挑战（35）\n愿平安与你同在。',
    });
  });

  it('returns null on unrelated or malformed batchexecute payloads', () => {
    expect(parseBatchexecuteWqWdpb(`)]}'\n[["wrb.fr","OTHER","[]"]]`)).toBeNull();
    expect(parseBatchexecuteMkEwbc('not-json')).toBeNull();
  });

  it('detects Google verification & CAPTCHA gates strictly without bypass', () => {
    expect(
      detectVerificationGate('https://www.google.com/sorry/index?continue=...', '').blocked,
    ).toBe(true);
    expect(
      detectVerificationGate('https://translate.google.com/', '<div class="g-recaptcha"></div>')
        .blocked,
    ).toBe(true);
    expect(
      detectVerificationGate(
        'https://translate.google.com/',
        'Our systems have detected unusual traffic from your computer network',
      ).blocked,
    ).toBe(true);
    expect(
      detectVerificationGate('https://translate.google.com/', 'Please verify you are human')
        .blocked,
    ).toBe(true);
    expect(
      detectVerificationGate('https://translate.google.com/?op=images', '<div>Drop image</div>')
        .blocked,
    ).toBe(false);
  });
});

describe('image-fetcher magic bytes, limits, and guaranteed tmp cleanup', () => {
  it('validates PNG, JPEG, WebP, GIF magic bytes and rejects non-image payloads', async () => {
    expect(detectImageFormat(PNG_MAGIC)?.ext).toBe('.png');
    expect(detectImageFormat(JPEG_MAGIC)?.ext).toBe('.jpg');
    expect(detectImageFormat(WEBP_MAGIC)?.ext).toBe('.webp');
    expect(detectImageFormat(GIF_MAGIC)?.ext).toBe('.gif');
    expect(detectImageFormat(new TextEncoder().encode('<html>blocked</html>'))).toBeNull();

    const pngDataUrl = `data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`;
    const fetched = await fetchAndValidateImage(pngDataUrl, new AbortController().signal);
    expect(fetched.format.ext).toBe('.png');
    expect(fetched.contentHash).toBe(createHash('sha256').update(PNG_MAGIC).digest('hex'));

    const fakeDataUrl = `data:image/png;base64,${Buffer.from('<html>not-an-image</html>').toString('base64')}`;
    await expect(fetchAndValidateImage(fakeDataUrl, new AbortController().signal)).rejects.toThrow(
      /INVALID_IMAGE_MAGIC_BYTES/,
    );
  });

  it('rejects oversized http images above 12MB before touching Chrome', async () => {
    const oversizedFetch: typeof fetch = async () =>
      new Response(new Uint8Array(100), {
        status: 200,
        headers: { 'content-length': String(13 * 1024 * 1024) },
      });
    await expect(
      fetchAndValidateImage(
        'https://example.com/huge.png',
        new AbortController().signal,
        oversizedFetch,
      ),
    ).rejects.toThrow(/IMAGE_TOO_LARGE/);
  });

  it('materializes temp files in dataDir/tmp and guarantees unlink cleanup on error', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-tmp-'));
    try {
      const localImg = path.join(tmpRoot, 'sample.png');
      await writeFile(localImg, PNG_MAGIC);
      const fetched = await fetchAndValidateImage(localImg, new AbortController().signal);
      let seenTempPath = '';

      await expect(
        withMaterializedTempImages(tmpRoot, [fetched], async (materialized, tempPaths) => {
          seenTempPath = tempPaths[0] ?? '';
          expect(materialized).toHaveLength(1);
          expect(seenTempPath.startsWith(path.join(tmpRoot, 'tmp'))).toBe(true);
          const filesDuring = await readdir(path.join(tmpRoot, 'tmp'));
          expect(filesDuring).toHaveLength(1);
          throw Error('SIMULATED_SESSION_FAILURE');
        }),
      ).rejects.toThrow(/SIMULATED_SESSION_FAILURE/);

      const filesAfter = await readdir(path.join(tmpRoot, 'tmp'));
      expect(filesAfter).toHaveLength(0);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('SQLite SHA-256 cache store and full PluginHostSdk capability orchestration', () => {
  it('supports cache miss/hit, history listing, stats, and clearing', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-cache-'));
    const mock = createMockHost(tmpRoot);
    try {
      const store = new OcrCacheStore(mock.host);
      const hash = createHash('sha256').update(PNG_MAGIC).digest('hex');

      expect(
        store.get({
          kind: 'ocr',
          contentHash: hash,
          targetLang: 'zh-CN',
          provider: 'google-translate',
        }),
      ).toBeNull();

      store.put({
        kind: 'ocr',
        contentHash: hash,
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        provider: 'google-translate',
        sourcePreview: 'https://example.com/1.png',
        ocrText: 'ထပါ၊ လင်းပါ',
        translatedText: '崛起，闪耀',
        detectedLang: 'my',
      });

      const hit = store.get({
        kind: 'ocr',
        contentHash: hash,
        targetLang: 'zh-CN',
        provider: 'google-translate',
      });
      expect(hit?.ocrText).toBe('ထပါ၊ လင်းပါ');
      expect(hit?.translatedText).toBe('崛起，闪耀');

      const history = store.listHistory({ kind: 'ocr' });
      expect(history).toHaveLength(1);
      expect(store.stats().ocrEntries).toBe(1);

      expect(store.clearCache('ocr')).toBe(1);
      expect(store.stats().totalEntries).toBe(0);
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('registers capabilities via activate(), runs OCR with pre-listed files, cleans tmp, and hits cache on repeat', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-plugin-'));
    let sessionCallCount = 0;
    let seenSessionOpts: PluginBrowserSessionOptions | null = null;

    const mock = createMockHost(tmpRoot, {
      withSession: async (opts, fn) => {
        sessionCallCount += 1;
        seenSessionOpts = opts;
        const listeners: Array<{
          filter: (r: PluginBrowserResponseSnapshot) => boolean;
          handler: (r: PluginBrowserResponseSnapshot) => void | Promise<void>;
        }> = [];
        let currentUrl = opts.initialUrl;

        const fakeSession: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          signal: opts.signal,
          guard: () => {},
          captureScreenshot: async () => new Uint8Array(),
          onResponse: (filter, handler) => {
            const entry = { filter, handler };
            listeners.push(entry);
            return () => {
              const i = listeners.indexOf(entry);
              if (i >= 0) listeners.splice(i, 1);
            };
          },
          page: {
            url: () => currentUrl,
            title: async () => 'Google Translate',
            content: async () =>
              '<html><body><input type="file" accept="image/png" /></body></html>',
            isClosed: () => false,
            goto: async (url) => {
              currentUrl = url;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: string | ((arg: unknown) => unknown)) => {
              if (typeof fnArg === 'function') {
                const text = fnArg.toString();
                if (text.includes('[data-text]')) return '';
                if (text.includes('querySelector')) return 'input[type="file"][accept*="png"]';
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async (_sel, file) => {
              expect(opts.files).toBeDefined();
              expect(opts.files?.includes(typeof file === 'string' ? file : '')).toBe(true);

              if (currentUrl.includes('op=images')) {
                const payload = JSON.stringify([
                  ['iVBOR=', 'image/png'],
                  'ထပါ၊ လင်းပါ',
                  '崛起，闪耀',
                ]);
                const outer = JSON.stringify([['wrb.fr', 'WqWDPb', payload]]);
                const snap: PluginBrowserResponseSnapshot = {
                  url: 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=WqWDPb',
                  status: 200,
                  method: 'POST',
                  resourceType: 'xhr',
                  contentType: 'application/json',
                  text: async () => `)]}'\n${outer.length}\n${outer}\n`,
                };
                for (const l of listeners) {
                  if (l.filter(snap)) await l.handler(snap);
                }
              }
            },
            click: async () => {},
            fill: async () => {
              const inner = JSON.stringify([
                ['my', null, 'my'],
                [[[null, null, null, null, null, [['崛起，闪耀']]]]],
              ]);
              const outer = JSON.stringify([['wrb.fr', 'MkEWBc', inner]]);
              const snap: PluginBrowserResponseSnapshot = {
                url: 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc',
                status: 200,
                method: 'POST',
                resourceType: 'xhr',
                contentType: 'application/json',
                text: async () => `)]}'\n${outer.length}\n${outer}\n`,
              };
              for (const l of listeners) {
                if (l.filter(snap)) await l.handler(snap);
              }
            },
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(fakeSession);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      expect(mock.capabilities.has('chrome-ocr-translate:ocr-image')).toBe(true);
      expect(mock.capabilities.has('chrome-ocr-translate:translate-text')).toBe(true);

      const pngDataUrl = `data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`;
      const firstOcr = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        image: pngDataUrl,
        targetLang: 'zh-CN',
      })) as {
        status: string;
        cacheHits: number;
        results: Array<{ ocrText: string; translatedText: string; cached: boolean }>;
      };

      expect(firstOcr.status).toBe('OK');
      expect(firstOcr.cacheHits).toBe(0);
      expect(firstOcr.results[0]?.ocrText).toBe('ထပါ၊ လင်းပါ');
      expect(firstOcr.results[0]?.translatedText).toBe('崛起，闪耀');
      expect(firstOcr.results[0]?.cached).toBe(false);
      expect(sessionCallCount).toBe(1);
      const capturedOpts = seenSessionOpts as PluginBrowserSessionOptions | null;
      expect(capturedOpts).not.toBeNull();
      expect(capturedOpts?.allowAutoLaunch).toBe(false);
      expect(capturedOpts?.closeBrowserOnFinish).toBe(false);
      expect(mock.reserved.size).toBe(0);

      // Temp directory must be empty after session finishes
      const tmpLeft = await readdir(path.join(tmpRoot, 'tmp'));
      expect(tmpLeft).toHaveLength(0);

      // Second call must hit SQLite cache and NOT open Chrome session
      const secondOcr = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [pngDataUrl],
        targetLang: 'zh-CN',
      })) as {
        status: string;
        cacheHits: number;
        results: Array<{ ocrText: string; translatedText: string; cached: boolean }>;
      };
      expect(secondOcr.status).toBe('OK');
      expect(secondOcr.cacheHits).toBe(1);
      expect(secondOcr.results[0]?.cached).toBe(true);
      expect(sessionCallCount).toBe(1);

      // Text translate capability + cache hit
      const firstTrans = (await mock.host.capabilities.invoke(
        'chrome-ocr-translate:translate-text',
        { texts: ['ထပါ၊ လင်းပါ'], targetLang: 'zh-CN' },
      )) as { cacheHits: number; results: Array<{ translatedText: string; detectedLang: string }> };
      expect(firstTrans.cacheHits).toBe(0);
      expect(firstTrans.results[0]?.translatedText).toBe('崛起，闪耀');
      expect(firstTrans.results[0]?.detectedLang).toBe('my');
      expect(sessionCallCount).toBe(2);

      const secondTrans = (await mock.host.capabilities.invoke(
        'chrome-ocr-translate:translate-text',
        { text: 'ထပါ၊ လင်းပါ', targetLang: 'zh-CN' },
      )) as { cacheHits: number };
      expect(secondTrans.cacheHits).toBe(1);
      expect(sessionCallCount).toBe(2);

      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts immediately with VERIFICATION_REQUIRED when Google sorry/captcha gate triggers', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-captcha-'));
    const mock = createMockHost(tmpRoot, {
      withSession: async (opts, fn) => {
        const fakeSession: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          signal: opts.signal,
          guard: () => {},
          captureScreenshot: async () => new Uint8Array(),
          onResponse: () => () => {},
          page: {
            url: () => 'https://www.google.com/sorry/index?continue=https://translate.google.com/',
            title: async () => 'Sorry...',
            content: async () => '<html>Our systems have detected unusual traffic</html>',
            isClosed: () => false,
            goto: async () => {},
            waitForTimeout: async () => {},
            evaluate: (async () => '') as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {},
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(fakeSession);
      },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });
      const res = await service.translateTexts({
        texts: ['hello'],
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        bypassCache: true,
      });
      expect(res.status).toBe('VERIFICATION_REQUIRED');
      expect(res.results[0]?.status).toBe('VERIFICATION_REQUIRED');
      // Must NOT cache verification errors
      expect(store.stats().totalEntries).toBe(0);
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('uses Google Lens as primary OCR and auto-translates extracted ocrText via Google Translate', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-lens-primary-'));
    let currentUrl = 'about:blank';
    let sessionCallCount = 0;

    const mock = createMockHost(tmpRoot, {
      withSession: async (opts, fn) => {
        sessionCallCount += 1;
        const listeners: Array<{
          filter: (res: PluginBrowserResponseSnapshot) => boolean;
          handler: (res: PluginBrowserResponseSnapshot) => void | Promise<void>;
        }> = [];
        const fakeSession: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          signal: opts.signal,
          guard: () => {},
          captureScreenshot: async () => new Uint8Array(),
          onResponse: (filter, handler) => {
            listeners.push({ filter, handler });
            return () => {};
          },
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html><body>Google Lens</body></html>',
            isClosed: () => false,
            goto: async (url: string) => {
              currentUrl = url;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('data-text')) {
                return 'ထပါ၊ လင်းပါ';
              }
              if (currentUrl.includes('lens.google.com')) {
                return true;
              }
              if (src.includes('querySelector')) {
                return 'textarea';
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {},
            click: async () => {},
            fill: async () => {
              const inner = JSON.stringify([
                ['my', null, 'my'],
                [[[null, null, null, null, null, [['崛起，闪耀']]]]],
              ]);
              const outer = JSON.stringify([['wrb.fr', 'MkEWBc', inner]]);
              const snap: PluginBrowserResponseSnapshot = {
                url: 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc',
                status: 200,
                method: 'POST',
                resourceType: 'xhr',
                contentType: 'application/json',
                text: async () => `)]}'\n${outer.length}\n${outer}\n`,
              };
              for (const l of listeners) {
                if (l.filter(snap)) await l.handler(snap);
              }
            },
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(fakeSession);
      },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });
      const pngDataUrl = `data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`;

      const first = await service.ocrImages({
        images: [pngDataUrl],
        targetLang: 'zh-CN',
        bypassCache: false,
      });
      expect(first.status).toBe('OK');
      expect(first.results[0]?.provider).toBe('google-lens');
      expect(first.results[0]?.ocrText).toBe('ထပါ၊ လင်းပါ');
      expect(first.results[0]?.translatedText).toBe('崛起，闪耀');
      expect(first.results[0]?.cached).toBe(false);
      expect(sessionCallCount).toBe(1);

      const second = await service.ocrImages({
        images: [pngDataUrl],
        targetLang: 'zh-CN',
        bypassCache: false,
      });
      expect(second.status).toBe('OK');
      expect(second.cacheHits).toBe(1);
      expect(second.results[0]?.cached).toBe(true);
      expect(sessionCallCount).toBe(1);
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Stage 3: chrome-ocr-translate TabWorker, batchexecute batch parser & service drivers', () => {
  it('parses multi-RPC MkEWBc responses in request index order and preserves failed slots', () => {
    const inner1 = JSON.stringify([
      ['my', null, 'my'],
      [[[null, null, null, null, null, [['第一段']]]]],
    ]);
    const inner3 = JSON.stringify([
      ['en', null, 'en'],
      [[[null, null, null, null, null, [['第三段']]]]],
    ]);
    const chunk1 = JSON.stringify([['wrb.fr', 'MkEWBc', inner3, null, null, null, '3']]);
    const chunk2 = JSON.stringify([
      ['wrb.fr', 'MkEWBc', null, null, null, [3], '2'],
      ['wrb.fr', 'MkEWBc', inner1, null, null, null, '1'],
    ]);
    const rawBody = `)]}'\n\n${chunk1.length}\n${chunk1}\n${chunk2.length}\n${chunk2}\n`;

    expect(parseBatchexecuteMkEwbcs(rawBody)).toEqual([
      { detectedLang: 'my', translatedText: '第一段' },
      { detectedLang: 'en', translatedText: '第三段' },
    ]);
    expect(parseBatchexecuteMkEwbcsIndexed(rawBody, 3)).toEqual([
      { detectedLang: 'my', translatedText: '第一段' },
      null,
      { detectedLang: 'en', translatedText: '第三段' },
    ]);
  });

  it('registers chrome-ocr-translate--translate browser worker and handles ping/checkGate/translateBatch/ocrImageBase64', async () => {
    const win = new Window({ url: 'https://translate.google.com/?sl=auto&tl=zh-CN&op=translate' });
    win.document.title = 'Google Translate';
    win.document.body.innerHTML = '<div>Translate</div>';
    Reflect.set(win, 'WIZ_global_data', {
      SNlM0e: 'tok-at-123',
      cfb2h: 'boq_translate-webserver_test',
      FdrFJe: 'sid-999',
      QrtxK: 'zh-CN',
    });

    const prevWin = Reflect.get(globalThis, 'window');
    const prevDoc = Reflect.get(globalThis, 'document');
    const prevFetch = globalThis.fetch;
    const fetchCalls: Array<{ url: string; credentials?: RequestCredentials; body: string }> = [];

    Reflect.set(globalThis, 'window', win);
    Reflect.set(globalThis, 'document', win.document);

    try {
      await import('../plugins/chrome-ocr-translate/browser/translate.js');
      const workersMap = Reflect.get(win, '__WB_WORKERS__') as Record<
        string,
        | { version: string; call: (method: string, params?: unknown) => Promise<unknown> }
        | undefined
      >;
      const worker = workersMap['chrome-ocr-translate--translate'];
      expect(worker?.version).toBe('1.0.0');

      const pingRes = (await worker?.call('ping')) as {
        ok: boolean;
        url: string;
        title: string;
        readyState: string;
      };
      expect(pingRes.ok).toBe(true);
      expect(pingRes.url).toContain('translate.google.com');

      const gateOk = (await worker?.call('checkGate')) as { ok: boolean; at: string };
      expect(gateOk.ok).toBe(true);
      expect(gateOk.at).toBe('tok-at-123');

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? init.body : '';
        fetchCalls.push({ url, credentials: init?.credentials, body });

        if (url.includes('rpcids=MkEWBc')) {
          const inner1 = JSON.stringify([
            ['my', null, 'my'],
            [[[null, null, null, null, null, [['你好']]]]],
          ]);
          const inner2 = JSON.stringify([
            ['en', null, 'en'],
            [[[null, null, null, null, null, [['世界']]]]],
          ]);
          const outer = JSON.stringify([
            ['wrb.fr', 'MkEWBc', inner1, null, null, null, '1'],
            ['wrb.fr', 'MkEWBc', inner2, null, null, null, '2'],
          ]);
          return new Response(`)]}'\n${outer.length}\n${outer}\n`, { status: 200 });
        }

        const wqPayload = JSON.stringify([['img-b64', 'image/png'], 'OCR原文', 'OCR译文']);
        const wqOuter = JSON.stringify([
          ['wrb.fr', 'WqWDPb', wqPayload, null, null, null, 'generic'],
        ]);
        return new Response(`)]}'\n${wqOuter.length}\n${wqOuter}\n`, { status: 200 });
      }) as typeof fetch;

      const batchRes = (await worker?.call('translateBatch', {
        texts: ['mingalaba', 'world'],
        sourceLang: 'auto',
        targetLang: 'zh-CN',
      })) as { ok: boolean; status: number; rawText: string };
      expect(batchRes.ok).toBe(true);
      expect(batchRes.status).toBe(200);
      expect(parseBatchexecuteMkEwbcs(batchRes.rawText)).toEqual([
        { detectedLang: 'my', translatedText: '你好' },
        { detectedLang: 'en', translatedText: '世界' },
      ]);
      expect(fetchCalls[0]?.credentials).toBe('include');
      expect(fetchCalls[0]?.url).toContain('/_/TranslateWebserverUi/data/batchexecute');
      expect(fetchCalls[0]?.body).toContain('MkEWBc');

      const ocrRes = (await worker?.call('ocrImageBase64', {
        imageBase64: `data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`,
        mimeType: 'image/png',
        targetLang: 'zh-CN',
      })) as { ok: boolean; status: number; rawText: string };
      expect(ocrRes.ok).toBe(true);
      expect(parseBatchexecuteWqWdpb(ocrRes.rawText)).toEqual({
        ocrText: 'OCR原文',
        translatedText: 'OCR译文',
        renderedImageBase64: 'img-b64',
        renderedImageMime: 'image/png',
      });
      expect(fetchCalls[1]?.body).toContain('WqWDPb');

      // Gate detection throws code: 'VERIFICATION_REQUIRED'
      win.document.body.innerHTML = '<div>检测到异常流量，请完成人机验证</div>';
      await expect(worker?.call('checkGate')).rejects.toMatchObject({
        code: 'VERIFICATION_REQUIRED',
      });
    } finally {
      globalThis.fetch = prevFetch;
      Reflect.set(globalThis, 'window', prevWin);
      Reflect.set(globalThis, 'document', prevDoc);
    }
  });

  it('executes MkEWBc & WqWDPb via non-CDP host.workers concurrently without workboard lock and prioritizes green-dot services', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-worker-'));
    const ensureCalls: Array<{
      profileId: string;
      workerKey: string;
      url?: string;
      preventDiscard?: boolean;
    }> = [];
    let withSessionCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let triggerGate = false;

    const profiles: PluginProfileSummary[] = [
      {
        id: 'p-001',
        displayName: '001',
        alias: '001',
        browserName: 'Chrome 001',
        groupId: null,
        online: true,
        readyForTasks: true,
        supportsAgentBrowser: true,
        supportsTabWorkers: true,
        account: { state: 'logged-in', id: '1', name: 'A', identityType: null },
      },
      {
        id: 'p-004',
        displayName: '004',
        alias: '004',
        browserName: 'Chrome 004',
        groupId: null,
        online: true,
        readyForTasks: true,
        supportsAgentBrowser: true,
        supportsTabWorkers: true,
        account: { state: 'logged-in', id: '2', name: 'B', identityType: null },
      },
    ];

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        ensureCalls.push({
          profileId: opts.profileId,
          workerKey: opts.workerKey,
          url: opts.url,
          preventDiscard: opts.preventDiscard,
        });
        return {
          profileId: opts.profileId,
          tabId: 501,
          windowId: 1,
          url: 'https://translate.google.com/',
          title: 'Google Translate',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: false,
          created: true,
          close: async () => true,
          call: async (method, params) => {
            if (method === 'checkGate') {
              if (triggerGate) {
                const err = new Error('VERIFICATION_REQUIRED: sorry') as Error & { code?: string };
                err.code = 'VERIFICATION_REQUIRED';
                throw err;
              }
              return { ok: true, url: 'https://translate.google.com/', at: 'at_1' };
            }
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 25));
            inFlight -= 1;
            if (triggerGate) {
              const err = new Error('VERIFICATION_REQUIRED: /sorry/index') as Error & {
                code?: string;
              };
              err.code = 'VERIFICATION_REQUIRED';
              throw err;
            }
            if (method === 'translateBatch') {
              const rec = params as { texts: string[] };
              const outer = JSON.stringify(
                rec.texts.map((t, idx) => [
                  'wrb.fr',
                  'MkEWBc',
                  JSON.stringify([
                    ['en', null, 'en'],
                    [[[null, null, null, null, null, [[`译:${t}`]]]]],
                  ]),
                  null,
                  null,
                  null,
                  String(idx + 1),
                ]),
              );
              return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` };
            }
            if (method === 'ocrImageBase64') {
              const payload = JSON.stringify([['b64', 'image/png'], '图原文', '图译文']);
              const outer = JSON.stringify([
                ['wrb.fr', 'WqWDPb', payload, null, null, null, 'generic'],
              ]);
              return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` };
            }
            throw new Error(`Unexpected method: ${method}`);
          },
        };
      },
      call: async () => {
        throw new Error('DIRECT_CALL_NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles,
      workers,
      readyProfilesByService: { 'google-translate': ['p-004'] },
      withSession: async () => {
        withSessionCalls += 1;
        throw new Error('SHOULD_NOT_USE_CDP_SESSION');
      },
    });

    try {
      await pluginModule.activate(mock.host);

      // Verify both drivers are registered
      expect(mock.registeredDrivers.has('google-translate')).toBe(true);
      expect(mock.registeredDrivers.has('google-lens')).toBe(true);

      const translateDriver = mock.registeredDrivers.get('google-translate');
      const readyRes = await translateDriver?.ensureReady({
        profileId: 'p-004',
        signal: new AbortController().signal,
      });
      expect(readyRes?.ok).toBe(true);
      expect(readyRes?.tabId).toBe(501);

      // Concurrent calls on p-004 (green-dot priority) must not call tryReserve or withSession
      const [trA, trB, ocrA] = await Promise.all([
        mock.host.capabilities.invoke('chrome-ocr-translate:translate-text', {
          texts: ['alpha', 'beta'],
          targetLang: 'zh-CN',
          bypassCache: true,
        }),
        mock.host.capabilities.invoke('chrome-ocr-translate:translate-text', {
          texts: ['gamma'],
          targetLang: 'zh-CN',
          bypassCache: true,
        }),
        mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
          images: [`data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`],
          provider: 'google-translate',
          targetLang: 'zh-CN',
          bypassCache: true,
        }),
      ]);

      expect(maxInFlight).toBeGreaterThanOrEqual(2);
      expect(withSessionCalls).toBe(0);
      expect(mock.reserveCalls).toHaveLength(0);
      expect(ensureCalls[0]?.workerKey).toBe('chrome-ocr-translate--translate');
      expect(ensureCalls[0]?.url).toBe('https://translate.google.com/');
      expect(ensureCalls[0]?.preventDiscard).toBe(true);

      const typedTrA = trA as { profileId: string; results: Array<{ translatedText: string }> };
      const typedTrB = trB as { profileId: string; results: Array<{ translatedText: string }> };
      const typedOcrA = ocrA as {
        profileId: string;
        results: Array<{ ocrText: string; translatedText: string }>;
      };
      expect(typedTrA.profileId).toBe('p-004');
      expect(typedTrB.profileId).toBe('p-004');
      expect(typedOcrA.profileId).toBe('p-004');
      expect(typedTrA.results.map((r) => r.translatedText)).toEqual(['译:alpha', '译:beta']);
      expect(typedOcrA.results[0]?.ocrText).toBe('图原文');
      expect(typedOcrA.results[0]?.translatedText).toBe('图译文');

      // Gate triggers VERIFICATION_REQUIRED and reports red status to host.services
      triggerGate = true;
      const gated = (await mock.host.capabilities.invoke('chrome-ocr-translate:translate-text', {
        texts: ['blocked-text'],
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string };
      expect(gated.status).toBe('VERIFICATION_REQUIRED');
      expect(
        mock.reportedStatuses.some(
          (s) =>
            s.serviceId === 'google-translate' &&
            s.profileId === 'p-004' &&
            s.status === 'error' &&
            s.errorCode === 'VERIFICATION_REQUIRED',
        ),
      ).toBe(true);

      // Reconcile preserves VERIFICATION_REQUIRED error when tab stays open
      const reconciledError = await translateDriver?.reconcile?.({
        profileId: 'p-004',
        tabs: [
          {
            tabId: 501,
            windowId: 1,
            url: 'https://translate.google.com/',
            title: 'Google Translate',
            active: false,
          },
        ],
      });
      expect(reconciledError?.status).toBe('error');
      expect(reconciledError?.errorCode).toBe('VERIFICATION_REQUIRED');

      // Disable closes plugin-created tab and deactivate unregisters drivers
      await translateDriver?.disable?.({
        profileId: 'p-004',
        tabId: 501,
        signal: new AbortController().signal,
      });
      expect(mock.closedTabs).toEqual([{ profileId: 'p-004', tabId: 501 }]);

      await pluginModule.deactivate?.();
      expect(mock.registeredDrivers.size).toBe(0);
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('registers google-lens driver, detects verification gates, and prioritizes ready green-dot Lens profile with CDP withSession fallback', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-lens-driver-'));
    const usedProfiles: string[] = [];
    let lensUrl = 'https://www.google.com/?olud=';
    let lensGate = false;

    const profiles: PluginProfileSummary[] = [
      {
        id: 'p-001',
        displayName: '001',
        alias: '001',
        browserName: 'Chrome 001',
        groupId: null,
        online: true,
        readyForTasks: true,
        supportsAgentBrowser: true,
        account: { state: 'logged-in', id: '1', name: 'A', identityType: null },
      },
      {
        id: 'p-007',
        displayName: '007',
        alias: '007',
        browserName: 'Chrome 007',
        groupId: null,
        online: true,
        readyForTasks: true,
        supportsAgentBrowser: true,
        account: { state: 'logged-in', id: '2', name: 'B', identityType: null },
      },
    ];

    const mock = createMockHost(tmpRoot, {
      profiles,
      readyProfilesByService: { 'google-lens': ['p-007'] },
      listTabs: async (pid) =>
        pid === 'p-007'
          ? [
              {
                tabId: 707,
                windowId: 1,
                url: lensUrl,
                title: 'Google Lens',
                active: false,
              },
            ]
          : [],
      withSession: async (opts, fn) => {
        usedProfiles.push(opts.profileId);
        const listeners: Array<{
          filter: (r: PluginBrowserResponseSnapshot) => boolean;
          handler: (r: PluginBrowserResponseSnapshot) => void | Promise<void>;
        }> = [];
        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: opts.reuseTabId ?? 707,
          reusedExistingTab: opts.reuseTabId !== undefined,
          signal: opts.signal,
          guard: () => {},
          onResponse: (filter, handler) => {
            const entry = { filter, handler };
            listeners.push(entry);
            return () => {
              const i = listeners.indexOf(entry);
              if (i >= 0) listeners.splice(i, 1);
            };
          },
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => lensUrl,
            title: async () => (lensGate ? 'Sorry' : 'Google Lens'),
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (u) => {
              lensUrl = u;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) {
                return lensGate ? 'unusual traffic' : 'Google Lens';
              }
              if (src.includes('data-text')) return 'Lens OCR';
              if (src.includes('querySelector')) return 'textarea';
              return true;
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {},
            click: async () => {},
            fill: async () => {
              const inner = JSON.stringify([
                ['en', null, 'en'],
                [[[null, null, null, null, null, [['Lens OCR Translated']]]]],
              ]);
              const outer = JSON.stringify([['wrb.fr', 'MkEWBc', inner]]);
              const snap: PluginBrowserResponseSnapshot = {
                url: 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc',
                status: 200,
                method: 'POST',
                resourceType: 'xhr',
                contentType: 'application/json',
                text: async () => `)]}'\n${outer.length}\n${outer}\n`,
              };
              for (const l of listeners) {
                if (l.filter(snap)) await l.handler(snap);
              }
            },
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const lensDriver = mock.registeredDrivers.get('google-lens');
      const readyRes = await lensDriver?.ensureReady({
        profileId: 'p-007',
        signal: new AbortController().signal,
      });
      expect(readyRes?.ok).toBe(true);
      expect(readyRes?.tabId).toBe(707);

      const ocrRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [`data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`],
        provider: 'google-lens',
        targetLang: 'en',
        bypassCache: true,
      })) as { status: string; profileId: string; results: Array<{ ocrText: string }> };
      expect(ocrRes.status).toBe('OK');
      expect(ocrRes.profileId).toBe('p-007');
      expect(ocrRes.results[0]?.ocrText).toBe('Lens OCR');
      expect(usedProfiles).toContain('p-007');

      lensGate = true;
      const gatedReady = await lensDriver?.ensureReady({
        profileId: 'p-007',
        signal: new AbortController().signal,
      });
      expect(gatedReady?.ok).toBe(false);
      expect(gatedReady?.errorCode).toBe('VERIFICATION_REQUIRED');

      const recMissing = await lensDriver?.reconcile?.({ profileId: 'p-007', tabs: [] });
      expect(recMissing?.status).toBe('error');
      expect(recMissing?.errorCode).toBe('TAB_CLOSED');

      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('strictLensOnly extracts Lens in-page translation without calling google-translate, and falls back only on failure', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ocr-strict-lens-'));
    let lensShouldFail = false;
    let lensShouldBlock = false;
    let workerTranslateCalled = 0;
    let wqCalled = 0;

    const callWorkerMethod = async (method: string) => {
      if (method === 'checkGate') {
        return { ok: true, url: 'https://translate.google.com/', at: 'at_1' };
      }
      if (method === 'translateBatch') {
        workerTranslateCalled += 1;
        const outer = JSON.stringify([
          [
            'wrb.fr',
            'MkEWBc',
            JSON.stringify([
              ['en', null, 'en'],
              [[[null, null, null, null, null, [['WRONG_FALLBACK']]]]],
            ]),
            null,
            null,
            null,
            '1',
          ],
        ]);
        return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` };
      }
      wqCalled += 1;
      const payload = JSON.stringify([['b64', 'image/png'], 'Wq OCR', '谷歌兜底译文']);
      const outer = JSON.stringify([['wrb.fr', 'WqWDPb', payload, null, null, null, 'generic']]);
      return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` };
    };

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      ensure: async (opts) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return {
          profileId: opts.profileId,
          tabId: 502,
          windowId: 1,
          url: 'https://translate.google.com/',
          title: 'Google Translate',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: false,
          created: true,
          close: async () => true,
          call: async <T = unknown>(method: string) => (await callWorkerMethod(method)) as T,
        };
      },
      call: async <T = unknown>(opts: { workerKey: string; method: string; params?: unknown }) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return (await callWorkerMethod(opts.method)) as T;
      },
      getActiveWorkers: () => [],
    };

    const mock = createMockHost(tmpRoot, {
      workers,
      readyProfilesByService: { 'google-lens': ['p-004'], 'google-translate': ['p-004'] },
      withSession: async (_opts, fn) => {
        let currentUrl = 'https://www.google.com/?olud=';
        const session: PluginBrowserSessionHandle = {
          profileId: 'p-004',
          tabId: 404,
          reusedExistingTab: true,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (u) => {
              currentUrl = u;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) {
                return lensShouldBlock ? 'unusual traffic' : 'Google Lens';
              }
              if (src.includes('encoded_image')) {
                return 'input[name="encoded_image"]';
              }
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return { text: lensShouldFail ? '' : '你好世界' };
              }
              if (src.includes('__wbLensCopiedText')) {
                return true;
              }
              if (src.includes('hasCopy')) {
                return { hasCopy: true, langLabel: '目标语言选择器，已选择中文（简体）' };
              }
              if (src.includes('翻译图片')) {
                return lensShouldFail
                  ? { clicked: false, ready: false }
                  : { clicked: true, ready: true };
              }
              if (src.includes('data-text')) {
                return lensShouldFail ? '' : 'Hello World';
              }
              return true;
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {},
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);

      // Case 1: Lens succeeds with strictLensOnly -> zero google-translate calls
      const img1 = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('a')]).toString('base64')}`;
      const okRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img1],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: true,
      })) as {
        status: string;
        results: Array<{ provider: string; ocrText: string; translatedText: string }>;
      };
      expect(okRes.status).toBe('OK');
      expect(okRes.results[0]?.provider).toBe('google-lens');
      expect(okRes.results[0]?.ocrText).toBe('Hello World');
      expect(okRes.results[0]?.translatedText).toBe('你好世界');
      expect(workerTranslateCalled).toBe(0);
      expect(wqCalled).toBe(0);

      // Case 2: Lens fails & fallbackToTranslateOnFailure -> uses WqWDPb without poisoning Lens cache
      lensShouldFail = true;
      const img2 = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('b')]).toString('base64')}`;
      const fbRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img2],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: false,
      })) as {
        status: string;
        results: Array<{ provider: string; ocrText: string; translatedText: string }>;
      };
      expect(fbRes.status).toBe('OK');
      expect(fbRes.results[0]?.provider).toBe('google-translate');
      expect(fbRes.results[0]?.translatedText).toBe('谷歌兜底译文');
      expect(wqCalled).toBe(1);

      // Re-invoking img2 with Lens working now & strictLensOnly retries Lens (not poisoned Lens cache!)
      lensShouldFail = false;
      const retryLensRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img2],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: false,
      })) as {
        status: string;
        results: Array<{ provider: string; translatedText: string; cached: boolean }>;
      };
      expect(retryLensRes.results[0]?.provider).toBe('google-lens');
      expect(retryLensRes.results[0]?.translatedText).toBe('你好世界');
      expect(retryLensRes.results[0]?.cached).toBe(false);

      // Case 3: VERIFICATION_REQUIRED never falls back to google-translate
      lensShouldBlock = true;
      const img3 = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('c')]).toString('base64')}`;
      const blockedRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img3],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: true,
      })) as { status: string; results: Array<{ status: string }> };
      expect(blockedRes.status).toBe('VERIFICATION_REQUIRED');
      expect(wqCalled).toBe(1);

      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes Lens search result URLs from upload entry URLs, survives navigation context loss, and falls back from empty WqWDPb to CDP', async () => {
    expect(isGoogleLensUrl('https://lens.google.com/')).toBe(true);
    expect(isGoogleLensUrl('https://www.google.com/?olud=')).toBe(true);
    expect(isGoogleLensUrl('https://www.google.com/search?vsrid=abc&udm=26&lns_mode=un')).toBe(
      true,
    );
    expect(isGoogleLensUrl('https://www.google.com/search?q=hello')).toBe(false);

    expect(isGoogleLensUploadPageUrl('https://lens.google.com/')).toBe(true);
    expect(isGoogleLensUploadPageUrl('https://www.google.com/?olud=')).toBe(true);
    expect(
      isGoogleLensUploadPageUrl('https://www.google.com/search?vsrid=abc&udm=26&lns_mode=un'),
    ).toBe(false);

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ocr-nav-fallback-'));
    let lensEvalCount = 0;
    let cdpTranslateFallbackCount = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return {
          profileId: opts.profileId,
          tabId: 505,
          windowId: 1,
          url: 'https://translate.google.com/',
          title: 'Google Translate',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: true,
          created: false,
          close: async () => true,
          call: async <T = unknown>(method: string) => {
            if (method === 'ocrImageBase64') {
              return { ok: true, status: 200, rawText: ")]}'\n4\n[[]]" } as T;
            }
            return { ok: true, url: 'https://translate.google.com/' } as T;
          },
        };
      },
      call: async <T = unknown>(opts: { workerKey: string }) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return { ok: true } as T;
      },
    };

    const mock = createMockHost(tmpRoot, {
      workers,
      readyProfilesByService: { 'google-lens': ['p-004'], 'google-translate': ['p-004'] },
      profiles: [
        {
          id: 'p-004',
          displayName: '004',
          alias: '004',
          browserName: 'Chrome 004',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          account: { state: 'logged-in', id: '1', name: 'Test', identityType: null },
        },
      ],
      withSession: async (opts, fn) => {
        let currentUrl = 'https://www.google.com/search?vsrid=old&udm=26&lns_mode=un';
        const listeners: Array<{
          filter: (r: PluginBrowserResponseSnapshot) => boolean;
          handler: (r: PluginBrowserResponseSnapshot) => void | Promise<void>;
        }> = [];
        let gotoCount = 0;

        if (opts.purpose?.includes('fallback')) {
          cdpTranslateFallbackCount += 1;
        }

        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: opts.reuseTabId ?? 404,
          reusedExistingTab: true,
          signal: opts.signal,
          guard: () => {},
          onResponse: (filter, handler) => {
            const entry = { filter, handler };
            listeners.push(entry);
            return () => {};
          },
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (url) => {
              gotoCount += 1;
              currentUrl = url;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown, arg?: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (opts.purpose?.includes('fallback')) {
                if (Array.isArray(arg) && arg[0] === 'input[type="file"][accept*="png"]') {
                  return 'input[type="file"][accept*="png"]';
                }
                if (src.includes('__wbGtCopiedText')) return '你好，世界 2026\n晨祷';
                return false;
              }
              if (src.includes('encoded_image')) {
                return gotoCount > 0 ? 'input[name="encoded_image"]' : '';
              }
              if (src.includes('data-text')) {
                lensEvalCount += 1;
                if (lensEvalCount === 1) {
                  throw new Error('Cannot find context with specified id');
                }
                return '';
              }
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return { text: '文本复制结果' };
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return { hasCopy: true, langLabel: '目标语言选择器，已选择中文（简体）' };
              }
              if (src.includes('翻译图片')) {
                return { clicked: true, ready: true };
              }
              return true;
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              if (opts.purpose?.includes('fallback')) {
                const payload = JSON.stringify([['b64', 'image/png'], 'Hello CDP', 'CDP 译文']);
                const outer = JSON.stringify([
                  ['wrb.fr', 'WqWDPb', payload, null, null, null, 'generic'],
                ]);
                const snap: PluginBrowserResponseSnapshot = {
                  url: 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=WqWDPb',
                  status: 200,
                  method: 'POST',
                  resourceType: 'xhr',
                  contentType: 'application/json',
                  text: async () => `)]}'\n${outer.length}\n${outer}\n`,
                };
                for (const l of listeners) {
                  if (l.filter(snap)) await l.handler(snap);
                }
              }
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const pngDataUrl = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('nav')]).toString('base64')}`;

      const lensRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [pngDataUrl],
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ translatedText: string }> };
      expect(lensRes.status).toBe('OK');
      expect(lensRes.results[0]?.translatedText).toBe('文本复制结果');

      const gtRes = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [pngDataUrl],
        provider: 'google-translate',
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ ocrText: string; translatedText: string }> };
      expect(gtRes.status).toBe('OK');
      expect(gtRes.results[0]?.translatedText).toBe('CDP 译文');
      expect(cdpTranslateFallbackCount).toBe(1);

      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('strictly waits for input[name="encoded_image"] on google.com/?olud= instead of picking decoy AI Mode file input', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ocr-olud-strict-'));
    let strictPollCount = 0;
    let uploadedSelector = '';

    const mock = createMockHost(tmpRoot, {
      readyProfilesByService: { 'google-lens': ['p-004'] },
      profiles: [
        {
          id: 'p-004',
          displayName: '004',
          alias: '004',
          browserName: 'Chrome 004',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          account: { state: 'logged-in', id: '1', name: 'Test', identityType: null },
        },
      ],
      withSession: async (opts, fn) => {
        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: 404,
          reusedExistingTab: true,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => 'https://www.google.com/?olud=',
            title: async () => 'Google',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async () => {},
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown, arg?: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) {
                if (arg === true) {
                  strictPollCount += 1;
                  return strictPollCount >= 3 ? 'input[name="encoded_image"]' : '';
                }
                return 'input[type="file"]';
              }
              if (src.includes('data-text')) return 'Hello World';
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return { text: '你好世界' };
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return { hasCopy: true, langLabel: '目标语言选择器，已选择中文（简体）' };
              }
              if (src.includes('翻译图片')) return { clicked: true, ready: true };
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async (sel) => {
              uploadedSelector = sel;
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const pngDataUrl = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('olud')]).toString('base64')}`;
      const res = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [pngDataUrl],
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ translatedText: string }> };
      expect(res.status).toBe('OK');
      expect(res.results[0]?.translatedText).toBe('你好世界');
      expect(strictPollCount).toBeGreaterThanOrEqual(3);
      expect(uploadedSelector).toBe('input[name="encoded_image"]');
      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('waits for target Chinese script in overlay tokens even when preTranslateOcr is initially empty', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-lens-script-settle-'));
    const pluginModule = (await import('../plugins/chrome-ocr-translate/server/index.js')).default;
    let overlayReadCount = 0;
    let currentUrl = 'https://www.google.com/?olud=';
    const traces: Array<Record<string, unknown>> = [];

    const mock = createMockHost(tmpRoot, {
      readyProfilesByService: { 'google-lens': ['p1'] },
      profiles: [
        {
          id: 'p1',
          displayName: '004',
          alias: '004',
          browserName: '004',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          account: { state: 'logged-in', id: '1000', name: 'Tester', identityType: null },
        },
      ],
      withSession: async (opts, fn) => {
        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: 808,
          reusedExistingTab: true,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (url) => {
              currentUrl = url;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
              if (src.includes('data-text')) return '';
              if (src.includes('div.IwqbBf') && !src.includes('__wbLensCopiedText')) {
                overlayReadCount += 1;
                if (overlayReadCount === 1) return '';
                if (overlayReadCount <= 3) return 'Hello World';
                return '你好世界';
              }
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return {
                  text: 'Hello World',
                  spyText: 'Hello World',
                  overlayText: overlayReadCount >= 4 ? '你好世界' : 'Hello World',
                  path: 'spy',
                };
              }
              if (src.includes('__wbLensCopiedText') && src.includes('return typeof')) {
                return overlayReadCount >= 4 ? '你好世界' : 'Hello World';
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return {
                  hasCopy: true,
                  langLabel: '目标语言选择器，已选择中文（简体）',
                  hasShowOriginal: true,
                  hasTranslateBtn: false,
                };
              }
              if (src.includes('翻译图片')) {
                if (src.includes('data-wb-lens-translate-btn')) {
                  currentUrl = 'https://www.google.com/search?udm=26&stick=H4sTest';
                }
                return {
                  clicked: true,
                  ready: true,
                  tagged: true,
                  tag: 'button',
                  label: '翻译图片',
                };
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              currentUrl = 'https://www.google.com/search?udm=26&lns_mode=un';
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
      onLog: (_level, event, detail) => {
        if (event === 'LENS_TRANSLATE_TRACE' && detail) {
          const payload = (detail as { data?: Record<string, unknown> }).data ?? detail;
          traces.push(payload);
        }
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const pngDataUrl = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('settle')]).toString('base64')}`;
      const res = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [pngDataUrl],
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ translatedText: string }> };
      expect(res.status).toBe('OK');
      expect(res.results[0]?.translatedText).toBe('你好世界');
      expect(overlayReadCount).toBeGreaterThanOrEqual(4);
      expect(traces.length).toBeGreaterThanOrEqual(1);
      expect(isTargetLanguageSelectorLabel('对调源语言和目标语言')).toBe(false);
      expect(isTargetLanguageSelectorLabel('Swap source and target language')).toBe(false);
      expect(isTargetLanguageSelectorLabel('目标语言选择器，已选择中文（简体）')).toBe(true);
      expect(isTargetLanguageSelectorLabel('Target language selector, Chinese (Simplified)')).toBe(
        true,
      );
      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fans out uncached Google Lens OCR concurrently across all ready google-lens carriers when profileId is omitted', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-lens-multi-'));
    const usedProfiles = new Set<string>();
    const profileItemCounts = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;

    const mock = createMockHost(tmpRoot, {
      profiles: [
        {
          id: 'p-004',
          displayName: '004',
          alias: '004',
          browserName: 'Chrome 004',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          account: { state: 'logged-in', id: '1', name: '004', identityType: null },
        },
        {
          id: 'p-ig1',
          displayName: 'IG1',
          alias: 'IG1',
          browserName: 'Chrome IG1',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          account: { state: 'logged-in', id: '2', name: 'IG1', identityType: null },
        },
      ],
      readyProfilesByService: {
        'google-lens': ['p-004', 'p-ig1'],
      },
      withSession: async (opts, fn) => {
        usedProfiles.add(opts.profileId);
        let currentUrl = 'https://www.google.com/';
        let currentIndex = -1;
        let inTranslateMode = false;

        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: opts.profileId === 'p-004' ? 401 : 402,
          reusedExistingTab: false,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (url) => {
              currentUrl = url;
              inTranslateMode = false;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
              if (src.includes('data-text')) {
                return inTranslateMode ? '' : `ORIG_BURMESE_${currentIndex}`;
              }
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return { text: `ZH_TRANS_${currentIndex}`, path: 'spy' };
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return {
                  hasCopy: true,
                  langLabel: '目标语言选择器，已选择中文（简体）',
                  hasShowOriginal: true,
                  hasTranslateBtn: false,
                };
              }
              if (src.includes('翻译图片')) {
                if (src.includes('data-wb-lens-translate-btn')) {
                  inTranslateMode = true;
                  currentUrl = 'https://www.google.com/search?udm=26&stick=H4sMulti';
                }
                return {
                  clicked: true,
                  ready: true,
                  tagged: true,
                  tag: 'button',
                  label: '翻译图片',
                };
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async (_sel, files) => {
              const filePath = Array.isArray(files) ? String(files[0] ?? '') : String(files);
              const bytes = await readFile(filePath, 'utf8').catch(() => '');
              const match = bytes.match(/img_(\d+)/);
              currentIndex = match ? Number(match[1]) : 0;
              inTranslateMode = false;
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              profileItemCounts.set(
                opts.profileId,
                (profileItemCounts.get(opts.profileId) ?? 0) + 1,
              );
              await new Promise((r) => setTimeout(r, 25));
              inFlight -= 1;
              currentUrl = `https://www.google.com/search?udm=26&lns_mode=un&img=${currentIndex}`;
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const images = [0, 1, 2, 3].map(
        (idx) =>
          `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from(`img_${idx}`)]).toString('base64')}`,
      );
      const res = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images,
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as {
        status: string;
        results: Array<{ status: string; ocrText: string; translatedText: string }>;
      };

      expect(res.status).toBe('OK');
      expect(res.results).toHaveLength(4);
      expect(usedProfiles.has('p-004')).toBe(true);
      expect(usedProfiles.has('p-ig1')).toBe(true);
      expect(maxInFlight).toBeGreaterThanOrEqual(2);
      expect(mock.reserved.size).toBe(0);
      for (let i = 0; i < 4; i += 1) {
        expect(res.results[i]?.status).toBe('OK');
        expect(res.results[i]?.ocrText).toBe(`ORIG_BURMESE_${i}`);
        expect(res.results[i]?.translatedText).toBe(`ZH_TRANS_${i}`);
      }
      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('separates original-language Lens OCR from Chinese Translate output and falls back only when original is empty', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-lens-sep-'));
    let mode: 'with-original' | 'empty-original' = 'with-original';

    const mock = createMockHost(tmpRoot, {
      readyProfilesByService: { 'google-lens': ['p-004'] },
      withSession: async (opts, fn) => {
        let currentUrl = 'https://www.google.com/';
        let inTranslateMode = false;
        let textTabSelected = false;

        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: 505,
          reusedExistingTab: false,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (url) => {
              currentUrl = url;
              inTranslateMode = false;
              textTabSelected = false;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
              // Simulate real Lens: [data-text] empty before clicking 选择文本
              if (src.includes('data-text')) return '';
              if (src.includes('hasShowOriginal') && !src.includes('hasCopy')) {
                return inTranslateMode;
              }
              // Pre-translate Select text / 选择文本 click
              if (src.includes('data-wb-lens-text-btn') && src.includes('选择文本')) {
                if (mode === 'with-original') {
                  textTabSelected = true;
                  return { found: true };
                }
                return { found: false };
              }
              // Pre-translate Select all text
              if (
                !src.includes('__wbLensCopiedText') &&
                src.includes('Select all text') &&
                src.includes('选择所有文本')
              ) {
                return { clicked: mode === 'with-original' && textTabSelected };
              }
              // Pre-translate isolated original copy spy
              if (
                src.includes('data-wb-lens-orig-copy-btn') &&
                src.includes('__wbLensOrigCopiedText')
              ) {
                return { found: mode === 'with-original' && textTabSelected };
              }
              if (src.includes('__wbLensOrigCopiedText')) {
                return mode === 'with-original' && textTabSelected ? 'မင်္ဂလာပါ ၂၀၂၆' : '';
              }
              // Post-translate copy spy
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                return {
                  text: mode === 'with-original' ? '你好 2026' : '仅有译文',
                  path: 'spy',
                };
              }
              if (src.includes('__wbLensCopiedText')) return true;
              if (src.includes('hasCopy')) {
                return {
                  hasCopy: true,
                  langLabel: '目标语言选择器，已选择中文（简体）',
                  hasShowOriginal: inTranslateMode,
                  hasTranslateBtn: !inTranslateMode,
                };
              }
              if (src.includes('翻译图片')) {
                if (src.includes('data-wb-lens-translate-btn')) {
                  inTranslateMode = true;
                  currentUrl = 'https://www.google.com/search?udm=26&stick=H4sSep';
                }
                return {
                  clicked: true,
                  ready: true,
                  tagged: true,
                  tag: 'button',
                  label: '翻译图片',
                };
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              inTranslateMode = false;
              textTabSelected = false;
              currentUrl = 'https://www.google.com/search?udm=26&lns_mode=un';
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      await pluginModule.activate(mock.host);
      // Case A: Original Burmese OCR extracted BEFORE Translate tab -> distinct ocrText & translatedText
      mode = 'with-original';
      const imgA = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('sep_A')]).toString('base64')}`;
      const resA = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [imgA],
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ ocrText: string; translatedText: string }> };

      expect(resA.status).toBe('OK');
      expect(resA.results[0]?.ocrText).toBe('မင်္ဂလာပါ ၂၀၂၆');
      expect(resA.results[0]?.translatedText).toBe('你好 2026');
      expect(resA.results[0]?.ocrText).not.toBe(resA.results[0]?.translatedText);

      // Case B: Original genuinely empty -> ocrText stays '' (never overwritten by translatedText)
      mode = 'empty-original';
      const imgB = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('sep_B')]).toString('base64')}`;
      const resB = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [imgB],
        provider: 'google-lens',
        strictLensOnly: true,
        targetLang: 'zh-CN',
        bypassCache: true,
      })) as { status: string; results: Array<{ ocrText: string; translatedText: string }> };

      expect(resB.status).toBe('OK');
      expect(resB.results[0]?.ocrText).toBe('');
      expect(resB.results[0]?.translatedText).toBe('仅有译文');
      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('executes real happy-dom 2026 Lens pre-translate DOM: waits for delayed 选择文字/复制文字, skips AI Overview copy, and reads positioned Burmese div[role="button"] overlays', async () => {
    const createDomSession = (win: Window, onWait?: (ms: number) => void) => {
      const prevWin = Reflect.get(globalThis, 'window');
      const prevDoc = Reflect.get(globalThis, 'document');
      const runInDom = <T>(fn: (...args: unknown[]) => T, arg?: unknown): T => {
        Reflect.set(globalThis, 'window', win);
        Reflect.set(globalThis, 'document', win.document);
        try {
          return fn(arg);
        } finally {
          Reflect.set(globalThis, 'window', prevWin);
          Reflect.set(globalThis, 'document', prevDoc);
        }
      };

      const session = {
        profileId: 'p-004',
        tabId: 601,
        reusedExistingTab: false,
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: () => () => {},
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://www.google.com/search?udm=26&lns_mode=un',
          title: async () => 'Google Lens',
          content: async () => win.document.documentElement.outerHTML,
          isClosed: () => false,
          goto: async () => {},
          waitForTimeout: async (ms: number) => {
            onWait?.(ms);
          },
          evaluate: (async (fnArg: unknown, arg?: unknown) =>
            runInDom(
              fnArg as (...args: unknown[]) => unknown,
              arg,
            )) as PluginBrowserSessionHandle['page']['evaluate'],
          setInputFiles: async () => {},
          click: async (selector: string) => {
            runInDom(() => {
              const el = win.document.querySelector(selector) as unknown as HTMLElement | null;
              if (!el) throw Error(`NOT_FOUND:${selector}`);
              el.click();
            });
          },
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      } as unknown as PluginBrowserSessionHandle;
      return session;
    };

    const setRect = (
      el: unknown,
      rect: { left: number; top: number; width: number; height: number },
    ) => {
      Reflect.set(el as object, 'getBoundingClientRect', () => ({
        ...rect,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        x: rect.left,
        y: rect.top,
        toJSON: () => rect,
      }));
    };

    // Case 1: Delayed mounting (~3.6s / poll 6) of live 2026 "选择文字" + "复制文字" alongside AI Overview decoy
    const win1 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let aiCopyClicked = false;
    let selectTextClicked = false;
    let copyTextClicked = false;
    let waitTicks1 = 0;

    Reflect.set(win1.navigator, 'clipboard', {
      writeText: async (_txt: string) => {},
    });

    win1.document.body.innerHTML = `
      <div data-ai-overview="1">
        <button id="ai-copy" aria-label="复制">复制</button>
        <button id="ai-copy-ans" aria-label="复制文字回答">复制文字回答</button>
      </div>
      <button id="translate-img">翻译图片</button>
    `;
    const aiCopyBtn = win1.document.querySelector('#ai-copy') as unknown as HTMLElement;
    const aiCopyAnsBtn = win1.document.querySelector('#ai-copy-ans') as unknown as HTMLElement;
    const translateImgBtn = win1.document.querySelector('#translate-img') as unknown as HTMLElement;
    setRect(aiCopyBtn, { left: 600, top: 100, width: 60, height: 30 });
    setRect(aiCopyAnsBtn, { left: 670, top: 100, width: 90, height: 30 });
    setRect(translateImgBtn, { left: 20, top: 400, width: 90, height: 32 });
    aiCopyBtn.addEventListener('click', () => {
      aiCopyClicked = true;
    });
    aiCopyAnsBtn.addEventListener('click', () => {
      aiCopyClicked = true;
    });

    const session1 = createDomSession(win1, (ms) => {
      if (ms === 400) {
        waitTicks1 += 1;
        if (waitTicks1 === 6) {
          // Simulate ~3.6s delayed mount of live 2026 controls on Chrome 004
          const selBtn = win1.document.createElement('button');
          selBtn.id = 'lens-select-text';
          selBtn.textContent = '选择文字';
          setRect(selBtn, { left: 120, top: 400, width: 88, height: 32 });
          selBtn.addEventListener('click', () => {
            selectTextClicked = true;
          });
          win1.document.body.appendChild(selBtn);

          const copyBtn = win1.document.createElement('button');
          copyBtn.id = 'lens-copy-text';
          copyBtn.textContent = '复制文字';
          setRect(copyBtn, { left: 220, top: 400, width: 88, height: 32 });
          copyBtn.addEventListener('click', () => {
            copyTextClicked = true;
            void win1.navigator.clipboard.writeText(
              'စွန့်ကြဲခြင်းအရာသည်သာ၍မဂ်လာရှိ၏\nSaya Myat Nay\n5 Minute Sermon',
            );
          });
          win1.document.body.appendChild(copyBtn);
        }
      }
    });

    const cap1 = await extractLensOriginalTextBeforeTranslate(session1);
    expect(cap1.method).toBe('text-btn-copy');
    expect(cap1.text).toBe('စွန့်ကြဲခြင်းအရာသည်သာ၍မဂ်လာရှိ၏\nSaya Myat Nay\n5 Minute Sermon');
    expect(selectTextClicked).toBe(true);
    expect(copyTextClicked).toBe(true);
    expect(aiCopyClicked).toBe(false);
    expect(waitTicks1).toBe(6);

    // Case 2: Delayed mounting of positioned Burmese div[role="button"] overlays without .IwqbBf / data-wi
    const win2 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let waitTicks2 = 0;
    win2.document.body.innerHTML = `
      <div id="decoy-card" role="button" aria-label="无关搜索结果"><a href="https://example.com">link</a></div>
      <div id="decoy-ui" role="button" aria-label="下载" style="position: absolute;"></div>
    `;
    setRect(win2.document.querySelector('#decoy-card'), {
      left: 500,
      top: 20,
      width: 240,
      height: 80,
    });
    setRect(win2.document.querySelector('#decoy-ui'), { left: 10, top: 10, width: 60, height: 24 });

    const session2 = createDomSession(win2, (ms) => {
      if (ms === 400) {
        waitTicks2 += 1;
        if (waitTicks2 === 4) {
          const w1 = win2.document.createElement('div');
          w1.setAttribute('role', 'button');
          w1.setAttribute('aria-label', 'ဒေသနာ');
          w1.style.position = 'absolute';
          setRect(w1, { left: 40, top: 120, width: 70, height: 24 });

          const w2 = win2.document.createElement('div');
          w2.setAttribute('role', 'button');
          w2.setAttribute('aria-label', '၅ မိနစ်');
          w2.style.position = 'absolute';
          setRect(w2, { left: 120, top: 122, width: 65, height: 24 });

          win2.document.body.appendChild(w1);
          win2.document.body.appendChild(w2);
        }
      }
    });

    expect(await readLensOverlayTokens(session2)).toBe('');
    const cap2 = await extractLensOriginalTextBeforeTranslate(session2);
    expect(cap2.method).toBe('overlay-settle');
    expect(cap2.text).toBe('ဒေသနာ ၅ မိနစ်');
    expect(waitTicks2).toBe(4);

    // Case 3: Exact live 004 (qGspYTFrOYQ) repro — parent-wrapped Burmese div[role="button"] overlays
    // (position:static on leaf, no .IwqbBf, no 选择文字) + right-pane AI Mode e72 "复制文字" next to 答得好/答得不好/针对此回答
    expect(
      isAiModeReplyText(
        '这张图片是一段缅语短视频... [1] (https://www.youtube.com/watch?v=qGspYTFrOYQ)',
      ),
    ).toBe(true);
    expect(isAiModeReplyText('施比受更有福。\n妙奈老师\n五分钟布道')).toBe(false);

    const win3 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let aiModeE72Clicked = false;
    Reflect.set(win3.navigator, 'clipboard', {
      writeText: async (_txt: string) => {},
    });
    win3.document.body.innerHTML = `
      <div id="lens-left">
        <img id="lens-img" src="https://i.ytimg.com/vi/qGspYTFrOYQ/hqdefault.jpg" />
        <div id="overlay-wrapper" style="position: absolute;">
          <div id="tok1" role="button" aria-label="ဒုက္ခ"></div>
          <div id="tok2" role="button" aria-label="ဆင်းရဲခြင်း"></div>
          <div id="tok3" role="button" aria-label="ငါး"></div>
          <div id="tok4" role="button" aria-label="ဒေသနာ"></div>
        </div>
        <button id="btn-translate-img">翻译图片</button>
      </div>
      <div id="right-ai-mode">
        <div class="ai-toolbar">
          <button id="e72" aria-label="复制文字"></button>
          <button id="e73" aria-label="分享"></button>
          <button id="e74" aria-label="答得好"></button>
          <button id="e75" aria-label="答得不好"></button>
          <button id="e76" aria-label="针对此回答的更多选项"></button>
        </div>
        <div id="site-pill" role="button" aria-label="1 个网站" style="position: absolute;"></div>
      </div>
    `;
    setRect(win3.document.querySelector('#lens-img'), {
      left: 40,
      top: 100,
      width: 420,
      height: 300,
    });
    setRect(win3.document.querySelector('#tok1'), { left: 60, top: 140, width: 60, height: 24 });
    setRect(win3.document.querySelector('#tok2'), { left: 130, top: 142, width: 90, height: 24 });
    setRect(win3.document.querySelector('#tok3'), { left: 60, top: 200, width: 40, height: 24 });
    setRect(win3.document.querySelector('#tok4'), { left: 110, top: 202, width: 70, height: 24 });
    setRect(win3.document.querySelector('#btn-translate-img'), {
      left: 40,
      top: 420,
      width: 96,
      height: 32,
    });
    setRect(win3.document.querySelector('#e72'), { left: 600, top: 380, width: 24, height: 24 });
    setRect(win3.document.querySelector('#e73'), { left: 630, top: 380, width: 24, height: 24 });
    setRect(win3.document.querySelector('#e74'), { left: 660, top: 380, width: 24, height: 24 });
    setRect(win3.document.querySelector('#e75'), { left: 690, top: 380, width: 24, height: 24 });
    setRect(win3.document.querySelector('#e76'), { left: 720, top: 380, width: 24, height: 24 });
    setRect(win3.document.querySelector('#site-pill'), {
      left: 600,
      top: 420,
      width: 70,
      height: 24,
    });
    (win3.document.querySelector('#e72') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        aiModeE72Clicked = true;
        void win3.navigator.clipboard.writeText(
          '这张图片是一段缅语短视频 [1](https://www.youtube.com/watch?v=qGspYTFrOYQ)',
        );
      },
    );

    const session3 = createDomSession(win3);
    const cap3 = await extractLensOriginalTextBeforeTranslate(session3);
    expect(cap3.method).toBe('overlay-settle');
    expect(cap3.text).toBe('ဒုက္ခ ဆင်းရဲခြင်း\nငါး ဒေသနာ');
    expect(aiModeE72Clicked).toBe(false);

    // Case 4: Even when 选择文字 is present with NO overlays, tiny AI Mode e72 "复制文字" (24x24) is skipped
    // in favor of the real Lens "复制文本" pill (110x36)
    const win4 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let e72Clicked4 = false;
    let realLensCopyClicked4 = false;
    Reflect.set(win4.navigator, 'clipboard', {
      writeText: async (_txt: string) => {},
    });
    win4.document.body.innerHTML = `
      <div id="lens-toolbar">
        <button id="sel-btn">选择文字</button>
        <button id="real-copy">复制文本</button>
      </div>
      <div class="ai-toolbar">
        <button id="ai-e72" aria-label="复制文字"></button>
        <button id="ai-good" aria-label="答得好"></button>
        <button id="ai-bad" aria-label="答得不好"></button>
      </div>
    `;
    setRect(win4.document.querySelector('#sel-btn'), { left: 40, top: 420, width: 90, height: 36 });
    setRect(win4.document.querySelector('#real-copy'), {
      left: 140,
      top: 420,
      width: 110,
      height: 36,
    });
    setRect(win4.document.querySelector('#ai-e72'), { left: 600, top: 380, width: 24, height: 24 });
    setRect(win4.document.querySelector('#ai-good'), {
      left: 630,
      top: 380,
      width: 24,
      height: 24,
    });
    setRect(win4.document.querySelector('#ai-bad'), { left: 660, top: 380, width: 24, height: 24 });
    (win4.document.querySelector('#ai-e72') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        e72Clicked4 = true;
        void win4.navigator.clipboard.writeText('AI 回复 [1](https://example.com)');
      },
    );
    (win4.document.querySelector('#real-copy') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        realLensCopyClicked4 = true;
        void win4.navigator.clipboard.writeText('ငါးမိနစ်စာ ဒေသနာ');
      },
    );

    const session4 = createDomSession(win4);
    const cap4 = await extractLensOriginalTextBeforeTranslate(session4);
    expect(cap4.method).toBe('text-btn-copy');
    expect(cap4.text).toBe('ငါးမိနစ်စာ ဒေသနာ');
    expect(e72Clicked4).toBe(false);
    expect(realLensCopyClicked4).toBe(true);

    // Case 5: Regression for #193 — ancestor data-attrid="lens-main-container" (contains "ai"!)
    // + CSS background image (no <img>/<canvas>, no position:absolute) MUST still extract Burmese overlays,
    // and empty-overlay page returns structured diag { divBtnTotal, divBtnAfterFilter, sampleRawLabels }
    const win5 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    win5.document.body.innerHTML = `
      <div data-attrid="lens-main-container">
        <div class="bg-image-stage">
          <div id="c5-t1" role="button" aria-label="ဒုက္ခ"></div>
          <div id="c5-t2" role="button" aria-label="ငါး"></div>
          <div id="c5-t3" role="button" aria-label="ဒေသနာ"></div>
        </div>
      </div>
    `;
    setRect(win5.document.querySelector('#c5-t1'), { left: 50, top: 80, width: 55, height: 22 });
    setRect(win5.document.querySelector('#c5-t2'), { left: 112, top: 81, width: 40, height: 22 });
    setRect(win5.document.querySelector('#c5-t3'), { left: 160, top: 82, width: 65, height: 22 });
    const session5 = createDomSession(win5);
    const cap5 = await extractLensOriginalTextBeforeTranslate(session5);
    expect(cap5.method).toBe('overlay-settle');
    expect(cap5.text).toBe('ဒုက္ခ ငါး ဒေသနာ');

    const win6 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    win6.document.body.innerHTML = `<div id="c6-ui" role="button" aria-label="翻译图片"></div>`;
    setRect(win6.document.querySelector('#c6-ui'), { left: 40, top: 400, width: 88, height: 32 });
    const cap6 = await extractLensOriginalTextBeforeTranslate(createDomSession(win6));
    expect(cap6.method).toBe('none');
    expect(cap6.text).toBe('');
    expect(cap6.diag?.divBtnTotal).toBe(1);
    expect(cap6.diag?.divBtnAfterFilter).toBe(1);
    expect(cap6.diag?.sampleRawLabels).toEqual(['翻译图片']);

    // Case 7: Regression for #198 — when Lens <img> is mounted, poll 0 off-image "更新位置信息"
    // and unrelated off-image leaf div[role="button"] MUST NOT terminate polling early; wait until
    // poll 3 mounts on-image Burmese tokens and capture them cleanly!
    const win7 = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let waitTicks7 = 0;
    win7.document.body.innerHTML = `
      <img id="c7-img" src="https://i.ytimg.com/vi/qGspYTFrOYQ/hqdefault.jpg" />
      <div id="c7-loc" role="button" aria-label="更新位置信息"></div>
      <div id="c7-offimg" role="button" aria-label="其他页脚控件"></div>
    `;
    setRect(win7.document.querySelector('#c7-img'), {
      left: 40,
      top: 100,
      width: 420,
      height: 300,
    });
    setRect(win7.document.querySelector('#c7-loc'), { left: 40, top: 820, width: 100, height: 24 });
    setRect(win7.document.querySelector('#c7-offimg'), {
      left: 620,
      top: 500,
      width: 100,
      height: 24,
    });

    const session7 = createDomSession(win7, (ms) => {
      if (ms === 400) {
        waitTicks7 += 1;
        if (waitTicks7 === 3) {
          const b1 = win7.document.createElement('div');
          b1.setAttribute('role', 'button');
          b1.setAttribute('aria-label', 'ဒုက္ခ');
          setRect(b1, { left: 80, top: 150, width: 55, height: 24 });
          const b2 = win7.document.createElement('div');
          b2.setAttribute('role', 'button');
          b2.setAttribute('aria-label', 'ဒေသနာ');
          setRect(b2, { left: 145, top: 151, width: 70, height: 24 });
          win7.document.body.appendChild(b1);
          win7.document.body.appendChild(b2);
        }
      }
    });

    expect(await readLensOverlayTokens(session7)).toBe('');
    const cap7 = await extractLensOriginalTextBeforeTranslate(session7);
    expect(cap7.method).toBe('overlay-settle');
    expect(cap7.text).toBe('ဒုက္ခ ဒေသနာ');
    expect(waitTicks7).toBe(3);
  });

  it('handles Traditional Chinese (hl=zh-TW) Google Lens UI controls and AI Mode noise cleanly', async () => {
    expect(isTargetLanguageSelectorLabel('目標語言選擇器：中文（簡體）')).toBe(true);
    expect(isAiModeReplyText('AI 模式已回覆 [1](https://example.com)')).toBe(true);
    expect(isAiModeReplyText('AI 模式已回覆 說明 https://example.com')).toBe(true);

    const win = new Window({ url: 'https://www.google.com/search?udm=26&lns_mode=un' });
    let selectClicked = false;
    let copyClicked = false;
    let decoyClicked = false;

    Reflect.set(win.navigator, 'clipboard', {
      writeText: async (_txt: string) => {},
    });

    win.document.body.innerHTML = `
      <div data-ai-overview="1">
        <button id="tw-ai-copy" aria-label="複製文字"></button>
      </div>
      <div id="tw-lens-toolbar">
        <button id="tw-translate">翻譯圖片</button>
        <button id="tw-select">選擇文字</button>
        <button id="tw-copy">複製文字</button>
      </div>
      <div id="tw-match" role="button" aria-label="完全相符的結果"></div>
      <div id="tw-similar" role="button" aria-label="相似的影像內容"></div>
      <div id="tw-a11y" role="button" aria-label="無障礙說明"></div>
    `;

    const setRect = (
      el: unknown,
      rect: { left: number; top: number; width: number; height: number },
    ) => {
      Reflect.set(el as object, 'getBoundingClientRect', () => ({
        ...rect,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        x: rect.left,
        y: rect.top,
        toJSON: () => rect,
      }));
    };

    setRect(win.document.querySelector('#tw-ai-copy'), {
      left: 600,
      top: 380,
      width: 24,
      height: 24,
    });
    setRect(win.document.querySelector('#tw-translate'), {
      left: 20,
      top: 420,
      width: 88,
      height: 34,
    });
    setRect(win.document.querySelector('#tw-select'), {
      left: 118,
      top: 420,
      width: 88,
      height: 34,
    });
    setRect(win.document.querySelector('#tw-copy'), { left: 216, top: 420, width: 88, height: 34 });
    setRect(win.document.querySelector('#tw-match'), {
      left: 500,
      top: 480,
      width: 120,
      height: 28,
    });
    setRect(win.document.querySelector('#tw-similar'), {
      left: 500,
      top: 520,
      width: 120,
      height: 28,
    });
    setRect(win.document.querySelector('#tw-a11y'), { left: 20, top: 20, width: 90, height: 24 });

    (win.document.querySelector('#tw-ai-copy') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        decoyClicked = true;
      },
    );
    (win.document.querySelector('#tw-select') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        selectClicked = true;
      },
    );
    (win.document.querySelector('#tw-copy') as unknown as HTMLElement).addEventListener(
      'click',
      () => {
        copyClicked = true;
        void win.navigator.clipboard.writeText('မြန်မာ ဝိညာဥ်တော်\n5 Minute Sermon');
      },
    );

    const prevWin = Reflect.get(globalThis, 'window');
    const prevDoc = Reflect.get(globalThis, 'document');
    const runInDom = <T>(fn: (...args: unknown[]) => T, arg?: unknown): T => {
      Reflect.set(globalThis, 'window', win);
      Reflect.set(globalThis, 'document', win.document);
      try {
        return fn(arg);
      } finally {
        Reflect.set(globalThis, 'window', prevWin);
        Reflect.set(globalThis, 'document', prevDoc);
      }
    };

    const session = {
      profileId: 'p-ig1',
      tabId: 701,
      reusedExistingTab: false,
      signal: new AbortController().signal,
      guard: () => {},
      onResponse: () => () => {},
      captureScreenshot: async () => new Uint8Array(),
      page: {
        url: () => 'https://www.google.com/search?udm=26&lns_mode=un&hl=zh-TW',
        title: async () => 'Google 智慧鏡頭',
        content: async () => win.document.documentElement.outerHTML,
        isClosed: () => false,
        goto: async () => {},
        waitForTimeout: async () => {},
        evaluate: (async (fnArg: unknown, arg?: unknown) =>
          runInDom(
            fnArg as (...args: unknown[]) => unknown,
            arg,
          )) as PluginBrowserSessionHandle['page']['evaluate'],
        setInputFiles: async () => {},
        click: async (selector: string) => {
          runInDom(() => {
            const el = win.document.querySelector(selector) as unknown as HTMLElement | null;
            if (!el) throw Error(`NOT_FOUND:${selector}`);
            el.click();
          });
        },
        fill: async () => {},
        press: async () => {},
        addInitScript: async () => {},
        bringToFront: async () => {},
      },
    } as unknown as PluginBrowserSessionHandle;

    expect(await readLensOverlayTokens(session)).toBe('');
    const cap = await extractLensOriginalTextBeforeTranslate(session);
    expect(cap.method).toBe('text-btn-copy');
    expect(cap.text).toBe('မြန်မာ ဝိညာဥ်တော်\n5 Minute Sermon');
    expect(selectClicked).toBe(true);
    expect(copyClicked).toBe(true);
    expect(decoyClicked).toBe(false);
  });

  it('trips GoogleLensProvider circuit breaker after 3 consecutive failures and emits LENS_OCR_FAILED_DIAG', async () => {
    const provider = new GoogleLensProvider();
    const traces: Array<{ event: string; data: Record<string, unknown> }> = [];
    let uploadCalls = 0;

    const fakeSession: PluginBrowserSessionHandle = {
      profileId: 'p-ig1',
      tabId: 702,
      reusedExistingTab: false,
      signal: new AbortController().signal,
      guard: () => {},
      onResponse: () => () => {},
      captureScreenshot: async () => new Uint8Array(),
      page: {
        url: () => 'https://www.google.com/search?udm=26&lns_mode=un&hl=zh-TW',
        title: async () => 'Google 智慧鏡頭',
        content: async () => '<html><body><input name="encoded_image" type="file" /></body></html>',
        isClosed: () => false,
        goto: async () => {},
        waitForTimeout: async () => {},
        evaluate: (async (fnArg: unknown) => {
          const src = String(fnArg);
          if (src.includes('encoded_image')) {
            return 'input[name="encoded_image"]';
          }
          if (src.includes('Translate image')) {
            return { ready: false };
          }
          if (src.includes('sampleButtons')) {
            return {
              url: 'https://www.google.com/search?udm=26&lns_mode=un&hl=zh-TW',
              title: 'Google 智慧鏡頭',
              sampleButtons: ['翻譯圖片', '以圖搜尋'],
            };
          }
          return '';
        }) as PluginBrowserSessionHandle['page']['evaluate'],
        setInputFiles: async () => {
          uploadCalls += 1;
        },
        click: async () => {},
        fill: async () => {},
        press: async () => {},
        addInitScript: async () => {},
        bringToFront: async () => {},
      },
    };

    const out = await provider.ocrImages({
      session: fakeSession,
      items: Array.from({ length: 5 }, (_, idx) => ({
        source: `https://img.example/tw_${idx}.jpg`,
        tempFilePath: `C:/tmp/tw_${idx}.jpg`,
        contentHash: `hash_${idx}`,
      })),
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      onTrace: (event, data) => traces.push({ event, data }),
    });

    expect(uploadCalls).toBe(2);
    expect(out).toHaveLength(5);
    expect(out.slice(0, 2).map((r) => r.error)).toEqual([
      'Google Lens 未能提取到可用文本结果',
      'Google Lens 未能提取到可用文本结果',
    ]);
    expect(out.slice(2).map((r) => r.error)).toEqual([
      'Google Lens 连续失败已熔断，快速切换备用引擎',
      'Google Lens 连续失败已熔断，快速切换备用引擎',
      'Google Lens 连续失败已熔断，快速切换备用引擎',
    ]);
    expect(traces.filter((t) => t.event === 'LENS_OCR_FAILED_DIAG')).toHaveLength(2);
  });

  it('safeClickLensControl skips Playwright CDP click when obscured or off-viewport and falls back to DOM click cleanly', async () => {
    const win = new Window({ url: 'https://www.google.com/search?udm=26&hl=zh-TW' });
    Reflect.set(win, 'innerWidth', 1008);
    Reflect.set(win, 'innerHeight', 550);
    win.document.body.innerHTML = `
      <div id="cover"></div>
      <button id="target-btn">翻譯圖片</button>
    `;
    const btn = win.document.querySelector('#target-btn') as unknown as HTMLElement;
    const cover = win.document.querySelector('#cover') as unknown as HTMLElement;
    let domClicks = 0;
    let cdpClicks = 0;
    btn.addEventListener('click', () => {
      domClicks += 1;
    });
    Reflect.set(btn, 'scrollIntoView', () => {});
    Reflect.set(btn, 'getBoundingClientRect', () => ({
      left: 100,
      top: 200,
      width: 80,
      height: 32,
      right: 180,
      bottom: 232,
      x: 100,
      y: 200,
    }));

    // Case 1: elementFromPoint returns covering overlay -> MUST skip CDP click (zero 35s RPC leak) and trigger DOM click
    Reflect.set(win.document, 'elementFromPoint', () => cover);
    const prevWin = Reflect.get(globalThis, 'window');
    const prevDoc = Reflect.get(globalThis, 'document');
    const runInDom = <T>(fn: (...args: unknown[]) => T, arg?: unknown): T => {
      Reflect.set(globalThis, 'window', win);
      Reflect.set(globalThis, 'document', win.document);
      try {
        return fn(arg);
      } finally {
        Reflect.set(globalThis, 'window', prevWin);
        Reflect.set(globalThis, 'document', prevDoc);
      }
    };
    const session = {
      profileId: 'p-ig1',
      tabId: 705,
      reusedExistingTab: false,
      signal: new AbortController().signal,
      guard: () => {},
      onResponse: () => () => {},
      captureScreenshot: async () => new Uint8Array(),
      page: {
        url: () => 'https://www.google.com/search?udm=26',
        title: async () => 'Google Lens',
        content: async () => '',
        isClosed: () => false,
        goto: async () => {},
        waitForTimeout: async () => {},
        evaluate: (async (fnArg: unknown, arg?: unknown) =>
          runInDom(
            fnArg as (...args: unknown[]) => unknown,
            arg,
          )) as PluginBrowserSessionHandle['page']['evaluate'],
        setInputFiles: async () => {},
        click: async () => {
          cdpClicks += 1;
          btn.click();
        },
        fill: async () => {},
        press: async () => {},
        addInitScript: async () => {},
        bringToFront: async () => {},
      },
    } as unknown as PluginBrowserSessionHandle;

    const obscuredRes = await safeClickLensControl(session, '#target-btn');
    expect(obscuredRes).toEqual({ ok: true, via: 'dom' });
    expect(cdpClicks).toBe(0);
    expect(domClicks).toBe(1);

    // Case 2: Unobstructed + focused element -> uses CDP click cleanly
    Reflect.set(win.document, 'elementFromPoint', () => btn);
    Reflect.set(win.document, 'hasFocus', () => true);
    const clearRes = await safeClickLensControl(session, '#target-btn');
    expect(clearRes).toEqual({ ok: true, via: 'cdp' });
    expect(cdpClicks).toBe(1);
    expect(domClicks).toBe(2);

    // Case 3: Unfocused background Chrome window -> skips CDP click (zero 11s RPC timeout leak) and fires DOM click
    Reflect.set(win.document, 'hasFocus', () => false);
    const unfocusedRes = await safeClickLensControl(session, '#target-btn');
    expect(unfocusedRes).toEqual({ ok: true, via: 'dom' });
    expect(cdpClicks).toBe(1);
    expect(domClicks).toBe(3);
  });

  it('single-slot executeOcrBatchWithSlots catches Lens CDP timeout, releases slot, and recovers via TabWorker fallback', async () => {
    expect(LENS_CARRIER_CONSECUTIVE_FAILURE_LIMIT).toBe(2);
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-ocr-single-fallback-'));
    const mock = createMockHost(tmpRoot);
    let slotReleased = false;
    let workerFallbackCalls = 0;
    try {
      const store = new OcrCacheStore(mock.host);
      const pngDataUrl = `data:image/png;base64,${Buffer.from(PNG_MAGIC).toString('base64')}`;
      const outcome = await executeOcrBatchWithSlots(
        {
          host: mock.host,
          cacheStore: store,
          providers: {
            'google-lens': new GoogleLensProvider(),
            'google-translate': {
              id: 'google-translate',
              name: 'GT',
              supportsTextTranslate: true,
              buildInitialOcrUrl: () => 'https://translate.google.com/',
              buildInitialTextUrl: () => 'https://translate.google.com/',
              ocrImages: async () => [],
              translateTexts: async () => [],
            },
          },
          workerClient: {
            ocrImages: async (params: { items: ReadonlyArray<{ source: string }> }) => {
              workerFallbackCalls += 1;
              return {
                tabId: 901,
                url: 'https://translate.google.com/',
                outputs: params.items.map((it) => ({
                  source: it.source,
                  status: 'OK' as const,
                  ocrText: '',
                  translatedText: '工人回退译文',
                  detectedLang: 'my',
                })),
              };
            },
          } as unknown as Parameters<typeof executeOcrBatchWithSlots>[0]['workerClient'],
          tabManager: {
            withSession: async () => {
              throw new Error('page.goto: Timeout 25000ms exceeded.');
            },
          } as unknown as Parameters<typeof executeOcrBatchWithSlots>[0]['tabManager'],
          findWorkerTranslateProfile: async () => 'p-worker-004',
          syncWorkerBatchOutcome: () => {},
          syncServiceStatus: () => {},
          translateOcrTextsViaLegacyOrWorker: async () => false,
        },
        {
          slots: [
            {
              mode: 'legacy',
              profileId: 'p-ig1',
              controller: new AbortController(),
              release: () => {
                slotReleased = true;
              },
            },
          ],
          uncached: [
            {
              index: 0,
              fetched: {
                source: pngDataUrl,
                sourcePreview: 'thumb_0',
                format: { ext: '.png', mime: 'image/png' },
                bytes: PNG_MAGIC,
                contentHash: 'h_single_0',
              },
            },
            {
              index: 1,
              fetched: {
                source: pngDataUrl,
                sourcePreview: 'thumb_1',
                format: { ext: '.png', mime: 'image/png' },
                bytes: PNG_MAGIC,
                contentHash: 'h_single_1',
              },
            },
          ],
          providerId: 'google-lens',
          effectiveProviderId: 'google-lens',
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          bypassCache: true,
          strictLensOnly: true,
          autoFallbackToTranslate: true,
        },
      );

      expect(slotReleased).toBe(true);
      expect(workerFallbackCalls).toBe(1);
      expect(outcome.working).toHaveLength(2);
      expect(
        outcome.working.every(
          (w) => w.usedProvider === 'google-translate' && w.output?.status === 'OK',
        ),
      ).toBe(true);
      expect(outcome.working[0]?.output?.translatedText).toBe('工人回退译文');
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects untranslated Burmese Lens output, bypasses poisoned non-CJK cache, and translates ocrText to Chinese via TabWorker', async () => {
    expect(matchesExpectedTargetScript('ဘုရားသခင်သည်', 'zh-CN')).toBe(false);
    expect(matchesExpectedTargetScript('上帝是爱', 'zh-CN')).toBe(true);

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-lens-untranslated-'));
    let translateCalls = 0;

    const callWorkerMethod = async (method: string) => {
      if (method === 'ping' || method === 'checkGate') {
        return { ok: true, blocked: false, url: 'https://translate.google.com/' };
      }
      if (method === 'translateBatch') {
        translateCalls += 1;
        const outer = JSON.stringify([
          [
            'wrb.fr',
            'MkEWBc',
            JSON.stringify([['my', null, 'my'], [[[null, null, null, null, null, [['上帝']]]]]]),
            null,
            null,
            null,
            '1',
          ],
        ]);
        return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` };
      }
      return { ok: false, status: 500, rawText: '' };
    };

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      ensure: async (opts) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return {
          profileId: opts.profileId,
          tabId: 801,
          windowId: 1,
          url: 'https://translate.google.com/',
          title: 'Google Translate',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: false,
          created: true,
          close: async () => true,
          call: async <T = unknown>(method: string) => (await callWorkerMethod(method)) as T,
        };
      },
      call: async <T = unknown>(opts: { workerKey: string; method: string; params?: unknown }) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        return (await callWorkerMethod(opts.method)) as T;
      },
      getActiveWorkers: () => [],
    };

    const mock = createMockHost(tmpRoot, {
      workers,
      readyProfilesByService: { 'google-lens': ['p-ig1'], 'google-translate': ['p-004'] },
      withSession: async (opts, fn) => {
        let currentUrl = 'https://www.google.com/';
        let inTranslateMode = false;

        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: 802,
          reusedExistingTab: false,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google Lens',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (url) => {
              currentUrl = url;
              inTranslateMode = false;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
              if (src.includes('data-text')) return inTranslateMode ? '' : 'ဘုရားသခင်သည်';
              if (src.includes('hasCopy')) {
                return {
                  hasCopy: true,
                  langLabel: '目標語言選擇器：中文（簡體）',
                  hasShowOriginal: inTranslateMode,
                  hasTranslateBtn: !inTranslateMode,
                };
              }
              if (src.includes('__wbLensCopiedText') && src.includes('ignoredLabels')) {
                // Lens fails to translate overlay into Chinese -> returns raw Burmese tokens!
                return {
                  text: 'ဘုရားသခင်သည်',
                  spyText: '',
                  overlayText: 'ဘုရားသခင်သည်',
                  path: 'overlay',
                };
              }
              if (src.includes('__wbLensCopiedText')) return { found: true, text: '' };
              if (src.includes('翻譯圖片')) {
                if (src.includes('data-wb-lens-translate-btn')) {
                  inTranslateMode = true;
                  currentUrl = 'https://www.google.com/search?udm=26&stick=H4sRaw';
                }
                return {
                  clicked: true,
                  ready: true,
                  tagged: true,
                  tag: 'button',
                  label: '翻譯圖片',
                };
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              inTranslateMode = false;
              currentUrl = 'https://www.google.com/search?udm=26&lns_mode=un';
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {},
          },
        };
        return await fn(session);
      },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });
      const pngBytes = Buffer.concat([PNG_MAGIC, Buffer.from('burmese-ocr-poison-test')]);
      const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
      const contentHash = createHash('sha256').update(pngBytes).digest('hex');

      // Seed poisoned non-CJK OCR cache row (like the 17 pre-fix live rows)
      store.put({
        kind: 'ocr',
        contentHash,
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        provider: 'google-lens',
        sourcePreview: pngDataUrl,
        ocrText: 'ဘုရားသခင်သည်',
        translatedText: 'ဘုရားသခင်သည်',
        detectedLang: '',
      });

      const res = await service.ocrImages({
        images: [pngDataUrl],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: false,
      });

      expect(translateCalls).toBe(1);
      expect(res.cacheHits).toBe(0);
      expect(res.status).toBe('OK');
      expect(res.results[0]?.ocrText).toBe('ဘုရားသခင်သည်');
      expect(res.results[0]?.translatedText).toBe('上帝');

      // Second call hits clean healed cache with Chinese translation
      const res2 = await service.ocrImages({
        images: [pngDataUrl],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: false,
      });
      expect(res2.cacheHits).toBe(1);
      expect(res2.results[0]?.translatedText).toBe('上帝');
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('circuit-breaks a hung Lens OCR image and KERNEL_DEBUGGER_DETACHED carrier without stalling the batch', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bw-ocr-detach-'));
    const detachedProfiles: string[] = [];
    const statusErrors: Array<{ profileId: string; message?: string }> = [];
    const logs: Array<{ level: string; event: string; data?: Record<string, unknown> }> = [];
    const mock = createMockHost(tmpRoot, {
      onLog: (level, event, data) => logs.push({ level, event, data }),
    });
    const pngBytes = Buffer.concat([PNG_MAGIC, Buffer.from('detach-timeout-test')]);
    const mkEntry = (idx: number) => ({
      index: idx,
      fetched: {
        source: `https://example.invalid/img-${idx}.png`,
        sourcePreview: `https://example.invalid/img-${idx}.png`,
        bytes: new Uint8Array(pngBytes),
        format: { format: 'png' as const, mimeType: 'image/png', ext: '.png' },
        contentHash: createHash('sha256').update(`img-${idx}`).digest('hex'),
      },
    });
    try {
      const slotHang = {
        mode: 'legacy' as const,
        profileId: 'p-hang',
        controller: new AbortController(),
        markDetached: () => detachedProfiles.push('p-hang'),
        release: () => {},
      };
      const slotDetach = {
        mode: 'legacy' as const,
        profileId: 'p-detach',
        controller: new AbortController(),
        markDetached: () => detachedProfiles.push('p-detach'),
        release: () => {},
      };
      const slotHealthy = {
        mode: 'legacy' as const,
        profileId: 'p-ok',
        controller: new AbortController(),
        markDetached: () => detachedProfiles.push('p-ok'),
        release: () => {},
      };

      const fakeSession = (profileId: string) =>
        ({
          profileId,
          tabId: 1,
          reusedExistingTab: false,
          page: { url: () => 'https://lens.google.com/' },
        }) as unknown as PluginBrowserSessionHandle;

      const t0 = Date.now();
      const outcome = await executeOcrBatchWithSlots(
        {
          host: mock.host,
          cacheStore: new OcrCacheStore(mock.host),
          providers: {
            'google-lens': {
              id: 'google-lens',
              ocrImages: async ({ session, items }) => {
                if (session.profileId === 'p-hang') {
                  // Simulate an infinite hang inside Lens OCR (never resolves!)
                  return await new Promise(() => {});
                }
                if (session.profileId === 'p-detach') {
                  return items.map((it) => ({
                    source: it.source,
                    status: 'FAILED' as const,
                    ocrText: '',
                    translatedText: '',
                    detectedLang: '',
                    error: 'KERNEL_DEBUGGER_DETACHED: DevTools protocol detached',
                  }));
                }
                await new Promise((r) => setTimeout(r, 60));
                return items.map((it) => ({
                  source: it.source,
                  status: 'OK' as const,
                  ocrText: `OK_${it.source}`,
                  translatedText: '',
                  detectedLang: 'my',
                }));
              },
              translateTexts: async () => [],
            },
            'google-translate': {
              id: 'google-translate',
              ocrImages: async () => [],
              translateTexts: async () => [],
            },
          },
          workerClient: {} as never,
          tabManager: {
            withSession: async (opts, fn) => await fn(fakeSession(opts.profileId)),
          } as never,
          findWorkerTranslateProfile: async () => null,
          syncWorkerBatchOutcome: () => {},
          syncServiceStatus: (ev) => {
            if (ev.status === 'error')
              statusErrors.push({ profileId: ev.profileId, message: ev.message });
          },
          translateOcrTextsViaLegacyOrWorker: async () => false,
        },
        {
          slots: [slotHang, slotDetach, slotHealthy],
          uncached: [mkEntry(0), mkEntry(1), mkEntry(2), mkEntry(3)],
          providerId: 'google-lens',
          effectiveProviderId: 'google-lens',
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          bypassCache: true,
          strictLensOnly: true,
          autoFallbackToTranslate: false,
          skipTranslation: true,
          perImageTimeoutMs: 120,
          sessionGuardSlackMs: 200,
        },
      );
      const elapsedMs = Date.now() - t0;

      // Completed rapidly (well under 3s) without hanging!
      expect(elapsedMs).toBeLessThan(3000);
      // Both bad carriers were detached & aborted; healthy carrier stayed untouched
      expect(detachedProfiles).toContain('p-hang');
      expect(detachedProfiles).toContain('p-detach');
      expect(detachedProfiles).not.toContain('p-ok');
      expect(slotHang.controller.signal.aborted).toBe(true);
      expect(slotDetach.controller.signal.aborted).toBe(true);
      expect(statusErrors.some((e) => e.profileId === 'p-hang')).toBe(true);
      expect(statusErrors.some((e) => e.profileId === 'p-detach')).toBe(true);
      // All 4 items got requeued/processed by the healthy carrier with 0 hangs!
      expect(outcome.working.every((w) => w.output?.status === 'OK')).toBe(true);
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('M1: Pure-OCR skipTranslation, search?q=good single-tab reuse, qfmetadata correlation & blank fast-exit', () => {
  it('recognizes q=good Lens URLs strictly while rejecting q=hello, and parses qfmetadata O[0][2][0][0] & empty payloads', () => {
    expect(isGoogleLensUrl('https://www.google.com/search?q=good')).toBe(true);
    expect(isGoogleLensUrl('https://www.google.com/search?q=good&hl=zh-CN')).toBe(true);
    expect(isGoogleLensUrl('https://www.google.com/search?q=hello')).toBe(false);
    expect(isGoogleLensUrl('https://www.google.com/search?q=good+morning')).toBe(false);
    expect(isGoogleLensUrl('https://www.google.com/search?vsrid=xyz123&udm=26&lns_mode=un')).toBe(
      true,
    );

    expect(isGoogleLensUploadPageUrl('https://www.google.com/search?q=good')).toBe(true);
    expect(isGoogleLensUploadPageUrl('https://www.google.com/search?q=hello')).toBe(false);
    expect(
      isGoogleLensUploadPageUrl('https://www.google.com/search?vsrid=xyz123&udm=26&lns_mode=un'),
    ).toBe(false);
    expect(extractVsridFromUrl('https://www.google.com/search?vsrid=Abc_123&udm=26')).toBe(
      'Abc_123',
    );

    const qfPayload =
      ")]}\'\n\n" +
      JSON.stringify([
        [
          null,
          null,
          [
            [
              [
                [
                  null,
                  [
                    [
                      [
                        [null, 'ခရစ်တော်၏'],
                        [null, 'တရား'],
                        [null, 'ပလ္လင်'],
                      ],
                    ],
                    [
                      [
                        [null, 'Hello'],
                        [null, ','],
                        [null, 'world'],
                        [null, '!'],
                      ],
                    ],
                  ],
                ],
              ],
            ],
          ],
        ],
      ]);
    expect(parseQfmetadataPayload(qfPayload)).toEqual({
      hasTextTree: true,
      text: 'ခရစ်တော်၏ တရား ပလ္လင်\nHello, world!',
    });

    const emptyQf = ")]}\'\n\n" + JSON.stringify([[null, null, null, false]]);
    expect(parseQfmetadataPayload(emptyQf)).toEqual({
      hasTextTree: false,
      text: '',
    });

    const htmlDoc = `<html data-model-data="${JSON.stringify([
      [null, null, [[[[null, [[[[null, 'ဒေသနာ']]]]]]]]],
    ]).replace(/"/g, '&quot;')}"><body></body></html>`;
    expect(parseQfmetadataFromHtml(htmlDoc)).toEqual({
      hasTextTree: true,
      text: 'ဒေသနာ',
    });
  });

  it('forwards skipTranslation in both single-slot and multi-carrier runner paths, isolates __ocr_only__ cache, and guarantees 0 google-translate fallbacks', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-skip-trans-'));
    let translateFallbackCalls = 0;
    let translateImageClickAttempts = 0;
    const sessionOptsSeen: PluginBrowserSessionOptions[] = [];
    let bringToFrontCalls = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        translateFallbackCalls += 1;
        throw new Error('GOOGLE_TRANSLATE_MUST_NOT_BE_CALLED');
      },
      call: async (opts) => {
        if (opts.workerKey === 'chrome-ocr-translate--lens') {
          throw new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good');
        }
        translateFallbackCalls += 1;
        throw new Error('GOOGLE_TRANSLATE_MUST_NOT_BE_CALLED');
      },
    };

    let lensForceFail = false;
    const mock = createMockHost(tmpRoot, {
      workers,
      profiles: [
        {
          id: 'p-1',
          displayName: 'P1',
          alias: 'P1',
          browserName: 'Chrome 1',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          account: { state: 'logged-in', id: '1', name: 'A', identityType: null },
        },
        {
          id: 'p-2',
          displayName: 'P2',
          alias: 'P2',
          browserName: 'Chrome 2',
          groupId: null,
          online: true,
          readyForTasks: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          account: { state: 'logged-in', id: '2', name: 'B', identityType: null },
        },
      ],
      readyProfilesByService: { 'google-lens': ['p-1', 'p-2'], 'google-translate': ['p-1'] },
      withSession: async (opts, fn) => {
        sessionOptsSeen.push(opts);
        if (opts.purpose?.includes('fallback') || opts.purpose?.includes('translate-text')) {
          translateFallbackCalls += 1;
          throw new Error('GOOGLE_TRANSLATE_MUST_NOT_BE_CALLED');
        }
        let currentUrl = 'https://www.google.com/search?q=good';
        let uploadedIdx = 0;
        const session: PluginBrowserSessionHandle = {
          profileId: opts.profileId,
          tabId: opts.profileId === 'p-1' ? 101 : 102,
          reusedExistingTab: false,
          signal: opts.signal,
          guard: () => {},
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
          page: {
            url: () => currentUrl,
            title: async () => 'Google',
            content: async () => '<html></html>',
            isClosed: () => false,
            goto: async (u) => {
              currentUrl = u;
            },
            waitForTimeout: async () => {},
            evaluate: (async (fnArg: unknown) => {
              const src = String(fnArg);
              if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
              if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
              if (src.includes('data-text')) {
                return lensForceFail ? '' : `မြန်မာ_${opts.profileId}_${uploadedIdx}`;
              }
              if (src.includes('data-wb-lens-translate-btn') || src.includes('Translate image')) {
                translateImageClickAttempts += 1;
                return { clicked: !lensForceFail, ready: !lensForceFail };
              }
              return '';
            }) as PluginBrowserSessionHandle['page']['evaluate'],
            setInputFiles: async () => {
              uploadedIdx += 1;
              currentUrl = `https://www.google.com/search?vsrid=v_${opts.profileId}_${uploadedIdx}&udm=26&lns_mode=un`;
            },
            click: async () => {},
            fill: async () => {},
            press: async () => {},
            addInitScript: async () => {},
            bringToFront: async () => {
              bringToFrontCalls += 1;
            },
          },
        };
        return await fn(session);
      },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });

      // 1. Multi-carrier path with skipTranslation: true
      const imgA = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('m1_a')]).toString('base64')}`;
      const imgB = `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('m1_b')]).toString('base64')}`;
      const multiRes = await service.ocrImages({
        images: [imgA, imgB],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        skipTranslation: true,
        fallbackToTranslateOnFailure: true,
        bypassCache: false,
      });

      expect(multiRes.status).toBe('OK');
      expect(multiRes.results.every((r) => r.translatedText === '')).toBe(true);
      expect(multiRes.results.every((r) => r.ocrText.startsWith('မြန်မာ_'))).toBe(true);
      expect(translateFallbackCalls).toBe(0);
      expect(translateImageClickAttempts).toBe(0);
      expect(bringToFrontCalls).toBe(0);
      expect(sessionOptsSeen.every((o) => o.keepTabOpen === true && o.foreground !== true)).toBe(
        true,
      );

      // Verify __ocr_only__ cache isolation: repeat skipTranslation hits cache, while zh-CN misses
      const cachedPure = await service.ocrImages({
        images: [imgA],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        skipTranslation: true,
        bypassCache: false,
      });
      expect(cachedPure.cacheHits).toBe(1);
      expect(cachedPure.results[0]?.translatedText).toBe('');

      // 2. Single-slot executeOcrBatchWithSlots path directly verifies skipTranslation forwarding
      const seenSkipFlags: Array<boolean | undefined> = [];
      const singleOutcome = await executeOcrBatchWithSlots(
        {
          host: mock.host,
          cacheStore: store,
          providers: {
            'google-lens': {
              id: 'google-lens',
              name: 'Lens',
              supportsTextTranslate: false,
              buildInitialOcrUrl: () => 'https://www.google.com/search?q=good',
              buildInitialTextUrl: () => 'https://translate.google.com/',
              ocrImages: async (inp) => {
                seenSkipFlags.push(inp.skipTranslation);
                return inp.items.map((it) => ({
                  source: it.source,
                  status: 'OK' as const,
                  outcomeKind: 'TEXT_FOUND' as const,
                  ocrText: 'Pure Burmese',
                  translatedText: inp.skipTranslation ? '' : 'SHOULD_NOT_HAPPEN',
                  detectedLang: '',
                }));
              },
              translateTexts: async () => [],
            },
            'google-translate': {
              id: 'google-translate',
              name: 'GT',
              supportsTextTranslate: true,
              buildInitialOcrUrl: () => 'https://translate.google.com/',
              buildInitialTextUrl: () => 'https://translate.google.com/',
              ocrImages: async () => {
                translateFallbackCalls += 1;
                throw new Error('NO_FALLBACK_ALLOWED');
              },
              translateTexts: async () => [],
            },
          },
          workerClient: mock.host.workers as never,
          tabManager: {
            withSession: async (opts, fn) =>
              await fn({
                profileId: opts.profileId,
                tabId: 103,
                reusedExistingTab: false,
                signal: opts.signal,
                guard: () => {},
                onResponse: () => () => {},
                captureScreenshot: async () => new Uint8Array(),
                page: { url: () => 'https://www.google.com/search?q=good' } as never,
              }),
          } as never,
          findWorkerTranslateProfile: async () => null,
          syncWorkerBatchOutcome: () => {},
          syncServiceStatus: () => {},
          translateOcrTextsViaLegacyOrWorker: async () => {
            translateFallbackCalls += 1;
            return false;
          },
        },
        {
          slots: [
            {
              mode: 'legacy',
              profileId: 'p-1',
              controller: new AbortController(),
              release: () => {},
            },
          ],
          uncached: [
            {
              index: 0,
              fetched: {
                source: imgA,
                sourcePreview: 'a',
                format: { ext: '.png', mime: 'image/png' },
                bytes: PNG_MAGIC,
                contentHash: 'h_single_skip',
              },
            },
          ],
          providerId: 'google-lens',
          effectiveProviderId: 'google-lens',
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          bypassCache: true,
          strictLensOnly: true,
          autoFallbackToTranslate: false,
          skipTranslation: true,
        },
      );
      expect(seenSkipFlags).toEqual([true]);
      expect(singleOutcome.working[0]?.output?.translatedText).toBe('');
      expect(translateFallbackCalls).toBe(0);

      // 3. strictLensOnly: true without fallbackToTranslateOnFailure: true enforces 0 fallback even on Lens failure
      lensForceFail = true;
      const strictFailRes = await service.ocrImages({
        images: [
          `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from('m1_strict_fail')]).toString('base64')}`,
        ],
        provider: 'google-lens',
        profileId: 'p-1',
        targetLang: 'zh-CN',
        strictLensOnly: true,
        bypassCache: true,
      });
      expect(strictFailRes.status).toBe('FAILED');
      expect(translateFallbackCalls).toBe(0);

      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reuses single search?q=good tab via Collapse Lensed image -> Search by image, correlates qfmetadata by vsrid, falls back to leaf overlays, and exits NO_TEXT rapidly on blank images', async () => {
    const win = new Window({ url: 'https://www.google.com/search?q=good' });
    const prevWin = Reflect.get(globalThis, 'window');
    const prevDoc = Reflect.get(globalThis, 'document');
    const initScripts: Array<() => void> = [];
    const gotoUrls: string[] = [];
    let itemStep = 0;

    const runInWin = <T>(fn: (...args: unknown[]) => T, arg?: unknown): T => {
      Reflect.set(globalThis, 'window', win);
      Reflect.set(globalThis, 'document', win.document);
      try {
        return fn(arg);
      } finally {
        Reflect.set(globalThis, 'window', prevWin);
        Reflect.set(globalThis, 'document', prevDoc);
      }
    };

    const setBox = (
      el: Element | null,
      rect: { left: number; top: number; width: number; height: number },
    ) => {
      if (!el) return;
      Reflect.set(el, 'getBoundingClientRect', () => ({
        ...rect,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        x: rect.left,
        y: rect.top,
        toJSON: () => rect,
      }));
    };

    const mountSearchByImagePage = () => {
      win.document.body.innerHTML = `<div id="cam" role="button" aria-label="Search by image"></div>`;
      const cam = win.document.querySelector('#cam');
      setBox(cam, { left: 400, top: 20, width: 32, height: 32 });
      cam?.addEventListener('click', () => {
        if (!win.document.querySelector('input[name="encoded_image"]')) {
          const inp = win.document.createElement('input');
          inp.setAttribute('name', 'encoded_image');
          inp.setAttribute('type', 'file');
          win.document.body.appendChild(inp);
        }
      });
    };

    mountSearchByImagePage();
    Reflect.set(win, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('vsrid=vsrid_item1_aaaaaa')) {
        if (itemStep === 1) {
          const qf1 =
            ")]}\'\n\n" + JSON.stringify([[null, null, [[[[null, [[[[null, 'မင်္ဂလာပါ']]]]]]]]]]);
          return new Response(qf1, { status: 200 });
        }
        const staleQf1 =
          ")]}\'\n\n" + JSON.stringify([[null, null, [[[[null, [[[[null, 'STALE_LEAK']]]]]]]]]]);
        return new Response(staleQf1, { status: 200 });
      }
      if (url.includes('vsrid=vsrid_item2_bbbbbb')) {
        const emptyQf2 = ")]}\'\n\n" + JSON.stringify([[null, null, null, false]]);
        return new Response(emptyQf2, { status: 200 });
      }
      return new Response('', { status: 404 });
    });

    const session = {
      profileId: 'p-good',
      tabId: 888,
      reusedExistingTab: false,
      signal: new AbortController().signal,
      guard: () => {},
      onResponse: () => () => {},
      captureScreenshot: async () => new Uint8Array(),
      page: {
        url: () => win.location.href,
        title: async () => 'Google',
        content: async () => win.document.documentElement.outerHTML,
        isClosed: () => false,
        goto: async (url: string) => {
          gotoUrls.push(url);
          win.location.href = url;
          for (const s of initScripts) runInWin(s);
          mountSearchByImagePage();
        },
        waitForTimeout: async () => {},
        evaluate: (async (fnArg: unknown, arg?: unknown) =>
          runInWin(
            fnArg as (...args: unknown[]) => unknown,
            arg,
          )) as PluginBrowserSessionHandle['page']['evaluate'],
        setInputFiles: async () => {
          itemStep += 1;
          if (itemStep === 1) {
            // Item 1: qfmetadata via fetch for vsrid_1 (Burmese pure OCR)
            win.location.href =
              'https://www.google.com/search?vsrid=vsrid_item1_aaaaaa&udm=26&lns_mode=un';
            win.document.body.innerHTML = `<button id="col" aria-label="Collapse Lensed image"></button><button id="tr">Translate image</button>`;
            setBox(win.document.querySelector('#col'), {
              left: 20,
              top: 20,
              width: 32,
              height: 32,
            });
            setBox(win.document.querySelector('#tr'), {
              left: 20,
              top: 380,
              width: 90,
              height: 32,
            });
            win.document.querySelector('#col')?.addEventListener('click', mountSearchByImagePage);
            for (const s of initScripts) runInWin(s);
            await runInWin(() => {
              const f = Reflect.get(win, 'fetch') as typeof fetch;
              return f('https://www.google.com/qfmetadata?vsrid=vsrid_item1_aaaaaa');
            });
          } else if (itemStep === 2) {
            // Item 2: stale vsrid_item1 qfmetadata arrives first, then empty qfmetadata for vsrid_item2 -> fast NO_TEXT exit!
            win.location.href =
              'https://www.google.com/search?vsrid=vsrid_item2_bbbbbb&udm=26&lns_mode=un';
            win.document.body.innerHTML = `<button id="col" aria-label="Collapse Lensed image"></button><button id="tr">Translate image</button>`;
            setBox(win.document.querySelector('#col'), {
              left: 20,
              top: 20,
              width: 32,
              height: 32,
            });
            setBox(win.document.querySelector('#tr'), {
              left: 20,
              top: 380,
              width: 90,
              height: 32,
            });
            win.document.querySelector('#col')?.addEventListener('click', mountSearchByImagePage);
            await runInWin(async () => {
              const f = Reflect.get(win, 'fetch') as typeof fetch;
              await f('https://www.google.com/qfmetadata?vsrid=vsrid_item1_aaaaaa');
              await f('https://www.google.com/qfmetadata?vsrid=vsrid_item2_bbbbbb');
            });
          } else if (itemStep === 3) {
            // Item 3: no qfmetadata response -> falls back to leaf <div role="button"> tokens
            win.location.href =
              'https://www.google.com/search?vsrid=vsrid_item3_cccccc&udm=26&lns_mode=un';
            win.document.body.innerHTML = `
              <button id="col" aria-label="Collapse Lensed image"></button>
              <img id="img3" />
              <div id="tok3" role="button" aria-label="ဒေသနာ"></div>
              <button id="tr">Translate image</button>
            `;
            setBox(win.document.querySelector('#col'), {
              left: 20,
              top: 20,
              width: 32,
              height: 32,
            });
            setBox(win.document.querySelector('#img3'), {
              left: 40,
              top: 80,
              width: 320,
              height: 240,
            });
            setBox(win.document.querySelector('#tok3'), {
              left: 60,
              top: 120,
              width: 70,
              height: 24,
            });
            setBox(win.document.querySelector('#tr'), {
              left: 20,
              top: 380,
              width: 90,
              height: 32,
            });
            win.document.querySelector('#col')?.addEventListener('click', mountSearchByImagePage);
          } else {
            // Item 4: settled results UI with NO qfmetadata and NO tokens -> fast NO_TEXT exit (< 8s)
            win.location.href =
              'https://www.google.com/search?vsrid=vsrid_item4_dddddd&udm=26&lns_mode=un';
            win.document.body.innerHTML = `<button id="all" role="tab">All</button><button id="tr">Translate image</button>`;
            setBox(win.document.querySelector('#all'), {
              left: 20,
              top: 60,
              width: 60,
              height: 28,
            });
            setBox(win.document.querySelector('#tr'), {
              left: 20,
              top: 380,
              width: 90,
              height: 32,
            });
          }
        },
        click: async (sel: string) => {
          runInWin(() => {
            const el = win.document.querySelector(sel) as unknown as HTMLElement | null;
            el?.click();
          });
        },
        fill: async () => {},
        press: async () => {},
        addInitScript: async (fn: () => void) => {
          initScripts.push(fn);
        },
        bringToFront: async () => {},
      },
    } as unknown as PluginBrowserSessionHandle;

    const provider = new GoogleLensProvider();
    expect(provider.buildInitialOcrUrl('auto', 'zh-CN')).toBe(
      'https://www.google.com/search?q=good',
    );

    const t0 = Date.now();
    const res = await provider.ocrImages({
      session,
      items: [
        { source: 'img1', tempFilePath: '1.jpg', contentHash: 'h1' },
        { source: 'img2', tempFilePath: '2.jpg', contentHash: 'h2' },
        { source: 'img3', tempFilePath: '3.jpg', contentHash: 'h3' },
        { source: 'img4', tempFilePath: '4.jpg', contentHash: 'h4' },
      ],
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      skipTranslation: true,
    });
    const elapsedMs = Date.now() - t0;

    expect(gotoUrls).toEqual([]);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(res).toEqual([
      {
        source: 'img1',
        status: 'OK',
        outcomeKind: 'TEXT_FOUND',
        ocrText: 'မင်္ဂလာပါ',
        translatedText: '',
        detectedLang: '',
      },
      {
        source: 'img2',
        status: 'OK',
        outcomeKind: 'NO_TEXT',
        ocrText: '',
        translatedText: '',
        detectedLang: '',
      },
      {
        source: 'img3',
        status: 'OK',
        outcomeKind: 'TEXT_FOUND',
        ocrText: 'ဒေသနာ',
        translatedText: '',
        detectedLang: '',
      },
      {
        source: 'img4',
        status: 'OK',
        outcomeKind: 'NO_TEXT',
        ocrText: '',
        translatedText: '',
        detectedLang: '',
      },
    ]);
  });

  it('prevents malformed ring entries from shadowing HTML/preload fallbacks, enforces exact vsrid match, rejects late item-1 responses via reqStartTs, and re-throws debugger detach immediately', async () => {
    // 1. Bug 2: exact vsrid matching (no slice(0, -20) prefix collision)
    const sharedPrefix = 'CAESQ0hBTExFTkdFX1BSRUZJW19MT05HXw';
    const vsrid1 = `${sharedPrefix}AAAAAAAAAAAAAAAAAAAA`;
    const vsrid2 = `${sharedPrefix}BBBBBBBBBBBBBBBBBBBB`;
    expect(vsridsMatch(vsrid1, vsrid2)).toBe(false);
    expect(vsridsMatch(vsrid1, vsrid1)).toBe(true);

    // 2. Bug 1 & Bug 3: malformed qfmetadata entry + late item-1 fetch when prevVsrid === ''
    const win = new Window({ url: 'https://www.google.com/search?q=good' });
    const prevWin = Reflect.get(globalThis, 'window');
    const prevDoc = Reflect.get(globalThis, 'document');
    const runInWin = <T>(fn: (...args: unknown[]) => T, arg?: unknown): T => {
      Reflect.set(globalThis, 'window', win);
      Reflect.set(globalThis, 'document', win.document);
      try {
        return fn(arg);
      } finally {
        Reflect.set(globalThis, 'window', prevWin);
        Reflect.set(globalThis, 'document', prevDoc);
      }
    };

    let resolveLateItem1Fetch: (res: Response) => void = () => {};
    Reflect.set(win, 'fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('late_item1')) {
        return new Promise<Response>((resolve) => {
          resolveLateItem1Fetch = resolve;
        });
      }
      if (url.includes('preload_valid')) {
        const validQf =
          ")]}'\n\n" + JSON.stringify([[null, null, [[[[null, [[[[null, 'PreloadOK']]]]]]]]]]);
        return Promise.resolve(new Response(validQf, { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });

    const session = {
      profileId: 'p-reg',
      tabId: 999,
      reusedExistingTab: false,
      signal: new AbortController().signal,
      guard: () => {},
      onResponse: () => () => {},
      captureScreenshot: async () => new Uint8Array(),
      page: {
        url: () => win.location.href,
        title: async () => 'Google',
        content: async () => win.document.documentElement.outerHTML,
        isClosed: () => false,
        goto: async () => {},
        waitForTimeout: async () => {},
        evaluate: (async (fnArg: unknown, arg?: unknown) =>
          runInWin(
            fnArg as (...args: unknown[]) => unknown,
            arg,
          )) as PluginBrowserSessionHandle['page']['evaluate'],
        setInputFiles: async () => {},
        click: async () => {},
        fill: async () => {},
        press: async () => {},
        addInitScript: async () => {},
        bringToFront: async () => {},
      },
    } as unknown as PluginBrowserSessionHandle;

    // Start item 1 fetch while on search?q=good (prevVsrid === '')
    await readQfmetadataRingBaseline(session);
    const lateFetchPromise = runInWin(() => {
      const f = Reflect.get(win, 'fetch') as typeof fetch;
      return f(`https://www.google.com/qfmetadata?vsrid=${vsrid1}&tag=late_item1`);
    });

    // Advance clock >= 15ms so item 2 baseline chromeStartTs > item 1 reqStartTs
    await new Promise((r) => setTimeout(r, 20));
    const item2Baseline = await readQfmetadataRingBaseline(session);
    expect(item2Baseline.prevVsrid).toBe('');

    // Now item 1's late fetch resolves AFTER item 2 baseline started
    const lateQf1 =
      ")]}'\n\n" + JSON.stringify([[null, null, [[[[null, [[[[null, 'LEAKED_ITEM1']]]]]]]]]]);
    resolveLateItem1Fetch(new Response(lateQf1, { status: 200 }));
    await lateFetchPromise;
    await new Promise((r) => setTimeout(r, 5));

    // Item 2 commits to vsrid2, and an HTML 502 / malformed qfmetadata entry arrives for vsrid2,
    // while valid data-model-data exists in HTML -> must ignore late item 1 AND ignore 502 entry!
    win.location.href = `https://www.google.com/search?vsrid=${vsrid2}&udm=26&lns_mode=un`;
    win.document.documentElement.setAttribute(
      'data-model-data',
      JSON.stringify([[null, null, [[[[null, [[[[null, 'HTML_FALLBACK_OK']]]]]]]]]]),
    );
    await runInWin(() => {
      const push = Reflect.get(win, '__wbLensPushQf') as (
        u: string,
        b: string,
        s: string,
        t?: number,
      ) => void;
      // Push malformed HTML error page + truncated )]}' junk with vsrid2 at current ts
      push(
        `https://www.google.com/qfmetadata?vsrid=${vsrid2}`,
        '<html>502 Bad Gateway</html>',
        'fetch',
        Date.now(),
      );
      push(
        `https://www.google.com/qfmetadata?vsrid=${vsrid2}`,
        ")]}'\n\n{not_json",
        'fetch',
        Date.now(),
      );
      // Push entry with vsrid1 (prefix collision check!) at current ts
      push(`https://www.google.com/qfmetadata?vsrid=${vsrid1}`, lateQf1, 'fetch', Date.now());
    });

    const pollRes = await pollQfmetadataForUpload(session, item2Baseline);
    expect(pollRes.matched).toBe(true);
    expect(pollRes.source).toBe('html');
    expect(pollRes.parsed?.text).toBe('HTML_FALLBACK_OK');

    // 3. Bug 4: Debugger detach / Target closed / Inspected target navigated or closed re-throws immediately
    expect(isDebuggerDetachedError(new Error('KERNEL_DEBUGGER_DETACHED'))).toBe(true);
    expect(isDebuggerDetachedError(new Error('Inspected target navigated or closed'))).toBe(true);
    expect(isDebuggerDetachedError(new Error('Target closed'))).toBe(true);
    expect(isDebuggerDetachedError(new Error('Session closed'))).toBe(true);
    expect(isDebuggerDetachedError(new Error('Cannot find context with specified id'))).toBe(false);

    for (const detachMsg of [
      'KERNEL_DEBUGGER_DETACHED: target lost',
      'Inspected target navigated or closed',
      'Target closed',
      'Session closed',
    ]) {
      let evalCalls = 0;
      const detachSession = {
        profileId: 'p-detach',
        tabId: 777,
        reusedExistingTab: false,
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: () => () => {},
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://www.google.com/search?q=good',
          title: async () => 'Google',
          content: async () => '<html></html>',
          isClosed: () => false,
          goto: async () => {},
          waitForTimeout: async () => {},
          evaluate: async (fnArg: unknown) => {
            const src = String(fnArg);
            if (src.includes('__CAPTCHA_MARKER__')) {
              evalCalls += 1;
              throw new Error(detachMsg);
            }
            if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
            return '';
          },
          setInputFiles: async () => {},
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      } as unknown as PluginBrowserSessionHandle;

      const provider = new GoogleLensProvider();
      await expect(
        provider.ocrImages({
          session: detachSession,
          items: [{ source: 'd1', tempFilePath: 'd1.jpg', contentHash: 'dh1' }],
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          skipTranslation: true,
        }),
      ).rejects.toThrow(detachMsg);
      expect(evalCalls).toBe(1);

      // Also verify mid-poll-loop detach (inside readLensDomTextNodes) re-throws immediately without spinning 22 iterations
      let midPollCalls = 0;
      const midPollDetachSession = {
        profileId: 'p-detach-mid',
        tabId: 778,
        reusedExistingTab: false,
        signal: new AbortController().signal,
        guard: () => {},
        onResponse: () => () => {},
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => 'https://www.google.com/search?vsrid=mid_poll&udm=26&lns_mode=un',
          title: async () => 'Google',
          content: async () => '<html></html>',
          isClosed: () => false,
          goto: async () => {},
          waitForTimeout: async () => {},
          evaluate: async (fnArg: unknown) => {
            const src = String(fnArg);
            if (src.includes('__CAPTCHA_MARKER__')) return 'Google';
            if (src.includes('encoded_image')) return 'input[name="encoded_image"]';
            if (src.includes('data-text')) {
              midPollCalls += 1;
              throw new Error(detachMsg);
            }
            return '';
          },
          setInputFiles: async () => {},
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      } as unknown as PluginBrowserSessionHandle;

      await expect(
        provider.ocrImages({
          session: midPollDetachSession,
          items: [{ source: 'd2', tempFilePath: 'd2.jpg', contentHash: 'dh2' }],
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          skipTranslation: true,
        }),
      ).rejects.toThrow(detachMsg);
      expect(midPollCalls).toBe(1);
    }
  });
});
