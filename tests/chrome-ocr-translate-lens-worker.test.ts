import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { OcrCacheStore } from '../plugins/chrome-ocr-translate/server/cache-store.js';
import pluginModule from '../plugins/chrome-ocr-translate/server/index.js';
import { OcrTranslateService } from '../plugins/chrome-ocr-translate/server/service.js';
import {
  LENS_RELOAD_REQUIRED_MESSAGE,
  LENS_WORKER_KEY,
  LensWorkerClient,
} from '../plugins/chrome-ocr-translate/server/worker-lens-client.js';
import {
  type BrowserServiceId,
  type PluginBrowserSessionHandle,
  type PluginBrowserSessionOptions,
  type PluginHostSdk,
  type PluginProfileSummary,
  type PluginServicesFacade,
  type PluginSqliteDatabase,
  type PluginTabWorkerFacade,
  type PluginTabWorkerHandle,
} from '../src/shared/plugin-sdk.js';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

type LensWorkerGlobal = {
  version: string;
  call: (method: string, params?: unknown) => Promise<unknown>;
};

function makePngDataUrl(tag: string): string {
  return `data:image/png;base64,${Buffer.concat([PNG_MAGIC, Buffer.from(tag)]).toString('base64')}`;
}

function makeQfPayload(paragraphs: string[][][]): string {
  const tree = [
    [
      null,
      null,
      [[paragraphs.map((lines) => [null, lines.map((words) => [words.map((w) => [null, w])])])]],
    ],
  ];
  return `)]}'\n\n${JSON.stringify(tree)}`;
}

function setBox(
  el: Element | null,
  rect: { left: number; top: number; width: number; height: number },
): void {
  if (!el) return;
  Reflect.set(el, 'getBoundingClientRect', () => ({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  }));
}

async function withHappyDomLensWorker(
  url: string,
  setupBeforeImport: ((win: Window) => void) | null,
  run: (ctx: {
    win: Window;
    worker: LensWorkerGlobal;
    inWin: <T>(fn: () => Promise<T> | T) => Promise<T>;
  }) => Promise<void>,
): Promise<void> {
  vi.resetModules();
  const win = new Window({ url });
  if (!Reflect.get(win, 'fetch')) {
    Reflect.set(win, 'fetch', async () => new Response('', { status: 404 }));
  }
  setupBeforeImport?.(win);

  const saved = {
    window: Reflect.get(globalThis, 'window'),
    document: Reflect.get(globalThis, 'document'),
    Event: Reflect.get(globalThis, 'Event'),
    MouseEvent: Reflect.get(globalThis, 'MouseEvent'),
    File: Reflect.get(globalThis, 'File'),
    DataTransfer: Reflect.get(globalThis, 'DataTransfer'),
    performance: Reflect.get(globalThis, 'performance'),
  };

  const bindWinGlobals = () => {
    Reflect.set(globalThis, 'window', win);
    Reflect.set(globalThis, 'document', win.document);
    Reflect.set(globalThis, 'Event', win.Event);
    Reflect.set(globalThis, 'MouseEvent', win.MouseEvent);
    Reflect.set(globalThis, 'File', win.File);
    Reflect.set(globalThis, 'DataTransfer', win.DataTransfer);
    Reflect.set(globalThis, 'performance', win.performance);
  };

  bindWinGlobals();
  try {
    await import('../plugins/chrome-ocr-translate/browser/lens.js');
    const workers = Reflect.get(win, '__WB_WORKERS__') as
      Record<string, LensWorkerGlobal | undefined> | undefined;
    const worker = workers?.[LENS_WORKER_KEY];
    if (!worker) {
      throw new Error(
        'chrome-ocr-translate--lens worker did not register on window.__WB_WORKERS__',
      );
    }
    await run({
      win,
      worker,
      inWin: async (fn) => {
        bindWinGlobals();
        return await fn();
      },
    });
  } finally {
    Reflect.set(globalThis, 'window', saved.window);
    Reflect.set(globalThis, 'document', saved.document);
    Reflect.set(globalThis, 'Event', saved.Event);
    Reflect.set(globalThis, 'MouseEvent', saved.MouseEvent);
    Reflect.set(globalThis, 'File', saved.File);
    Reflect.set(globalThis, 'DataTransfer', saved.DataTransfer);
    Reflect.set(globalThis, 'performance', saved.performance);
    win.close();
  }
}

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

function makeProfile(
  id: string,
  opts?: {
    supportsAgentBrowser?: boolean;
    extensionVersion?: string;
    readyForTasks?: boolean;
  },
): PluginProfileSummary {
  const base: PluginProfileSummary & { extensionVersion?: string } = {
    id,
    displayName: id,
    alias: id,
    browserName: `Chrome ${id}`,
    groupId: null,
    online: true,
    readyForTasks: opts?.readyForTasks ?? true,
    supportsAgentBrowser: opts?.supportsAgentBrowser ?? true,
    supportsTabWorkers: true,
    account: { state: 'logged-in', id: `acc-${id}`, name: id, identityType: null },
  };
  if (opts?.extensionVersion !== undefined) {
    base.extensionVersion = opts.extensionVersion;
  }
  return base;
}

function createMockHost(
  dataDir: string,
  options?: {
    profiles?: PluginProfileSummary[];
    workers?: PluginTabWorkerFacade;
    readyProfilesByService?: Partial<Record<string, string[]>>;
    withSession?: (
      opts: PluginBrowserSessionOptions,
      fn: (session: PluginBrowserSessionHandle) => Promise<unknown>,
    ) => Promise<unknown>;
  },
) {
  const ctrl = new AbortController();
  const capabilities = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const dbs: PluginSqliteDatabase[] = [];
  const reserved = new Set<string>();
  const reserveCalls: string[][] = [];
  const reportedStatuses: Array<Parameters<PluginServicesFacade['reportStatus']>[0]> = [];
  const profiles = options?.profiles ?? [makeProfile('p-1')];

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
        throw new Error('NOT_USED');
      },
      sortTargetsOnlineFirst: (ids) => [...ids],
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
        throw new Error('NOT_USED');
      },
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      closeTab: async () => true,
      withSession: async (opts, fn) => {
        if (!options?.withSession) throw new Error('WITH_SESSION_NOT_MOCKED');
        return (await options.withSession(
          opts,
          fn as (s: PluginBrowserSessionHandle) => Promise<unknown>,
        )) as never;
      },
    },
    ...(options?.workers ? { workers: options.workers } : {}),
    services: {
      registerDriver: (_id: BrowserServiceId, _driver) => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async (serviceId) => [
        ...(options?.readyProfilesByService?.[String(serviceId)] ?? []),
      ],
      reportStatus: (input) => {
        reportedStatuses.push(input);
      },
      toggle: async () => {
        throw new Error('NOT_USED');
      },
      recheck: async () => {
        throw new Error('NOT_USED');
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
        capabilities.set(id, handler as (input: unknown, ctx: unknown) => Promise<unknown>);
      },
      invoke: async (id, input, signal) => {
        const h = capabilities.get(id);
        if (!h) throw new Error(`CAPABILITY_NOT_FOUND:${id}`);
        return await h(input, { signal: signal ?? ctrl.signal, callerPluginId: 'test' });
      },
      list: () => [],
    },
    http: {
      registerRoute: () => {},
    },
    events: {
      emit: () => {},
    },
    execution: {
      setParticipant: () => {},
    },
    log: () => {},
  };

  return {
    host,
    reserveCalls,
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

describe('M1 Browser Worker: chrome-ocr-translate--lens (happy-dom)', () => {
  it('registers worker, supports ping & strict checkGate, and never falsely triggers on footer "protected by reCAPTCHA"', async () => {
    await withHappyDomLensWorker(
      'https://www.google.com/search?q=good',
      (win) => {
        win.document.title = 'good - Google Search';
        win.document.body.innerHTML = `
          <main id="main">
            <div role="button" aria-label="Search by image" id="cam"></div>
          </main>
          <footer role="contentinfo">
            <p>This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.</p>
          </footer>
        `;
        setBox(win.document.querySelector('#cam'), { left: 200, top: 20, width: 32, height: 32 });
      },
      async ({ win, worker }) => {
        expect(worker.version).toBe('1.0.0');
        const ping = (await worker.call('ping')) as {
          ok: boolean;
          url: string;
          title: string;
          readyState: string;
        };
        expect(ping.ok).toBe(true);
        expect(ping.url).toBe('https://www.google.com/search?q=good');

        // Footer reCAPTCHA notice must NOT trigger VERIFICATION_REQUIRED
        const cleanGate = (await worker.call('checkGate')) as {
          ok: boolean;
          uploadEntryReady: boolean;
          gate?: { status: string };
        };
        expect(cleanGate.ok).toBe(true);
        expect(cleanGate.uploadEntryReady).toBe(true);
        expect(cleanGate.gate).toBeUndefined();

        // Explicit captcha iframe -> VERIFICATION_REQUIRED
        win.document.body.innerHTML = `<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>`;
        const iframeGate = (await worker.call('checkGate')) as {
          ok: boolean;
          gate?: { status: string };
        };
        expect(iframeGate.ok).toBe(false);
        expect(iframeGate.gate?.status).toBe('VERIFICATION_REQUIRED');

        // Unusual traffic in main text -> VERIFICATION_REQUIRED
        win.document.body.innerHTML = `<main>Our systems have detected unusual traffic from your computer network.</main>`;
        const trafficGate = (await worker.call('checkGate')) as {
          ok: boolean;
          gate?: { status: string };
        };
        expect(trafficGate.ok).toBe(false);
        expect(trafficGate.gate?.status).toBe('VERIFICATION_REQUIRED');

        // /sorry/index URL -> VERIFICATION_REQUIRED
        win.document.body.innerHTML = '<div>normal</div>';
        win.location.href = 'https://www.google.com/sorry/index?continue=https://www.google.com/';
        const sorryGate = (await worker.call('checkGate')) as {
          ok: boolean;
          gate?: { status: string };
        };
        expect(sorryGate.ok).toBe(false);
        expect(sorryGate.gate?.status).toBe('VERIFICATION_REQUIRED');

        // accounts.google.com -> LOGIN_REQUIRED
        win.location.href = 'https://accounts.google.com/v3/signin/identifier';
        const loginGate = (await worker.call('checkGate')) as {
          ok: boolean;
          gate?: { status: string };
        };
        expect(loginGate.ok).toBe(false);
        expect(loginGate.gate?.status).toBe('LOGIN_REQUIRED');
      },
    );
  });

  it('prepareUploadEntry reuses single tab by collapsing existing Lensed image then clicking Search by image, and uploadImageBytes populates File + DataTransfer', async () => {
    await withHappyDomLensWorker(
      'https://www.google.com/search?vsrid=old_1&udm=26&lns_mode=un',
      (win) => {
        win.document.body.innerHTML = `
          <button id="collapse" aria-label="Collapse Lensed image"></button>
        `;
        setBox(win.document.querySelector('#collapse'), {
          left: 10,
          top: 10,
          width: 28,
          height: 28,
        });
        win.document.querySelector('#collapse')?.addEventListener('click', () => {
          win.document.body.innerHTML = `<div id="cam" role="button" aria-label="Search by image"></div>`;
          const cam = win.document.querySelector('#cam');
          setBox(cam, { left: 200, top: 20, width: 32, height: 32 });
          cam?.addEventListener('click', () => {
            const inp = win.document.createElement('input');
            inp.setAttribute('name', 'encoded_image');
            inp.setAttribute('type', 'file');
            win.document.body.appendChild(inp);
          });
        });
      },
      async ({ win, worker }) => {
        const prep = (await worker.call('prepareUploadEntry')) as {
          ready: boolean;
          selector: string | null;
          collapsed: boolean;
        };
        expect(prep.ready).toBe(true);
        expect(prep.collapsed).toBe(true);
        expect(prep.selector).toBe('input[name="encoded_image"]');

        const input = win.document.querySelector('input[name="encoded_image"]') as HTMLInputElement;
        expect(input).toBeTruthy();

        const firedEvents: string[] = [];
        input.addEventListener('input', () => firedEvents.push('input'));
        input.addEventListener('change', () => firedEvents.push('change'));

        const b64 = Buffer.from(PNG_MAGIC).toString('base64');
        const upload = (await worker.call('uploadImageBytes', {
          imageBase64: b64,
          mimeType: 'image/png',
          fileName: 'sample.png',
        })) as {
          ok: boolean;
          selector: string;
          prevUrl: string;
          prevVsrid: string;
        };

        expect(upload.ok).toBe(true);
        expect(upload.selector).toBe('input[name="encoded_image"]');
        expect(upload.prevVsrid).toBe('old_1');
        expect(firedEvents).toEqual(['input', 'change']);
        expect(input.files?.length).toBe(1);
        expect(input.files?.[0]?.name).toBe('sample.png');
        expect(input.files?.[0]?.type).toBe('image/png');
        expect(input.files?.[0]?.size).toBe(PNG_MAGIC.byteLength);
      },
    );
  });

  it('readLensResult extracts L1 fetch/XHR qfmetadata, L2 preload/AF_initDataCallback, L3 leaf overlays, qfConfirmedEmpty, and NEVER clicks Translate', async () => {
    // 1) L1 fetch + L1 XHR + qfConfirmedEmpty + zero Translate clicks
    let translateBtnClicks = 0;
    await withHappyDomLensWorker(
      'https://www.google.com/search?q=good',
      (win) => {
        Reflect.set(win, 'fetch', async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('vsrid=v_fetch_1')) {
            return new Response(makeQfPayload([[['Hello', 'world', '!']]]), { status: 200 });
          }
          if (url.includes('vsrid=v_empty_2')) {
            return new Response(`)]}'\n\n${JSON.stringify([[null, null, null, false]])}`, {
              status: 200,
            });
          }
          return new Response('', { status: 404 });
        });
      },
      async ({ win, worker, inWin }) => {
        win.document.body.innerHTML = `<button id="tr" aria-label="Translate image">Translate image</button>`;
        win.document.querySelector('#tr')?.addEventListener('click', () => {
          translateBtnClicks += 1;
        });

        // L1 fetch capture
        win.location.href = 'https://www.google.com/search?vsrid=v_fetch_1&udm=26&lns_mode=un';
        const startTs1 = Date.now();
        await inWin(async () => {
          const f = Reflect.get(win, 'fetch') as typeof fetch;
          await f('https://www.google.com/qfmetadata?vsrid=v_fetch_1');
        });
        await new Promise((r) => setTimeout(r, 15));
        const rFetch = (await worker.call('readLensResult', {
          prevVsrid: '',
          startTs: startTs1,
        })) as { ocrText: string; source: string; qfConfirmedEmpty: boolean };
        expect(rFetch.source).toBe('fetch');
        expect(rFetch.ocrText).toBe('Hello world!');
        expect(rFetch.qfConfirmedEmpty).toBe(false);

        // L1 XHR capture
        win.location.href = 'https://www.google.com/search?vsrid=v_xhr_2&udm=26&lns_mode=un';
        await inWin(async () => {
          const XhrCtor = win.XMLHttpRequest;
          const xhr = new XhrCtor();
          xhr.open('GET', 'https://www.google.com/qfmetadata?vsrid=v_xhr_2');
          Object.defineProperty(xhr, 'status', { value: 200, configurable: true });
          Object.defineProperty(xhr, 'responseText', {
            value: makeQfPayload([[['မင်္ဂလာပါ']]]),
            configurable: true,
          });
          xhr.send();
          xhr.dispatchEvent(new win.Event('load'));
        });
        const rXhr = (await worker.call('readLensResult', {
          prevVsrid: 'v_fetch_1',
          startTs: startTs1,
        })) as { ocrText: string; source: string; qfConfirmedEmpty: boolean };
        expect(rXhr.source).toBe('xhr');
        expect(rXhr.ocrText).toBe('မင်္ဂလာပါ');
        expect(rXhr.qfConfirmedEmpty).toBe(false);

        // qfConfirmedEmpty fast exit
        win.location.href = 'https://www.google.com/search?vsrid=v_empty_2&udm=26&lns_mode=un';
        await inWin(async () => {
          const f = Reflect.get(win, 'fetch') as typeof fetch;
          await f('https://www.google.com/qfmetadata?vsrid=v_empty_2');
        });
        await new Promise((r) => setTimeout(r, 15));
        const rEmpty = (await worker.call('readLensResult', {
          prevVsrid: 'v_xhr_2',
          startTs: startTs1,
        })) as { ocrText: string; source: string; qfConfirmedEmpty: boolean };
        expect(rEmpty.qfConfirmedEmpty).toBe(true);
        expect(rEmpty.ocrText).toBe('');
        expect(translateBtnClicks).toBe(0);
      },
    );

    // 2) L2 <link rel="preload" href="*qfmetadata*">
    await withHappyDomLensWorker(
      'https://www.google.com/search?vsrid=v_preload_1&udm=26',
      (win) => {
        Reflect.set(win, 'fetch', async (input: RequestInfo | URL) => {
          if (String(input).includes('qfmetadata?vsrid=v_preload_1')) {
            return new Response(makeQfPayload([[['Preload', 'OCR']]]), { status: 200 });
          }
          return new Response('', { status: 404 });
        });
        win.document.head.innerHTML = `<link rel="preload" href="https://www.google.com/qfmetadata?vsrid=v_preload_1" />`;
      },
      async ({ worker }) => {
        const res = (await worker.call('readLensResult', {
          prevVsrid: '',
          startTs: Date.now(),
        })) as { ocrText: string; source: string };
        expect(res.source).toBe('preload');
        expect(res.ocrText).toBe('Preload OCR');
      },
    );

    // 3) L2 inline AF_initDataCallback HTML fallback
    await withHappyDomLensWorker(
      'https://www.google.com/search?vsrid=v_html_1&udm=26',
      (win) => {
        const tree = [[null, null, [[[[null, [[[[null, 'AF_HTML_TEXT']]]]]]]]]];
        win.document.body.innerHTML = `<script>AF_initDataCallback({key: 'ds:1', data: ${JSON.stringify(tree)}});</script>`;
      },
      async ({ worker }) => {
        const res = (await worker.call('readLensResult', {
          prevVsrid: '',
          startTs: Date.now(),
        })) as { ocrText: string; source: string };
        expect(res.source).toBe('html');
        expect(res.ocrText).toBe('AF_HTML_TEXT');
      },
    );

    // 4) L3 leaf div[role="button"] overlay tokens (excludes Translate button & AI Overview, never clicks Translate)
    let l3TranslateClicks = 0;
    await withHappyDomLensWorker(
      'https://www.google.com/search?vsrid=v_overlay_1&udm=26',
      (win) => {
        win.document.body.innerHTML = `
          <img id="lens-img" />
          <div id="tok-a" role="button">Burmese</div>
          <div id="tok-b" role="button">Text</div>
          <button id="tr-btn" aria-label="Translate image">Translate image</button>
          <div id="tr-div" role="button" aria-label="翻译图片">翻译图片</div>
          <div data-ai-overview="1">
            <div id="ai-tok" role="button">AI_NOISE</div>
          </div>
        `;
        setBox(win.document.querySelector('#lens-img'), {
          left: 40,
          top: 60,
          width: 300,
          height: 220,
        });
        setBox(win.document.querySelector('#tok-a'), { left: 60, top: 100, width: 60, height: 20 });
        setBox(win.document.querySelector('#tok-b'), {
          left: 130,
          top: 100,
          width: 45,
          height: 20,
        });
        setBox(win.document.querySelector('#tr-btn'), {
          left: 60,
          top: 310,
          width: 90,
          height: 24,
        });
        setBox(win.document.querySelector('#tr-div'), {
          left: 60,
          top: 150,
          width: 90,
          height: 24,
        });
        setBox(win.document.querySelector('#ai-tok'), {
          left: 60,
          top: 180,
          width: 80,
          height: 20,
        });
        win.document.querySelector('#tr-btn')?.addEventListener('click', () => {
          l3TranslateClicks += 1;
        });
      },
      async ({ worker }) => {
        const res = (await worker.call('readLensResult', {
          prevVsrid: '',
          startTs: Date.now(),
        })) as { ocrText: string; source: string };
        expect(res.source).toBe('overlay');
        expect(res.ocrText).toBe('Burmese Text');
        expect(l3TranslateClicks).toBe(0);
      },
    );
  });

  it('suppresses L3 DOM/overlay extraction and UI completion flags while currentVsrid === prevVsrid, then resolves once vsrid updates', async () => {
    await withHappyDomLensWorker(
      'https://www.google.com/search?vsrid=vsrid_old_1&udm=26&lns_mode=un',
      (win) => {
        win.document.body.innerHTML = `
          <div id="old-dom" data-text="1">STALE_IMAGE_1_TEXT</div>
          <img id="img-prev" />
          <div id="tok-prev" role="button" aria-label="STALE_OVERLAY_1"></div>
          <button id="all" role="tab">All</button>
          <button id="copy-btn">Copy text</button>
          <div>No text found</div>
        `;
        setBox(win.document.querySelector('#img-prev'), {
          left: 20,
          top: 40,
          width: 300,
          height: 220,
        });
        setBox(win.document.querySelector('#tok-prev'), {
          left: 40,
          top: 60,
          width: 90,
          height: 24,
        });
        setBox(win.document.querySelector('#all'), { left: 20, top: 300, width: 60, height: 28 });
        setBox(win.document.querySelector('#copy-btn'), {
          left: 100,
          top: 300,
          width: 90,
          height: 28,
        });
      },
      async ({ win, worker }) => {
        // While navigation to Image 2 has not committed (currentVsrid === prevVsrid), suppress L3 and UI flags
        const pendingRes = (await worker.call('readLensResult', {
          prevVsrid: 'vsrid_old_1',
          startTs: Date.now(),
        })) as {
          currentVsrid: string;
          ocrText: string;
          source: string;
          hasNoTextBanner: boolean;
          hasImageErrorBanner: boolean;
          hasLensResultsUi: boolean;
          hasCopyTextBtn: boolean;
        };
        expect(pendingRes.currentVsrid).toBe('vsrid_old_1');
        expect(pendingRes.ocrText).toBe('');
        expect(pendingRes.source).toBe('none');
        expect(pendingRes.hasNoTextBanner).toBe(false);
        expect(pendingRes.hasImageErrorBanner).toBe(false);
        expect(pendingRes.hasLensResultsUi).toBe(false);
        expect(pendingRes.hasCopyTextBtn).toBe(false);

        // Once navigation commits to Image 2's new vsrid, L3 + completion flags resolve normally
        win.location.href = 'https://www.google.com/search?vsrid=vsrid_new_2&udm=26&lns_mode=un';
        win.document.body.innerHTML = `
          <div id="new-dom" data-text="1">FRESH_IMAGE_2_TEXT</div>
          <button id="all" role="tab">All</button>
          <button id="copy-btn">Copy text</button>
        `;
        setBox(win.document.querySelector('#all'), { left: 20, top: 300, width: 60, height: 28 });
        setBox(win.document.querySelector('#copy-btn'), {
          left: 100,
          top: 300,
          width: 90,
          height: 28,
        });

        const freshRes = (await worker.call('readLensResult', {
          prevVsrid: 'vsrid_old_1',
          startTs: Date.now(),
        })) as {
          currentVsrid: string;
          ocrText: string;
          source: string;
          hasLensResultsUi: boolean;
          hasCopyTextBtn: boolean;
        };
        expect(freshRes.currentVsrid).toBe('vsrid_new_2');
        expect(freshRes.source).toBe('dom');
        expect(freshRes.ocrText).toBe('FRESH_IMAGE_2_TEXT');
        expect(freshRes.hasLensResultsUi).toBe(true);
        expect(freshRes.hasCopyTextBtn).toBe(true);
      },
    );
  });
});

describe('M1 Server Orchestration: LensWorkerClient & OcrTranslateService', () => {
  it('runs 0-CDP TabWorker with skipTranslation=true, 0 google-translate calls, and isolates __ocr_only__ cache', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-lens-pure-'));
    let cdpSessionCalls = 0;
    let translateWorkerCalls = 0;
    let lensUploadCount = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        if (opts.workerKey === LENS_WORKER_KEY) {
          return {
            profileId: opts.profileId,
            tabId: 701,
            windowId: 1,
            url: 'https://www.google.com/search?q=good',
            title: 'Google',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: false,
            created: true,
            close: async () => true,
            call: async <T = unknown>(method: string) => {
              if (method === 'prepareUploadEntry') {
                return {
                  ready: true,
                  selector: 'input[name="encoded_image"]',
                  collapsed: false,
                } as T;
              }
              if (method === 'uploadImageBytes') {
                lensUploadCount += 1;
                return {
                  ok: true,
                  selector: 'input[name="encoded_image"]',
                  prevUrl: 'https://www.google.com/search?q=good',
                  prevVsrid: '',
                  prevDocId: 'doc-1',
                  prevSeq: 0,
                  startTs: Date.now(),
                } as T;
              }
              if (method === 'readLensResult') {
                return {
                  currentUrl: 'https://www.google.com/search?vsrid=v_pure_1&udm=26',
                  currentVsrid: 'v_pure_1',
                  onUploadEntryPage: false,
                  ocrText: 'ခရစ်တော်၏ တရား',
                  source: 'fetch',
                  qfConfirmedEmpty: false,
                  hasNoTextBanner: false,
                  hasImageErrorBanner: false,
                  hasLensResultsUi: true,
                  hasCopyTextBtn: true,
                } as T;
              }
              throw new Error(`Unexpected lens method: ${method}`);
            },
          } satisfies PluginTabWorkerHandle;
        }
        translateWorkerCalls += 1;
        return {
          profileId: opts.profileId,
          tabId: 702,
          windowId: 1,
          url: 'https://translate.google.com/',
          title: 'Google Translate',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: false,
          created: true,
          close: async () => true,
          call: async <T = unknown>(method: string) => {
            if (method === 'translateBatch') {
              const inner = JSON.stringify([
                ['my', null, 'my'],
                [[[null, null, null, null, null, [['基督的真理']]]]],
              ]);
              const outer = JSON.stringify([['wrb.fr', 'MkEWBc', inner, null, null, null, '1']]);
              return { ok: true, status: 200, rawText: `)]}'\n${outer.length}\n${outer}\n` } as T;
            }
            return { ok: true, url: 'https://translate.google.com/' } as T;
          },
        };
      },
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles: [makeProfile('p-1', { extensionVersion: '0.3.93' })],
      workers,
      readyProfilesByService: { 'google-lens': ['p-1'], 'google-translate': ['p-1'] },
      withSession: async () => {
        cdpSessionCalls += 1;
        throw new Error('CDP_MUST_NOT_BE_CALLED');
      },
    });

    try {
      await pluginModule.activate(mock.host);
      const img = makePngDataUrl('pure-ocr-1');

      const res1 = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        skipTranslation: true,
        strictLensOnly: true,
        bypassCache: false,
      })) as {
        status: string;
        cacheHits: number;
        results: Array<{
          provider: string;
          ocrText: string;
          translatedText: string;
          cached: boolean;
        }>;
      };

      expect(res1.status).toBe('OK');
      expect(res1.cacheHits).toBe(0);
      expect(res1.results[0]).toMatchObject({
        provider: 'google-lens',
        ocrText: 'ခရစ်တော်၏ တရား',
        translatedText: '',
        cached: false,
      });
      expect(cdpSessionCalls).toBe(0);
      expect(translateWorkerCalls).toBe(0);
      expect(mock.reserveCalls).toHaveLength(0);
      expect(lensUploadCount).toBe(1);

      // Repeat with skipTranslation: true hits __ocr_only__ cache
      const res2 = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        skipTranslation: true,
        bypassCache: false,
      })) as {
        status: string;
        cacheHits: number;
        results: Array<{ translatedText: string; cached: boolean }>;
      };
      expect(res2.status).toBe('OK');
      expect(res2.cacheHits).toBe(1);
      expect(res2.results[0]?.cached).toBe(true);
      expect(res2.results[0]?.translatedText).toBe('');
      expect(lensUploadCount).toBe(1);

      // Calling with skipTranslation: false must NOT reuse __ocr_only__ cache
      const res3 = (await mock.host.capabilities.invoke('chrome-ocr-translate:ocr-image', {
        images: [img],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        skipTranslation: false,
        bypassCache: false,
      })) as {
        status: string;
        cacheHits: number;
        results: Array<{ ocrText: string; translatedText: string; cached: boolean }>;
      };
      expect(res3.status).toBe('OK');
      expect(res3.cacheHits).toBe(0);
      expect(res3.results[0]?.ocrText).toBe('ခရစ်တော်၏ တရား');
      expect(res3.results[0]?.translatedText).toBe('基督的真理');
      expect(translateWorkerCalls).toBe(1);
      expect(lensUploadCount).toBe(2);

      await pluginModule.deactivate?.();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('exits blank images as NO_TEXT under 5s via qfConfirmedEmpty and via settled hasLensResultsUi && !hasCopyTextBtn', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-blank-fast-'));
    let mode: 'qf_empty' | 'ui_settled' = 'qf_empty';

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => ({
        profileId: opts.profileId,
        tabId: 703,
        windowId: 1,
        url: 'https://www.google.com/search?q=good',
        title: 'Google',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T = unknown>(method: string) => {
          if (method === 'prepareUploadEntry') {
            return { ready: true, selector: 'input[name="encoded_image"]', collapsed: false } as T;
          }
          if (method === 'uploadImageBytes') {
            return {
              ok: true,
              selector: 'input[name="encoded_image"]',
              prevUrl: 'https://www.google.com/search?q=good',
              prevVsrid: '',
              prevDocId: 'doc-blank',
              prevSeq: 0,
              startTs: Date.now(),
            } as T;
          }
          if (method === 'readLensResult') {
            if (mode === 'qf_empty') {
              return {
                currentUrl: 'https://www.google.com/search?vsrid=v_blank_qf&udm=26',
                currentVsrid: 'v_blank_qf',
                onUploadEntryPage: false,
                ocrText: '',
                source: 'fetch',
                qfConfirmedEmpty: true,
                hasNoTextBanner: false,
                hasImageErrorBanner: false,
                hasLensResultsUi: true,
                hasCopyTextBtn: false,
              } as T;
            }
            return {
              currentUrl: 'https://www.google.com/search?vsrid=v_blank_ui&udm=26',
              currentVsrid: 'v_blank_ui',
              onUploadEntryPage: false,
              ocrText: '',
              source: 'none',
              qfConfirmedEmpty: false,
              hasNoTextBanner: false,
              hasImageErrorBanner: false,
              hasLensResultsUi: true,
              hasCopyTextBtn: false,
            } as T;
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles: [makeProfile('p-1', { extensionVersion: '0.3.93' })],
      workers,
      readyProfilesByService: { 'google-lens': ['p-1'] },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });

      const t0 = Date.now();
      const qfRes = await service.ocrImages({
        images: [makePngDataUrl('blank-qf')],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });
      const qfElapsed = Date.now() - t0;
      expect(qfRes.status).toBe('OK');
      expect(qfRes.results[0]?.outcomeKind).toBe('NO_TEXT');
      expect(qfRes.results[0]?.ocrText).toBe('');
      expect(qfElapsed).toBeLessThan(2000);

      mode = 'ui_settled';
      const t1 = Date.now();
      const uiRes = await service.ocrImages({
        images: [makePngDataUrl('blank-ui')],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });
      const uiElapsed = Date.now() - t1;
      expect(uiRes.status).toBe('OK');
      expect(uiRes.results[0]?.outcomeKind).toBe('NO_TEXT');
      expect(uiRes.results[0]?.ocrText).toBe('');
      expect(uiElapsed).toBeLessThan(5000);

      // Direct LensWorkerClient unit verification with custom tight timeout
      const client = new LensWorkerClient(mock.host, {
        pollIntervalMs: 50,
        pollTimeoutMs: 5000,
        settledNoTextMs: 200,
      });
      const direct = await client.ocrImages({
        profileId: 'p-1',
        items: [
          {
            source: 'mem://blank',
            sourcePreview: 'mem://blank',
            format: { ext: '.png', mime: 'image/png' },
            bytes: PNG_MAGIC,
            contentHash: 'h-blank',
          },
        ],
        skipTranslation: true,
        signal: new AbortController().signal,
      });
      expect(direct.outputs[0]?.outcomeKind).toBe('NO_TEXT');
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 10_000);

  it('concurrently pulls across 2+ TabWorker profiles with 0 CDP calls', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-multi-carrier-'));
    let inFlight = 0;
    let maxInFlight = 0;
    const profilesUsed = new Set<string>();
    const perProfileCounter = new Map<string, number>();

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => ({
        profileId: opts.profileId,
        tabId: opts.profileId === 'p-1' ? 811 : 812,
        windowId: 1,
        url: 'https://www.google.com/search?q=good',
        title: 'Google',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T = unknown>(method: string) => {
          if (method === 'prepareUploadEntry') {
            return { ready: true, selector: 'input[name="encoded_image"]', collapsed: false } as T;
          }
          if (method === 'uploadImageBytes') {
            profilesUsed.add(opts.profileId);
            const next = (perProfileCounter.get(opts.profileId) ?? 0) + 1;
            perProfileCounter.set(opts.profileId, next);
            return {
              ok: true,
              selector: 'input[name="encoded_image"]',
              prevUrl: 'https://www.google.com/search?q=good',
              prevVsrid: '',
              prevDocId: `doc-${opts.profileId}`,
              prevSeq: 0,
              startTs: Date.now(),
            } as T;
          }
          if (method === 'readLensResult') {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 40));
            inFlight -= 1;
            const n = perProfileCounter.get(opts.profileId) ?? 1;
            return {
              currentUrl: `https://www.google.com/search?vsrid=v_${opts.profileId}_${n}&udm=26`,
              currentVsrid: `v_${opts.profileId}_${n}`,
              onUploadEntryPage: false,
              ocrText: `OCR_${opts.profileId}_${n}`,
              source: 'fetch',
              qfConfirmedEmpty: false,
              hasNoTextBanner: false,
              hasImageErrorBanner: false,
              hasLensResultsUi: true,
              hasCopyTextBtn: true,
            } as T;
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles: [
        makeProfile('p-1', { extensionVersion: '0.3.93' }),
        makeProfile('p-2', { extensionVersion: '0.3.93' }),
      ],
      workers,
      readyProfilesByService: { 'google-lens': ['p-1', 'p-2'] },
      withSession: async () => {
        throw new Error('CDP_MUST_NOT_BE_CALLED');
      },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });
      const res = await service.ocrImages({
        images: [
          makePngDataUrl('mc-1'),
          makePngDataUrl('mc-2'),
          makePngDataUrl('mc-3'),
          makePngDataUrl('mc-4'),
        ],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });

      expect(res.status).toBe('OK');
      expect(res.results).toHaveLength(4);
      expect(res.results.every((r) => r.status === 'OK' && r.ocrText.startsWith('OCR_p-'))).toBe(
        true,
      );
      expect(maxInFlight).toBeGreaterThanOrEqual(2);
      expect([...profilesUsed].sort()).toEqual(['p-1', 'p-2']);
      expect(mock.reserveCalls).toHaveLength(0);
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles 0.3.92 TAB_REDIRECTED_NO_HOST_PERMISSION & extensionVersion fallback to CDP when supported, and clear reload error when unsupported', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-0392-fallback-'));
    let lensEnsureAttempts = 0;
    let cdpFallbackCalls = 0;
    let simulateNoHostPermission = true;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        if (opts.workerKey === LENS_WORKER_KEY) {
          lensEnsureAttempts += 1;
          if (simulateNoHostPermission) {
            throw new Error(
              'TAB_REDIRECTED_NO_HOST_PERMISSION:https://www.google.com/search?q=good',
            );
          }
        }
        throw new Error('UNEXPECTED_WORKER_CALL');
      },
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const makeCdpSession = (profileId: string): PluginBrowserSessionHandle => {
      let currentUrl = 'https://www.google.com/search?q=good';
      return {
        profileId,
        tabId: 901,
        reusedExistingTab: false,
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
            if (src.includes('data-text')) return 'CDP_FALLBACK_OCR';
            return '';
          }) as PluginBrowserSessionHandle['page']['evaluate'],
          setInputFiles: async () => {
            currentUrl = 'https://www.google.com/search?vsrid=v_cdp&udm=26';
          },
          click: async () => {},
          fill: async () => {},
          press: async () => {},
          addInitScript: async () => {},
          bringToFront: async () => {},
        },
      };
    };

    // Case A: TAB_REDIRECTED_NO_HOST_PERMISSION with supportsAgentBrowser: true -> falls back cleanly to CDP
    const mockA = createMockHost(tmpRoot, {
      profiles: [makeProfile('p-perm', { supportsAgentBrowser: true })],
      workers,
      readyProfilesByService: { 'google-lens': ['p-perm'] },
      withSession: async (opts, fn) => {
        cdpFallbackCalls += 1;
        return await fn(makeCdpSession(opts.profileId));
      },
    });
    try {
      const storeA = new OcrCacheStore(mockA.host);
      const serviceA = new OcrTranslateService({ host: mockA.host, cacheStore: storeA });

      const r1 = await serviceA.ocrImages({
        images: [makePngDataUrl('perm-1')],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });
      expect(r1.status).toBe('OK');
      expect(r1.results[0]?.ocrText).toBe('CDP_FALLBACK_OCR');
      expect(lensEnsureAttempts).toBe(1);
      expect(cdpFallbackCalls).toBe(1);

      // Second call remembers p-perm is ineligible -> skips LensWorkerClient directly to CDP
      const r2 = await serviceA.ocrImages({
        images: [makePngDataUrl('perm-2')],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });
      expect(r2.status).toBe('OK');
      expect(lensEnsureAttempts).toBe(1);
      expect(cdpFallbackCalls).toBe(2);
      storeA.close();
    } finally {
      mockA.closeAll();
    }

    // Case B: extensionVersion: '0.3.92' with supportsAgentBrowser: true -> skips LensWorkerClient completely
    const lensEnsureBeforeB = lensEnsureAttempts;
    const mockB = createMockHost(tmpRoot, {
      profiles: [makeProfile('p-0392', { supportsAgentBrowser: true, extensionVersion: '0.3.92' })],
      workers,
      readyProfilesByService: { 'google-lens': ['p-0392'] },
      withSession: async (opts, fn) => {
        cdpFallbackCalls += 1;
        return await fn(makeCdpSession(opts.profileId));
      },
    });
    try {
      const storeB = new OcrCacheStore(mockB.host);
      const serviceB = new OcrTranslateService({ host: mockB.host, cacheStore: storeB });
      const resB = await serviceB.ocrImages({
        images: [makePngDataUrl('ver-0392')],
        provider: 'google-lens',
        skipTranslation: true,
        bypassCache: true,
      });
      expect(resB.status).toBe('OK');
      expect(resB.results[0]?.ocrText).toBe('CDP_FALLBACK_OCR');
      expect(lensEnsureAttempts).toBe(lensEnsureBeforeB);
      expect(cdpFallbackCalls).toBe(3);
      storeB.close();
    } finally {
      mockB.closeAll();
    }

    // Case C: 0.3.92 + supportsAgentBrowser: false -> clear Chinese reload error
    const mockC = createMockHost(tmpRoot, {
      profiles: [
        makeProfile('p-nocdp', { supportsAgentBrowser: false, extensionVersion: '0.3.92' }),
      ],
      workers,
      readyProfilesByService: { 'google-lens': ['p-nocdp'] },
    });
    try {
      const storeC = new OcrCacheStore(mockC.host);
      const serviceC = new OcrTranslateService({ host: mockC.host, cacheStore: storeC });
      const resC = await serviceC.ocrImages({
        images: [makePngDataUrl('nocdp-1')],
        provider: 'google-lens',
        skipTranslation: true,
        strictLensOnly: true,
        bypassCache: true,
      });
      expect(resC.status).toBe('FAILED');
      expect(resC.error).toContain(LENS_RELOAD_REQUIRED_MESSAGE);

      const readyC = await serviceC.verifyLensReady('p-nocdp', new AbortController().signal);
      expect(readyC.ok).toBe(false);
      expect(readyC.errorCode).toBe('CAPABILITY_MISSING');
      expect(readyC.message).toContain(LENS_RELOAD_REQUIRED_MESSAGE);

      // Also verify TAB_REDIRECTED_NO_HOST_PERMISSION when supportsAgentBrowser: false
      simulateNoHostPermission = true;
      const mockD = createMockHost(tmpRoot, {
        profiles: [makeProfile('p-perm-nocdp', { supportsAgentBrowser: false })],
        workers,
        readyProfilesByService: { 'google-lens': ['p-perm-nocdp'] },
      });
      try {
        const storeD = new OcrCacheStore(mockD.host);
        const serviceD = new OcrTranslateService({ host: mockD.host, cacheStore: storeD });
        const resD = await serviceD.ocrImages({
          images: [makePngDataUrl('nocdp-perm')],
          provider: 'google-lens',
          skipTranslation: true,
          strictLensOnly: true,
          bypassCache: true,
        });
        expect(resD.status).toBe('FAILED');
        expect(resD.results[0]?.error).toContain(LENS_RELOAD_REQUIRED_MESSAGE);
        storeD.close();
      } finally {
        mockD.closeAll();
      }
      storeC.close();
    } finally {
      mockC.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('isolates VERIFICATION_REQUIRED gate immediately, aborts remaining items, reports service error, and never falls back to google-translate', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-gate-iso-'));
    let uploadCalls = 0;
    let translateCalls = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => {
        if (opts.workerKey === LENS_WORKER_KEY) {
          return {
            profileId: opts.profileId,
            tabId: 910,
            windowId: 1,
            url: 'https://www.google.com/sorry/index',
            title: 'Sorry',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: false,
            created: true,
            close: async () => true,
            call: async <T = unknown>(method: string) => {
              if (method === 'prepareUploadEntry') {
                return {
                  ready: true,
                  selector: 'input[name="encoded_image"]',
                  collapsed: false,
                } as T;
              }
              if (method === 'uploadImageBytes') {
                uploadCalls += 1;
                return {
                  ok: true,
                  selector: 'input[name="encoded_image"]',
                  prevUrl: 'https://www.google.com/search?q=good',
                  prevVsrid: '',
                  prevDocId: 'doc-gate',
                  prevSeq: 0,
                  startTs: Date.now(),
                } as T;
              }
              if (method === 'readLensResult') {
                return {
                  gate: {
                    status: 'VERIFICATION_REQUIRED',
                    reason: 'Google Lens 触发 /sorry/index 人机验证门禁，请人工确认后重试',
                  },
                  currentUrl: 'https://www.google.com/sorry/index',
                  currentVsrid: '',
                  onUploadEntryPage: false,
                  ocrText: '',
                  source: 'none',
                  qfConfirmedEmpty: false,
                  hasNoTextBanner: false,
                  hasImageErrorBanner: false,
                  hasLensResultsUi: false,
                  hasCopyTextBtn: false,
                } as T;
              }
              throw new Error(`Unexpected method: ${method}`);
            },
          };
        }
        translateCalls += 1;
        throw new Error('TRANSLATE_MUST_NOT_BE_CALLED_ON_GATE');
      },
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles: [makeProfile('p-gate', { extensionVersion: '0.3.93' })],
      workers,
      readyProfilesByService: { 'google-lens': ['p-gate'], 'google-translate': ['p-gate'] },
    });

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });

      const res = await service.ocrImages({
        images: [makePngDataUrl('gate-1'), makePngDataUrl('gate-2')],
        provider: 'google-lens',
        targetLang: 'zh-CN',
        fallbackToTranslateOnFailure: true,
        bypassCache: true,
      });

      expect(res.status).toBe('VERIFICATION_REQUIRED');
      expect(res.results[0]?.status).toBe('VERIFICATION_REQUIRED');
      expect(res.results[1]?.status).not.toBe('OK');
      expect(uploadCalls).toBe(1);
      expect(translateCalls).toBe(0);
      expect(
        mock.reportedStatuses.some(
          (s) =>
            s.profileId === 'p-gate' &&
            s.serviceId === 'google-lens' &&
            s.status === 'error' &&
            s.errorCode === 'VERIFICATION_REQUIRED',
        ),
      ).toBe(true);

      // Direct LensWorkerClient batch marks all remaining items VERIFICATION_REQUIRED immediately
      const directClient = new LensWorkerClient(mock.host, {
        pollIntervalMs: 50,
        pollTimeoutMs: 5_000,
      });
      const directRes = await directClient.ocrImages({
        profileId: 'p-gate',
        items: [
          {
            source: 'mem://g1',
            sourcePreview: 'mem://g1',
            format: { ext: '.png', mime: 'image/png' },
            bytes: PNG_MAGIC,
            contentHash: 'hg1',
          },
          {
            source: 'mem://g2',
            sourcePreview: 'mem://g2',
            format: { ext: '.png', mime: 'image/png' },
            bytes: PNG_MAGIC,
            contentHash: 'hg2',
          },
        ],
        skipTranslation: true,
        signal: new AbortController().signal,
      });
      expect(directRes.outputs).toHaveLength(2);
      expect(directRes.outputs.every((o) => o.status === 'VERIFICATION_REQUIRED')).toBe(true);
      expect(uploadCalls).toBe(2);

      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('hot-joins newly ready google-lens carriers mid-batch and drains unchecked carriers gracefully', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wb-m1-hot-join-'));
    const readyLensProfiles = ['p-1'];
    const perProfileCalls = new Map<string, number>();
    let totalUploads = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => ({
        profileId: opts.profileId,
        tabId: opts.profileId === 'p-1' ? 921 : 922,
        windowId: 1,
        url: 'https://www.google.com/search?q=good',
        title: 'Google',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T = unknown>(method: string) => {
          if (method === 'prepareUploadEntry') {
            return { ready: true, selector: 'input[name="encoded_image"]', collapsed: false } as T;
          }
          if (method === 'uploadImageBytes') {
            totalUploads += 1;
            const n = (perProfileCalls.get(opts.profileId) ?? 0) + 1;
            perProfileCalls.set(opts.profileId, n);
            // After p-1 starts item 1, enable p-2 and uncheck p-1 so p-1 drains after its in-flight item and p-2 hot-joins!
            if (opts.profileId === 'p-1' && n === 1) {
              readyLensProfiles.splice(0, readyLensProfiles.length, 'p-2');
            }
            return {
              ok: true,
              selector: 'input[name="encoded_image"]',
              prevUrl: 'https://www.google.com/search?q=good',
              prevVsrid: '',
              prevDocId: `doc-${opts.profileId}`,
              prevSeq: 0,
              startTs: Date.now(),
            } as T;
          }
          if (method === 'readLensResult') {
            await new Promise((r) => setTimeout(r, opts.profileId === 'p-1' ? 1200 : 60));
            const n = perProfileCalls.get(opts.profileId) ?? 1;
            return {
              currentUrl: `https://www.google.com/search?vsrid=v_${opts.profileId}_${n}&udm=26`,
              currentVsrid: `v_${opts.profileId}_${n}`,
              onUploadEntryPage: false,
              ocrText: `HOT_${opts.profileId}_${n}`,
              source: 'fetch',
              qfConfirmedEmpty: false,
              hasNoTextBanner: false,
              hasImageErrorBanner: false,
              hasLensResultsUi: true,
              hasCopyTextBtn: true,
            } as T;
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
      call: async () => {
        throw new Error('NOT_USED');
      },
    };

    const mock = createMockHost(tmpRoot, {
      profiles: [
        makeProfile('p-1', { extensionVersion: '0.3.93' }),
        makeProfile('p-2', { extensionVersion: '0.3.93' }),
      ],
      workers,
      readyProfilesByService: { 'google-lens': readyLensProfiles },
    });
    if (mock.host.services) {
      mock.host.services.getReadyProfileIds = async (serviceId) =>
        serviceId === 'google-lens' ? [...readyLensProfiles] : [];
    }

    try {
      const store = new OcrCacheStore(mock.host);
      const service = new OcrTranslateService({ host: mock.host, cacheStore: store });
      const res = await service.ocrImages({
        images: [
          makePngDataUrl('hj-1'),
          makePngDataUrl('hj-2'),
          makePngDataUrl('hj-3'),
          makePngDataUrl('hj-4'),
        ],
        provider: 'google-lens',
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        skipTranslation: true,
        bypassCache: true,
      });

      expect(res.status).toBe('OK');
      expect(res.results).toHaveLength(4);
      expect(res.results.every((r) => r.status === 'OK')).toBe(true);
      expect(totalUploads).toBe(4);
      // p-1 processed item 1 and drained after being unchecked; hot-joined p-2 processed the rest
      expect(perProfileCalls.get('p-1')).toBeLessThanOrEqual(2);
      expect(perProfileCalls.get('p-2')).toBeGreaterThanOrEqual(2);
      store.close();
    } finally {
      mock.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
