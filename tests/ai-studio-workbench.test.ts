import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import type {
  BrowserServiceId,
  PluginBrowserServiceDriver,
  PluginBrowserSessionHandle,
  PluginHostSdk,
  PluginHttpHandler,
  PluginSqliteDatabase,
  PluginSqliteStatement,
  PluginTabWorkerEnsureOptions,
  PluginTabWorkerHandle,
} from '../src/shared/plugin-sdk.js';
import aiStudioPlugin from '../plugins/ai-studio-workbench/server/index.js';
import { AiStudioJobRunner } from '../plugins/ai-studio-workbench/server/job-runner.js';
import {
  buildClassificationPrompt,
  buildOrganizerBatchPrompt,
  escapeControlCharsInJsonStrings,
  isFatalStudioError,
  loadCategoryData,
  parseClassificationResponsePartial,
  parseModelJson,
  parseOrganizerBatchJson,
  repairBareQuotesInJsonStrings,
  resolveOrganizerColumns,
  splitBatchesByCountAndChars,
} from '../plugins/ai-studio-workbench/server/prompt-engine.js';
import {
  ensureThinkingAndSearch,
  resolveAdaptiveThinkingLevel as resolveDomAdaptiveThinkingLevel,
  waitFor as waitForDom,
  walkTurnText,
} from '../plugins/ai-studio-workbench/browser/_studio-dom.js';
import { AiStudioStore } from '../plugins/ai-studio-workbench/server/store.js';
import {
  checkStudioReadyViaWorker,
  detectStudioSecurityGate,
  ensureThinkingAndDisableSearchInPage,
  resolveAdaptiveThinkingLevel as resolveDriverAdaptiveThinkingLevel,
} from '../plugins/ai-studio-workbench/server/studio-driver.js';
import {
  BURMESE_AUDIO_INPUT_CHAR_BUDGET,
  CONTEXT_INPUT_CHAR_BUDGETS,
  countMyanmarChars,
  isBurmeseDominantText,
  resolveContextInputCharBudget,
  segmentTextSafely,
} from '../plugins/ai-studio-workbench/server/text-segmenter.js';
import {
  buildTranslateBatchPrompt,
  parseTranslateBatchJson,
} from '../plugins/ai-studio-workbench/server/translate-batch.js';
import {
  OrganizerJobRequestSchema,
  SharedStudioSettingsPatchSchema,
  SharedStudioSettingsSchema,
  columnNameToZeroIndex,
  parseSpreadsheetGid,
  stripUndefined,
  zeroIndexToColumnName,
} from '../plugins/ai-studio-workbench/server/types.js';

type TestRegistrar = (name: string, fn: () => void | Promise<void>) => void;

const registerTest: TestRegistrar = process.env.VITEST
  ? (await import('vitest')).it
  : ((await import('node:test')).default as unknown as TestRegistrar);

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

registerTest(
  'ai-studio-workbench: 0-based column letters, gid parsing, and zero-default patch',
  () => {
    assert.equal(columnNameToZeroIndex('A'), 0);
    assert.equal(columnNameToZeroIndex('Z'), 25);
    assert.equal(columnNameToZeroIndex('AA'), 26);
    assert.equal(zeroIndexToColumnName(0), 'A');
    assert.equal(zeroIndexToColumnName(26), 'AA');
    assert.equal(
      parseSpreadsheetGid('https://docs.google.com/spreadsheets/d/abc/edit#gid=987654321'),
      987654321,
    );
    assert.equal(parseSpreadsheetGid('https://docs.google.com/spreadsheets/d/abc/edit'), null);

    const parsedPatch = SharedStudioSettingsPatchSchema.parse({ delaySeconds: 7 });
    const stripped = stripUndefined(parsedPatch);
    assert.deepEqual(stripped, { delaySeconds: 7 });
  },
);

registerTest(
  'ai-studio-workbench: column alias resolution, bare-quote repair, and closed-set parsing',
  () => {
    const cols = resolveOrganizerColumns([
      '贴文信息',
      '贴文信息翻译',
      '贴文OCR',
      '贴文OCR文本翻译',
      '贴文音频文本',
      '贴文音频文本翻译',
      '贴文类型',
      'content',
      'content_zh',
    ]);
    assert.equal(cols.postInfo, 0);
    assert.equal(cols.content, 7);
    assert.equal(cols.contentZh, 8);

    const repaired = repairBareQuotesInJsonStrings('[{"row":2,"my":"说"你好"吧","zh":"他说"hi""}]');
    const organizerParsed = parseOrganizerBatchJson(repaired, [2, 3]);
    assert.equal(organizerParsed.results.length, 1);
    assert.equal(organizerParsed.results[0]?.rowNumber, 2);
    assert.deepEqual(organizerParsed.missingRows, [3]);

    const catData = loadCategoryData([
      ['category', 'example_text', 'example_category'],
      ['产品促销', '本周新品上线全场八折优惠', '产品促销'],
      ['产品促销', '限时秒杀活动开启', '产品促销'],
      ['信仰见证', '主日崇拜分享见证', '信仰见证'],
    ]);
    assert.deepEqual(catData.categories, ['产品促销', '信仰见证']);

    const classifyPrompt = buildClassificationPrompt(
      [{ row: 5, text: '新品买一送一仅限今日' }],
      catData.categories,
      catData.examples,
    );
    assert.ok(classifyPrompt.includes('产品促销'));

    const partial = parseClassificationResponsePartial(
      '```json\n[{"row":5,"category":"产品促销"},{"row":6,"category":"未知不在目录"}]\n```',
      [5, 6],
      catData.categories,
    );
    assert.equal(partial.results.length, 1);
    assert.equal(partial.results[0]?.category, '产品促销');
    assert.deepEqual(partial.retryRows, [6]);

    const organizerPrompt = buildOrganizerBatchPrompt([
      {
        rowNumber: 2,
        input: {
          postInfo: 'Hello',
          postInfoZh: '你好',
          ocr: '',
          ocrZh: '',
          audio: '',
          audioZh: '',
          postType: '图文',
        },
      },
    ]);
    assert.match(organizerPrompt, /"row":\s*2/);

    const chunks = splitBatchesByCountAndChars(['aa', 'bbb', 'cccc', 'd'], 2, 5, (s) => s.length);
    assert.deepEqual(chunks, [
      ['aa', 'bbb'],
      ['cccc', 'd'],
    ]);
    assert.equal(isFatalStudioError('Quota exceeded for Gemini'), true);
  },
);

registerTest(
  'ai-studio-workbench: security gate detection and SQLite store stale job cleanup',
  () => {
    assert.equal(
      detectStudioSecurityGate('https://accounts.google.com/v3/signin/identifier', '').status,
      'LOGIN_REQUIRED',
    );
    assert.equal(
      detectStudioSecurityGate('https://aistudio.google.com/prompts/new_chat', '检测到 g-recaptcha')
        .status,
      'VERIFICATION_REQUIRED',
    );
    assert.equal(
      detectStudioSecurityGate('https://aistudio.google.com/prompts/new_chat', 'Run prompt').status,
      'OK',
    );

    const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-test-'));
    const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
    try {
      const store = new AiStudioStore(db);
      assert.equal(store.getSettings().studioModelId, 'gemini-3.8-flash');
      assert.equal(store.listCachedModels()[0]?.id, 'gemini-3.8-flash');
      const updated = store.updateSettings({ delaySeconds: 9 });
      assert.equal(updated.delaySeconds, 9);
      const reRead = store.updateSettings({ maxRetries: 4 });
      assert.equal(reRead.delaySeconds, 9);
      assert.equal(reRead.maxRetries, 4);

      const nowMs = Date.now();
      store.createJob({
        id: 'job_stale_1',
        kind: 'organize',
        status: 'running',
        config: OrganizerJobRequestSchema.parse({
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet1/edit',
        }),
        sheetTitle: 'Sheet1',
        totalRows: 10,
        currentRow: 0,
        processedRows: 0,
        skippedRows: 0,
        failedRows: 0,
        message: 'running',
        lastError: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        finishedAtMs: null,
      });
      store.markStaleRunningJobsStopped();
      const after = store.getJob('job_stale_1');
      assert.equal(after?.status, 'stopped');

      store.upsertProfileAccount('p-studio', 'studio@gmail.com');
      assert.equal(store.listProfileAccounts().get('p-studio'), 'studio@gmail.com');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

registerTest('ai-studio-workbench: GET /state, GET /runtime, and paginated GET /rows', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-state-'));
  const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
  const routes = new Map<string, PluginHttpHandler>();
  const ctrl = new AbortController();

  const mockHost = {
    pluginId: 'ai-studio-workbench',
    pluginVersion: '1.1.0',
    signal: ctrl.signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: { emit: () => {} },
    capabilities: { register: () => {} },
    execution: { setParticipant: () => {} },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getReadyProfileIds: async () => ['p-studio'],
      reportStatus: () => {},
    },
    http: {
      registerRoute: (method: string, routePath: string, handler: PluginHttpHandler) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    },
    profiles: {
      list: async () => [
        {
          id: 'p-studio',
          displayName: 'Studio Browser',
          online: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          readyForTasks: true,
        },
        {
          id: 'p-other',
          displayName: 'Other Browser',
          online: true,
          supportsAgentBrowser: true,
          supportsTabWorkers: true,
          readyForTasks: true,
        },
      ],
    },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
    browser: {
      listTabs: async (pid: string) =>
        pid === 'p-studio'
          ? [
              {
                tabId: 101,
                title: 'New Prompt - Google AI Studio',
                url: 'https://aistudio.google.com/prompts/new_chat',
                active: true,
              },
              {
                tabId: 102,
                title: 'Gmail - studio.user@gmail.com',
                url: 'https://mail.google.com/mail/u/0/',
                active: false,
              },
            ]
          : [
              {
                tabId: 201,
                title: 'Example',
                url: 'https://example.com/',
                active: true,
              },
            ],
    },
  } as unknown as PluginHostSdk;

  try {
    await aiStudioPlugin.activate(mockHost);
    const store = new AiStudioStore(db);
    const now = Date.now();
    store.createJob({
      id: 'job_rows_1',
      kind: 'organize',
      status: 'completed',
      config: OrganizerJobRequestSchema.parse({
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet1/edit',
      }),
      sheetTitle: 'Sheet1',
      totalRows: 120,
      currentRow: 120,
      processedRows: 120,
      skippedRows: 0,
      failedRows: 0,
      message: 'done',
      lastError: null,
      createdAtMs: now,
      updatedAtMs: now,
      finishedAtMs: now,
    });
    for (let i = 1; i <= 60; i += 1) {
      store.appendLog('job_rows_1', 'INFO', `log ${i}`);
    }
    store.upsertJobRows(
      Array.from({ length: 125 }, (_, i) => ({
        jobId: 'job_rows_1',
        rowNumber: i + 2,
        kind: 'organize' as const,
        status: i === 5 ? ('failed' as const) : ('done' as const),
        inputPreview: `in-${i}`,
        outputPrimary: `my-${i}`,
        outputSecondary: `zh-${i}`,
        errorMessage: i === 5 ? 'err' : '',
        updatedAtMs: now + i,
      })),
    );

    const getState = routes.get('GET /state');
    assert.ok(getState);
    const stateRes = (await getState({
      method: 'GET',
      path: '/state',
      query: {},
      body: undefined,
    })) as {
      discoveredCarriers: Array<{ profileId: string; googleEmail: string }>;
      accountEmails: Record<string, string>;
    };
    assert.equal(stateRes.discoveredCarriers.length, 1);
    assert.equal(stateRes.discoveredCarriers[0]?.profileId, 'p-studio');
    assert.equal(stateRes.discoveredCarriers[0]?.googleEmail, 'studio.user@gmail.com');
    assert.equal(stateRes.accountEmails['p-studio'], 'studio.user@gmail.com');

    const getRuntime = routes.get('GET /runtime');
    assert.ok(getRuntime);
    const runtimeRes = (await getRuntime({
      method: 'GET',
      path: '/runtime',
      query: { jobId: 'job_rows_1' },
      body: undefined,
    })) as {
      rows?: unknown;
      logs: Array<{ id: number }>;
      rowStats: { total: number; succeeded: number; failed: number };
      onlineSummary: { onlineProfiles: number; serviceReadyProfiles: number };
      runningState: { active: boolean };
    };
    assert.equal('rows' in runtimeRes, false);
    assert.equal(runtimeRes.logs.length, 50);
    assert.deepEqual(runtimeRes.rowStats, { total: 125, succeeded: 124, failed: 1 });
    assert.equal(runtimeRes.onlineSummary.onlineProfiles, 2);
    assert.equal(runtimeRes.onlineSummary.serviceReadyProfiles, 1);
    assert.equal(runtimeRes.runningState.active, false);

    const getRows = routes.get('GET /rows');
    assert.ok(getRows);
    const page1 = (await getRows({
      method: 'GET',
      path: '/rows',
      query: { offset: '0', limit: '100', jobId: 'job_rows_1' },
      body: undefined,
    })) as { rows: Array<{ rowNumber: number }>; total: number; offset: number; limit: number };
    assert.equal(page1.total, 125);
    assert.equal(page1.rows.length, 100);
    assert.equal(page1.rows[0]?.rowNumber, 2);

    const page2 = (await getRows({
      method: 'GET',
      path: '/rows',
      query: { offset: '100', limit: '100', jobId: 'job_rows_1' },
      body: undefined,
    })) as { rows: Array<{ rowNumber: number }>; total: number; offset: number; limit: number };
    assert.equal(page2.total, 125);
    assert.equal(page2.rows.length, 25);
    assert.equal(page2.rows[0]?.rowNumber, 102);
  } finally {
    await aiStudioPlugin.deactivate?.();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

registerTest(
  'ai-studio-workbench: host.workers executes non-CDP without global lock and services driver checks real readiness',
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-worker-'));
    const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
    const registeredDrivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
    const reportedStatuses: Array<{ profileId: string; status: string; errorCode?: string }> = [];
    const ensureCalls: PluginTabWorkerEnsureOptions[] = [];
    const workerCalls: Array<{ method: string; params: unknown }> = [];
    const closedTabs: number[] = [];
    let tryReserveCalls = 0;
    let runSoldierCalls = 0;
    let pollCount = 0;
    let checkReadyState: 'ready' | 'terms' | 'login' = 'ready';

    const mockHost = {
      pluginId: 'ai-studio-workbench',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      storage: { openSqlite: () => db },
      events: { emit: () => {} },
      capabilities: { register: () => {} },
      execution: { setParticipant: () => {} },
      http: { registerRoute: () => {} },
      googleSheets: {
        status: async () => ({
          authorized: true,
          authorizedEmail: 'u@example.com',
          lastError: null,
        }),
      },
      profiles: {
        list: async () => [
          {
            id: 'p1',
            displayName: 'Chrome 001',
            alias: '001',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: false,
            supportsTabWorkers: true,
            account: { state: 'unknown', id: null, name: null, identityType: null },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 2,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => {
          tryReserveCalls += 1;
          return { reservedIds: [...ids], busyIds: [] };
        },
        releaseReservation: () => {},
        runSoldier: async () => {
          runSoldierCalls += 1;
          throw Error('runSoldier should not be called for non-CDP tab workers');
        },
      },
      browser: {
        withSession: async () => {
          throw Error('withSession should not be called when host.workers.isSupported is true');
        },
        listTabs: async () => [],
        closeTab: async (_pid: string, tabId: number) => {
          closedTabs.push(tabId);
          return true;
        },
      },
      services: {
        registerDriver: (sid: BrowserServiceId, drv: PluginBrowserServiceDriver) => {
          registeredDrivers.set(sid, drv);
        },
        unregisterDriver: (sid: BrowserServiceId) => {
          registeredDrivers.delete(sid);
        },
        getReadyProfileIds: async () => ['p1'],
        reportStatus: (input: { profileId: string; status: string; errorCode?: string }) => {
          reportedStatuses.push(input);
        },
      },
      workers: {
        isSupported: (pid: string) => pid === 'p1',
        ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => {
          ensureCalls.push(opts);
          return {
            profileId: opts.profileId,
            tabId: 88,
            windowId: 1,
            url: opts.url ?? 'https://aistudio.google.com/prompts/new_chat',
            title: 'Google AI Studio',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: false,
            created: true,
            call: async <T>(method: string, params?: unknown): Promise<T> => {
              workerCalls.push({ method, params });
              if (method === 'checkReady') {
                if (checkReadyState === 'login') {
                  throw Object.assign(Error('LOGIN_REQUIRED: 请登录'), { code: 'LOGIN_REQUIRED' });
                }
                if (checkReadyState === 'terms') {
                  return {
                    ok: true,
                    ready: false,
                    googleEmail: '',
                    currentModelId: '',
                    url: 'https://aistudio.google.com/prompts/new_chat',
                    reason: 'AI Studio 需要先确认服务条款后才能使用',
                  } as T;
                }
                return {
                  ok: true,
                  ready: true,
                  googleEmail: 'studio@gmail.com',
                  currentModelId: 'gemini-3.8-flash',
                  url: 'https://aistudio.google.com/prompts/new_chat',
                } as T;
              }
              if (method === 'discoverModels') {
                return {
                  currentModelId: 'gemini-3.8-flash',
                  models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false }],
                  googleEmail: 'studio@gmail.com',
                } as T;
              }
              if (method === 'submitPrompt') {
                pollCount = 0;
                return { ok: true, previousTurnCount: 0, submittedAtMs: Date.now() } as T;
              }
              if (method === 'pollResponse') {
                pollCount += 1;
                if (pollCount === 1) {
                  return {
                    generating: true,
                    hasTurn: true,
                    responseText: '',
                    errorText: '',
                    rendered: false,
                    hasTurnActions: false,
                    stopActive: true,
                    visibilityState: 'hidden',
                  } as T;
                }
                if (pollCount === 2) {
                  return {
                    generating: false,
                    hasTurn: true,
                    responseText: '',
                    errorText: '',
                    rendered: true,
                    hasTurnActions: true,
                    stopActive: false,
                    visibilityState: 'hidden',
                    rawOuterText: '',
                    turnContentHtml: '',
                  } as T;
                }
                return {
                  generating: false,
                  hasTurn: true,
                  responseText: '[{"row":2,"my":"မင်္ဂလာပါ","zh":"你好"}]',
                  errorText: '',
                  rendered: true,
                  hasTurnActions: true,
                  stopActive: false,
                  visibilityState: 'visible',
                  rawOuterText: '[{"row":2,"my":"မင်္ဂလာပါ","zh":"你好"}]',
                  turnContentHtml:
                    '<ms-text-chunk>[{"row":2,"my":"မင်္ဂလာပါ","zh":"你好"}]</ms-text-chunk>',
                } as T;
              }
              throw Error(`Unexpected method ${method}`);
            },
            close: async () => true,
          };
        },
        call: async () => {
          throw Error('not used directly');
        },
        getActiveWorkers: () => [],
      },
    } as unknown as PluginHostSdk;

    try {
      await aiStudioPlugin.activate(mockHost);
      const driver = registeredDrivers.get('ai-studio');
      assert.ok(driver);

      // 1. Terms-of-service blocking must report not-ready (never fake ready)
      checkReadyState = 'terms';
      const termsRes = await driver.ensureReady({
        profileId: 'p1',
        signal: new AbortController().signal,
      });
      assert.equal(termsRes.ok, false);
      assert.equal(termsRes.errorCode, 'BUSINESS_ERROR');

      // 2. Login intercept reports LOGIN_REQUIRED
      checkReadyState = 'login';
      const loginRes = await driver.ensureReady({
        profileId: 'p1',
        signal: new AbortController().signal,
      });
      assert.equal(loginRes.ok, false);
      assert.equal(loginRes.errorCode, 'LOGIN_REQUIRED');

      // 3. Ready state succeeds and passes preventDiscard: true
      checkReadyState = 'ready';
      const okRes = await driver.ensureReady({
        profileId: 'p1',
        signal: new AbortController().signal,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.tabId, 88);
      assert.equal(ensureCalls[0]?.preventDiscard, true);

      // 4. reconcile detects closed tab, unverified tab (never fake green!), /welcome, & login redirect
      const recClosed = await driver.reconcile?.({ profileId: 'p1', tabs: [] });
      assert.equal(recClosed?.errorCode, 'TAB_CLOSED');
      const recAuthRedirectOnly = await driver.reconcile?.({
        profileId: 'p1',
        tabs: [
          {
            tabId: 89,
            windowId: 1,
            url: 'https://accounts.google.com/v3/signin?continue=https%3A%2F%2Faistudio.google.com%2Fprompts%2Fnew_chat',
            title: 'Sign in',
            active: false,
          },
        ],
      });
      assert.equal(recAuthRedirectOnly?.status, 'error');
      assert.equal(recAuthRedirectOnly?.errorCode, 'LOGIN_REQUIRED');
      assert.equal(recAuthRedirectOnly?.tabId, 89);

      const recWelcome = await driver.reconcile?.({
        profileId: 'p1',
        tabs: [
          {
            tabId: 88,
            windowId: 1,
            url: 'https://aistudio.google.com/welcome',
            title: 'Welcome',
            active: false,
          },
        ],
      });
      assert.equal(recWelcome?.status, 'error');
      assert.equal(recWelcome?.errorCode, 'LOGIN_REQUIRED');

      const recUnverified = await driver.reconcile?.({
        profileId: 'p-unverified',
        tabs: [
          {
            tabId: 90,
            windowId: 1,
            url: 'https://aistudio.google.com/prompts/new_chat',
            title: 'Google AI Studio',
            active: false,
          },
        ],
      });
      assert.equal(recUnverified?.status, 'error');

      const recLogin = await driver.reconcile?.({
        profileId: 'p1',
        tabs: [
          {
            tabId: 88,
            windowId: 1,
            url: 'https://accounts.google.com/v3/signin',
            title: 'Sign in',
            active: false,
          },
        ],
      });
      assert.equal(recLogin?.errorCode, 'LOGIN_REQUIRED');
      const recReady = await driver.reconcile?.({
        profileId: 'p1',
        tabs: [
          {
            tabId: 88,
            windowId: 1,
            url: 'https://aistudio.google.com/prompts/new_chat',
            title: 'Google AI Studio',
            active: false,
          },
        ],
      });
      assert.equal(recReady?.status, 'ready');

      // 5. Runner uses host.workers without global lock (tryReserve = 0, runSoldier = 0)
      const store = new AiStudioStore(db);
      const runner = new AiStudioJobRunner(mockHost, store);
      const disc = await runner.discoverModels('p1');
      assert.equal(disc.models[0]?.id, 'gemini-3.8-flash');

      const directRes = await runner.runDirectOrganize({
        profileIds: ['p1'],
        rows: [
          {
            rowNumber: 2,
            input: {
              postInfo: 'Hello',
              postInfoZh: '你好',
              ocr: '',
              ocrZh: '',
              audio: '',
              audioZh: '',
              postType: '图文',
            },
          },
        ],
      });
      assert.equal(directRes.results[0]?.my, 'မင်္ဂလာပါ');
      assert.equal(directRes.results[0]?.zh, '你好');
      assert.equal(tryReserveCalls, 0);
      assert.equal(runSoldierCalls, 0);
      assert.ok(workerCalls.some((c) => c.method === 'submitPrompt'));
      assert.ok(workerCalls.filter((c) => c.method === 'pollResponse').length >= 3);
      assert.ok(ensureCalls.some((c) => c.tabId === 88 && c.active === true));

      // 6. disable closes plugin-owned tab 88
      await driver.disable?.({ profileId: 'p1', tabId: 88, signal: new AbortController().signal });
      assert.ok(reportedStatuses.length >= 1);
      await runner.dispose();
      assert.ok(closedTabs.includes(88));
    } finally {
      await aiStudioPlugin.deactivate?.();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

registerTest(
  'ai-studio-workbench: browser/studio.ts registers __WB_WORKERS__ and executes DOM methods',
  async () => {
    const win = new Window({ url: 'https://aistudio.google.com/prompts/new_chat' });
    win.document.body.innerHTML = `
      <div aria-label="Account: demo.studio@gmail.com"></div>
      <a href="/prompts/new_chat" id="nc">New chat</a>
      <textarea aria-label="Enter a prompt"></textarea>
      <button class="model-selector-card" type="button">
        <span class="title">Gemini 3.8 Flash</span>
        <span data-test-id="model-name">gemini-3.8-flash</span>
      </button>
      <button role="combobox" aria-label="Thinking Level">Medium</button>
      <button role="switch" aria-label="Grounding with Google Search" aria-checked="true"></button>
      <button class="run-button" type="button">Run</button>
    `;
    const searchBtn = win.document.querySelector("button[role='switch']");
    searchBtn?.addEventListener('click', () => {
      searchBtn.setAttribute(
        'aria-checked',
        searchBtn.getAttribute('aria-checked') === 'true' ? 'false' : 'true',
      );
    });
    const runBtn = win.document.querySelector('.run-button');
    runBtn?.addEventListener('click', () => {
      const turn = win.document.createElement('ms-chat-turn');
      turn.innerHTML =
        '<div class="chat-turn-container model render"><ms-text-chunk>{"ok":true}</ms-text-chunk><ms-chat-turn-options></ms-chat-turn-options></div>';
      win.document.body.appendChild(turn);
    });

    const savedGlobals = new Map<string, unknown>();
    const setGlobal = (key: string, val: unknown): void => {
      savedGlobals.set(key, Reflect.get(globalThis, key));
      Reflect.set(globalThis, key, val);
    };
    setGlobal('window', win);
    setGlobal('document', win.document);
    setGlobal('Element', win.Element);
    setGlobal('Node', win.Node);
    setGlobal('HTMLElement', win.HTMLElement);
    setGlobal('HTMLInputElement', win.HTMLInputElement);
    setGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement);
    setGlobal('HTMLButtonElement', win.HTMLButtonElement);
    setGlobal('InputEvent', win.InputEvent);
    setGlobal('Event', win.Event);

    try {
      await import('../plugins/ai-studio-workbench/browser/studio.js');
      const workers = Reflect.get(win, '__WB_WORKERS__') as
        | Record<string, { version: string; call: (m: string, p?: unknown) => Promise<unknown> }>
        | undefined;
      const studioWorker = workers?.['ai-studio-workbench--studio'];
      assert.ok(studioWorker);
      assert.equal(studioWorker.version, '1.3.3');

      const ready = (await studioWorker.call('checkReady', { waitMs: 600 })) as {
        ready: boolean;
        googleEmail: string;
        currentModelId: string;
      };
      assert.equal(ready.ready, true);
      assert.equal(ready.googleEmail, 'demo.studio@gmail.com');
      assert.equal(ready.currentModelId, 'gemini-3.8-flash');

      const submitted = (await studioWorker.call('submitPrompt', {
        prompt: 'hello',
        modelId: 'gemini-3.8-flash',
        thinkingLevel: 'Medium',
        resetChat: true,
      })) as { ok: boolean; previousTurnCount: number };
      assert.equal(submitted.ok, true);
      assert.equal(searchBtn?.getAttribute('aria-checked'), 'false');

      const polled = (await studioWorker.call('pollResponse', {
        previousTurnCount: submitted.previousTurnCount,
      })) as {
        generating: boolean;
        responseText: string;
        rawOuterText?: string;
        turnContentHtml?: string;
      };
      assert.equal(polled.generating, false);
      assert.equal(polled.responseText, '{"ok":true}');
      assert.ok(typeof polled.rawOuterText === 'string');
      assert.ok(typeof polled.turnContentHtml === 'string');

      // Omitted thinkingLevel with temperature defaults to 'Low', and missing 'Minimal' falls back with telemetry
      win.document.body.innerHTML = `
        <div aria-label="Account: demo.studio@gmail.com"></div>
        <a href="/prompts/new_chat" id="nc">New chat</a>
        <textarea aria-label="Enter a prompt"></textarea>
        <button class="model-selector-card" type="button">
          <span class="title">Gemini 3.8 Flash</span>
          <span data-test-id="model-name">gemini-3.8-flash</span>
        </button>
        <button role="combobox" aria-label="Thinking Level">Medium</button>
        <button role="switch" aria-label="Grounding with Google Search" aria-checked="false"></button>
        <input aria-label="Temperature" type="number" value="1" />
        <button class="run-button" type="button">Run</button>
        <div id="studio-listbox"></div>
      `;
      const studioCombo = win.document.querySelector(
        "[role='combobox'][aria-label='Thinking Level']",
      );
      const studioListbox = win.document.getElementById('studio-listbox');
      studioCombo?.addEventListener('click', () => {
        if (!studioListbox) return;
        studioListbox.innerHTML = `
          <div role="option">Low</div>
          <div role="option">Medium</div>
          <div role="option">High</div>
        `;
        for (const opt of Array.from(studioListbox.querySelectorAll("[role='option']"))) {
          opt.addEventListener('click', () => {
            if (studioCombo) studioCombo.textContent = opt.textContent;
          });
        }
      });
      const defaultSubmitRes = (await studioWorker.call('submitPrompt', {
        prompt: 'default-low',
        temperature: 0.2,
        resetChat: false,
      })) as { ok: boolean; actualThinkingLevel?: string; thinkingFallbackUsed?: boolean };
      assert.equal(defaultSubmitRes.ok, true);
      assert.equal(defaultSubmitRes.actualThinkingLevel, 'Low');
      assert.equal(defaultSubmitRes.thinkingFallbackUsed, undefined);

      if (studioCombo) studioCombo.textContent = 'Medium';
      const fallbackSubmitRes = (await studioWorker.call('submitPrompt', {
        prompt: 'minimal-fallback',
        thinkingLevel: 'Minimal',
        resetChat: false,
      })) as { ok: boolean; actualThinkingLevel?: string; thinkingFallbackUsed?: boolean };
      assert.equal(fallbackSubmitRes.ok, true);
      assert.equal(fallbackSubmitRes.actualThinkingLevel, 'Low');
      assert.equal(fallbackSubmitRes.thinkingFallbackUsed, true);

      // Top-bar ServiceLogin without email must block checkReady with LOGIN_REQUIRED
      win.document.body.innerHTML = `
        <a href="https://accounts.google.com/ServiceLogin">Sign in</a>
        <textarea aria-label="Enter a prompt"></textarea>
      `;
      await assert.rejects(
        () => studioWorker.call('checkReady', { waitMs: 600 }),
        /LOGIN_REQUIRED/,
      );

      // aistudio.google.com/welcome must be blocked with LOGIN_REQUIRED
      win.happyDOM.setURL('https://aistudio.google.com/welcome');
      win.document.body.innerHTML = '<textarea aria-label="Enter a prompt"></textarea>';
      await assert.rejects(
        () => studioWorker.call('checkReady', { waitMs: 600 }),
        /LOGIN_REQUIRED/,
      );
    } finally {
      for (const [k, v] of savedGlobals.entries()) {
        Reflect.set(globalThis, k, v);
      }
      win.close();
    }
  },
);

registerTest(
  'ai-studio-workbench: normalizeEnsureFailure upgrades WORKER_TIMEOUT & TAB_REDIRECTED_NO_HOST_PERMISSION to LOGIN_REQUIRED with tabId',
  async () => {
    const reported: Array<{
      profileId: string;
      status: string;
      errorCode?: string;
      tabId?: number;
    }> = [];
    const mkAuthHost = (ensureErr: Error): PluginHostSdk =>
      ({
        pluginId: 'ai-studio-workbench',
        pluginVersion: '1.1.0',
        signal: new AbortController().signal,
        log: () => {},
        browser: {
          listTabs: async () => [
            {
              tabId: 777,
              windowId: 1,
              url: 'https://accounts.google.com/v3/signin?continue=https%3A%2F%2Faistudio.google.com%2F',
              title: 'Sign in',
              active: true,
            },
          ],
        },
        services: {
          reportStatus: (input: {
            profileId: string;
            status: string;
            errorCode?: string;
            tabId?: number;
          }) => {
            reported.push(input);
          },
        },
        workers: {
          isSupported: () => true,
          ensure: async () => {
            throw ensureErr;
          },
        },
      }) as unknown as PluginHostSdk;

    await assert.rejects(
      () =>
        checkStudioReadyViaWorker(
          mkAuthHost(new Error('WORKER_TIMEOUT: TAB_LOAD_TIMEOUT')),
          'p12',
          {
            signal: new AbortController().signal,
          },
        ),
      (err: unknown) =>
        Boolean(
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string; tabId?: number }).code === 'LOGIN_REQUIRED' &&
          (err as { tabId?: number }).tabId === 777,
        ),
    );
    assert.equal(reported[0]?.errorCode, 'LOGIN_REQUIRED');
    assert.equal(reported[0]?.tabId, 777);

    await assert.rejects(
      () =>
        checkStudioReadyViaWorker(
          mkAuthHost(
            new Error('TAB_REDIRECTED_NO_HOST_PERMISSION:https://accounts.google.com/v3/signin'),
          ),
          'p12',
          { signal: new AbortController().signal },
        ),
      (err: unknown) =>
        Boolean(
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string; tabId?: number }).code === 'LOGIN_REQUIRED' &&
          (err as { tabId?: number }).tabId === 777,
        ),
    );
    assert.equal(reported[1]?.errorCode, 'LOGIN_REQUIRED');
    assert.equal(reported[1]?.tabId, 777);
  },
);

registerTest(
  'ai-studio-workbench: translate-batch prompt/parser, 0-carrier failure, and multi-carrier pull pool',
  async () => {
    const prompt = buildTranslateBatchPrompt(
      [
        { idx: 0, text: 'Hello world' },
        { idx: 1, text: 'မင်္ဂလာပါ' },
      ],
      'zh-CN',
      'post',
    );
    assert.ok(prompt.includes('简体中文'));
    assert.ok(prompt.includes('"idx":0'));

    const parsed = parseTranslateBatchJson(
      '```json\n[{"idx":0,"translated":"你好世界"},{"idx":2,"translated":"忽略"}]\n```',
      [0, 1],
    );
    assert.equal(parsed.translations.get(0), '你好世界');
    assert.deepEqual(parsed.missingIndices, [1]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-tr-'));
    const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
    const capabilities = new Map<
      string,
      (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>
    >();
    let readyProfiles: string[] = [];
    const usedProfiles = new Set<string>();
    const lastPromptByProfile = new Map<string, string>();

    const mockHost = {
      pluginId: 'ai-studio-workbench',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      storage: { openSqlite: () => db },
      events: { emit: () => {} },
      http: { registerRoute: () => {} },
      execution: { setParticipant: () => {} },
      capabilities: {
        register: (
          id: string,
          handler: (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>,
        ) => {
          capabilities.set(id, handler);
        },
        list: () => [],
        invoke: async () => {
          throw Error('NOT_USED');
        },
      },
      profiles: {
        list: async () => [
          {
            id: 'p1',
            displayName: '004',
            alias: '004',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: false,
            supportsTabWorkers: true,
            account: { state: 'unknown', id: null, name: null, identityType: null },
          },
          {
            id: 'p2',
            displayName: 'IG1',
            alias: 'IG1',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: false,
            supportsTabWorkers: true,
            account: { state: 'unknown', id: null, name: null, identityType: null },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 2,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async () => {
          throw Error('tryReserve must not be called for TabWorker carriers');
        },
        releaseReservation: () => {},
      },
      browser: {
        withSession: async () => {
          throw Error('withSession must not be called for TabWorker carriers');
        },
        listTabs: async () => [],
        closeTab: async () => true,
      },
      services: {
        registerDriver: () => {},
        unregisterDriver: () => {},
        getReadyProfileIds: async () => [...readyProfiles],
        reportStatus: () => {},
      },
      workers: {
        isSupported: (pid: string) => pid === 'p1' || pid === 'p2',
        ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => {
          usedProfiles.add(opts.profileId);
          return {
            profileId: opts.profileId,
            tabId: opts.profileId === 'p1' ? 101 : 102,
            windowId: 1,
            url: 'https://aistudio.google.com/prompts/new_chat',
            title: 'Google AI Studio',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused: false,
            created: true,
            call: async <T>(method: string, params?: unknown): Promise<T> => {
              if (method === 'checkReady') {
                return {
                  ok: true,
                  ready: true,
                  googleEmail: `${opts.profileId}@gmail.com`,
                  currentModelId: 'gemini-3.8-flash',
                  url: 'https://aistudio.google.com/prompts/new_chat',
                } as T;
              }
              if (method === 'selectModel' || method === 'resetChat') {
                return { ok: true, selected: true } as T;
              }
              if (method === 'submitPrompt') {
                const p = String((params as { prompt?: unknown } | undefined)?.prompt ?? '');
                lastPromptByProfile.set(opts.profileId, p);
                await new Promise((r) => setTimeout(r, 20));
                return { ok: true, previousTurnCount: 0, submittedAtMs: Date.now() } as T;
              }
              if (method === 'pollResponse') {
                const p = lastPromptByProfile.get(opts.profileId) ?? '';
                const jsonStart = p.lastIndexOf('[');
                const parsedItems = JSON.parse(p.slice(jsonStart)) as Array<{
                  idx: number;
                  text: string;
                }>;
                const responseJson = JSON.stringify(
                  parsedItems.map((it) => ({
                    idx: it.idx,
                    translated: `ZH(${opts.profileId}):${it.text}`,
                  })),
                );
                return {
                  generating: false,
                  hasTurn: true,
                  responseText: responseJson,
                  errorText: '',
                  rendered: true,
                  hasTurnActions: true,
                  stopActive: false,
                  visibilityState: 'visible',
                } as T;
              }
              return { ok: true } as T;
            },
            close: async () => true,
          };
        },
      },
    } as unknown as PluginHostSdk;

    try {
      await aiStudioPlugin.activate(mockHost);
      const handler = capabilities.get('ai-studio-workbench:translate-batch');
      assert.ok(handler, 'ai-studio-workbench:translate-batch must be registered');

      // Case A: 0 ready carriers -> clean FAILED response (caller can fall back to Google Translate)
      readyProfiles = [];
      const resEmpty = (await handler(
        {
          texts: ['Hello'],
          targetLang: 'zh-CN',
          context: 'post',
        },
        { signal: new AbortController().signal },
      )) as { status: string; error?: string; results: Array<{ status: string }> };
      assert.equal(resEmpty.status, 'FAILED');
      assert.ok(resEmpty.error?.includes('AI_STUDIO_NO_READY_CARRIER'));
      assert.equal(resEmpty.results[0]?.status, 'FAILED');

      // Case B: 2 ready carriers + 6 audio items (splits into 5 + 1 chunks) -> fans out across p1 & p2
      readyProfiles = ['p1', 'p2'];
      const inputs = ['A0', 'A1', 'A2', 'A3', 'A4', 'A5'];
      const resMulti = (await handler(
        {
          texts: inputs,
          targetLang: 'zh-CN',
          context: 'audio',
        },
        { signal: new AbortController().signal },
      )) as {
        status: string;
        results: Array<{ status: string; translatedText: string }>;
      };
      assert.equal(resMulti.status, 'OK');
      assert.equal(resMulti.results.length, 6);
      assert.equal(usedProfiles.has('p1'), true);
      assert.equal(usedProfiles.has('p2'), true);
      for (let i = 0; i < 6; i += 1) {
        assert.equal(resMulti.results[i]?.status, 'OK');
        assert.ok(resMulti.results[i]?.translatedText.endsWith(`:A${i}`));
      }

      await aiStudioPlugin.deactivate?.();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

registerTest(
  'ai-studio-workbench: control-char JSON repair, DOM inline link walking, strict translate validation, and auto-split fallback',
  async () => {
    // 1. Raw unescaped newline / tab / CR / control chars + bare quotes + invalid backslash escape inside JSON string literals
    const rawWithCtrl =
      '[{"idx":0,"translated":"第一段\nhttps://youtu.be/abc123\n第二段\t带有 \\\'单引号\\\' 和 "裸引号""}]';
    const escaped = escapeControlCharsInJsonStrings(rawWithCtrl);
    assert.ok(escaped.includes('\\nhttps://youtu.be/abc123\\n'));
    assert.ok(escaped.includes('\\t'));
    const parsedArr = parseModelJson(rawWithCtrl) as Array<{ idx: number; translated: string }>;
    assert.equal(parsedArr.length, 1);
    assert.equal(parsedArr[0]?.idx, 0);
    assert.ok(parsedArr[0]?.translated.includes('第一段\nhttps://youtu.be/abc123\n第二段'));

    // 2. DOM walkTurnText must NOT inject raw newlines around inline <a>/<span> elements inside <p> or <pre><code>
    const win = new Window();
    win.document.body.innerHTML =
      '<ms-text-chunk><p>[{"idx":0,"translated":"请观看 <a href="https://youtu.be/abc123">https://youtu.be/abc123</a> 谢谢"}]</p></ms-text-chunk>';
    const chunk = win.document.querySelector('ms-text-chunk');
    assert.ok(chunk);
    const walkedInline = walkTurnText(chunk as unknown as Node);
    assert.equal(
      walkedInline.includes('\n'),
      false,
      'inline link inside <p> must not split JSON string across lines',
    );
    assert.equal(
      (JSON.parse(walkedInline) as Array<{ translated: string }>)[0]?.translated,
      '请观看 https://youtu.be/abc123 谢谢',
    );
    win.document.body.innerHTML =
      '<ms-code-block><pre><code><span class="tok">[</span><span class="tok">{"idx":0,"translated":"第一行\\n第二行"}</span><span class="tok">]</span></code></pre></ms-code-block>';
    const codeBlock = win.document.querySelector('ms-code-block');
    assert.ok(codeBlock);
    const walkedCode = walkTurnText(codeBlock as unknown as Node);
    assert.equal(
      (JSON.parse(walkedCode) as Array<{ translated: string }>)[0]?.translated,
      '第一行\n第二行',
    );
    await win.happyDOM.close();

    // 3. Strict validation: duplicate idx, cross-item URL merge, missing URL, language mismatch, formula prefix
    const srcMap = new Map<number, string>([
      [0, 'မင်္ဂလာပါ https://youtu.be/aaa111'],
      [1, 'ကျေးဇူးတင်ပါတယ် https://youtu.be/bbb222'],
    ]);
    const dupRes = parseTranslateBatchJson(
      JSON.stringify([
        { idx: 0, translated: '你好 https://youtu.be/aaa111' },
        { idx: 0, translated: '重复项 https://youtu.be/aaa111' },
        { idx: 1, translated: '谢谢 https://youtu.be/bbb222' },
      ]),
      [0, 1],
      { sourceByIndex: srcMap, targetLang: 'zh-CN' },
    );
    assert.deepEqual(dupRes.duplicateIndices, [0]);
    assert.equal(
      dupRes.translations.has(0),
      false,
      'duplicate idx must be rejected, not silently kept',
    );
    assert.equal(dupRes.translations.get(1), '谢谢 https://youtu.be/bbb222');

    const mergedRes = parseTranslateBatchJson(
      JSON.stringify([
        { idx: 0, translated: '你好 https://youtu.be/aaa111 谢谢 https://youtu.be/bbb222' },
        { idx: 1, translated: 'English only without Chinese https://youtu.be/bbb222' },
      ]),
      [0, 1],
      { sourceByIndex: srcMap, targetLang: 'zh-CN' },
    );
    assert.equal(mergedRes.translations.size, 0);
    assert.ok(
      mergedRes.invalidItems.some((x) => x.idx === 0 && x.reason === 'CROSS_ITEM_URL_MERGED'),
    );
    assert.ok(
      mergedRes.invalidItems.some((x) => x.idx === 1 && x.reason === 'TARGET_LANG_MISSING_HAN'),
    );

    // 4. runDirectTranslateBatch auto-splits corrupted batch down to single items and succeeds cleanly
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-split-'));
    const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
    const capabilities = new Map<
      string,
      (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>
    >();
    const observedBatchSizes: number[] = [];
    let lastPrompt = '';

    const mockHost = {
      pluginId: 'ai-studio-workbench',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: () => {},
      storage: { openSqlite: () => db },
      events: { emit: () => {} },
      http: { registerRoute: () => {} },
      execution: { setParticipant: () => {} },
      capabilities: {
        register: (
          id: string,
          handler: (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>,
        ) => {
          capabilities.set(id, handler);
        },
        list: () => [],
        invoke: async () => {
          throw Error('NOT_USED');
        },
      },
      profiles: {
        list: async () => [
          {
            id: 'p8',
            displayName: '8',
            alias: '8',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: false,
            supportsTabWorkers: true,
            account: { state: 'unknown', id: null, name: null, identityType: null },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 1,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
        releaseReservation: () => {},
      },
      browser: {
        withSession: async () => {
          throw Error('not used');
        },
        listTabs: async () => [],
        closeTab: async () => true,
      },
      services: {
        registerDriver: () => {},
        unregisterDriver: () => {},
        getReadyProfileIds: async () => ['p8'],
        reportStatus: () => {},
      },
      workers: {
        isSupported: () => true,
        ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => ({
          profileId: opts.profileId,
          tabId: 888,
          windowId: 1,
          url: 'https://aistudio.google.com/prompts/new_chat',
          title: 'AI Studio',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: true,
          created: false,
          call: async <T>(method: string, params?: unknown): Promise<T> => {
            if (method === 'submitPrompt') {
              lastPrompt = String((params as { prompt?: unknown })?.prompt ?? '');
              const marker = '待翻译数组：\n';
              const pos = lastPrompt.indexOf(marker);
              const parsedItems = JSON.parse(lastPrompt.slice(pos + marker.length)) as Array<{
                idx: number;
                text: string;
              }>;
              observedBatchSizes.push(parsedItems.length);
              return { ok: true, previousTurnCount: 0, submittedAtMs: Date.now() } as T;
            }
            if (method === 'pollResponse') {
              const marker = '待翻译数组：\n';
              const pos = lastPrompt.indexOf(marker);
              const parsedItems = JSON.parse(lastPrompt.slice(pos + marker.length)) as Array<{
                idx: number;
                text: string;
              }>;
              // Corrupt batches of size >= 3 with duplicate idx; succeed on smaller sub-batches with raw newline control char!
              const responseText =
                parsedItems.length >= 3
                  ? JSON.stringify([
                      { idx: parsedItems[0]?.idx ?? 0, translated: '中文重复' },
                      { idx: parsedItems[0]?.idx ?? 0, translated: '中文重复2' },
                    ])
                  : `[${parsedItems
                      .map(
                        (it) =>
                          `{"idx":${it.idx},"translated":"中文译文${it.idx}\n保留链接 ${it.text.match(/https?:\/\/\S+/)?.[0] ?? ''}"}`,
                      )
                      .join(',')}]`;
              return {
                generating: false,
                hasTurn: true,
                responseText,
                errorText: '',
                rendered: true,
                hasTurnActions: true,
                stopActive: false,
                visibilityState: 'visible',
              } as T;
            }
            return { ok: true } as T;
          },
          close: async () => true,
        }),
      },
    } as unknown as PluginHostSdk;

    try {
      await aiStudioPlugin.activate(mockHost);
      const handler = capabilities.get('ai-studio-workbench:translate-batch');
      assert.ok(handler);
      const res = (await handler(
        {
          texts: [
            'မင်္ဂလာပါ 0 https://youtu.be/u0',
            'မင်္ဂလာပါ 1 https://youtu.be/u1',
            'မင်္ဂလာပါ 2 https://youtu.be/u2',
            'မင်္ဂလာပါ 3 https://youtu.be/u3',
          ],
          targetLang: 'zh-CN',
          context: 'post',
        },
        { signal: new AbortController().signal },
      )) as { status: string; results: Array<{ status: string; translatedText: string }> };
      assert.equal(res.status, 'OK');
      assert.equal(res.results.length, 4);
      assert.deepEqual(
        observedBatchSizes,
        [4, 2, 2],
        'batch of 4 must split into 2+2 after duplicate idx',
      );
      for (let i = 0; i < 4; i += 1) {
        assert.equal(res.results[i]?.status, 'OK');
        assert.ok(
          res.results[i]?.translatedText.includes(`中文译文${i}\n保留链接 https://youtu.be/u${i}`),
        );
      }
      await aiStudioPlugin.deactivate?.();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

registerTest(
  'ai-studio-workbench: R2 defaults (gemini-3.8-flash + Low), adaptive thinking fallback matrix (DOM & CDP), MutationObserver waitFor, and 12000 Burmese audio budget',
  async () => {
    // 1. Default settings: gemini-3.8-flash + Low
    const defaultSettings = SharedStudioSettingsSchema.parse({});
    assert.equal(defaultSettings.studioModelId, 'gemini-3.8-flash');
    assert.equal(defaultSettings.thinkingLevel, 'Low');

    // 2. Preference matrix checks in both DOM & driver resolvers
    for (const resolver of [resolveDomAdaptiveThinkingLevel, resolveDriverAdaptiveThinkingLevel]) {
      assert.deepEqual(resolver('Minimal', ['Low', 'Medium', 'High']), {
        selected: 'Low',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('Minimal', ['Medium', 'High']), {
        selected: 'Medium',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('Low', ['Minimal', 'Medium', 'High']), {
        selected: 'Minimal',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('Medium', ['Low', 'High', 'Minimal']), {
        selected: 'Low',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('Medium', ['High', 'Minimal']), {
        selected: 'High',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('High', ['Medium', 'Low', 'Minimal']), {
        selected: 'Medium',
        fallbackUsed: true,
      });
      assert.deepEqual(resolver('Low', ['Low', 'Medium', 'High']), {
        selected: 'Low',
        fallbackUsed: false,
      });
    }

    // 3. _studio-dom.ts waitFor uses MutationObserver + AbortSignal, and ensureThinkingAndSearch falls back cleanly + skips missing combobox
    const win = new Window({ url: 'https://aistudio.google.com/prompts/new_chat' });
    const savedGlobals = new Map<string, unknown>();
    const setGlobal = (key: string, val: unknown): void => {
      savedGlobals.set(key, Reflect.get(globalThis, key));
      Reflect.set(globalThis, key, val);
    };
    setGlobal('window', win);
    setGlobal('document', win.document);
    setGlobal('Element', win.Element);
    setGlobal('Node', win.Node);
    setGlobal('HTMLElement', win.HTMLElement);
    setGlobal('HTMLInputElement', win.HTMLInputElement);
    setGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement);
    setGlobal('HTMLButtonElement', win.HTMLButtonElement);
    setGlobal('MutationObserver', win.MutationObserver);

    try {
      // 3a. MutationObserver resolves immediately when node is inserted
      win.document.body.innerHTML = '<div id="stage"></div>';
      setTimeout(() => {
        const marker = win.document.createElement('span');
        marker.id = 'obs-hit';
        win.document.body.appendChild(marker);
      }, 15);
      const t0 = Date.now();
      const found = await waitForDom(2_000, 'missing', () =>
        win.document.getElementById('obs-hit'),
      );
      assert.equal(found.id, 'obs-hit');
      assert.ok(Date.now() - t0 < 500);

      // 3b. AbortSignal aborts waitFor cleanly
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(), 15);
      await assert.rejects(
        () =>
          waitForDom(
            2_000,
            'never',
            () => win.document.getElementById('not-there'),
            abortCtrl.signal,
          ),
        (err: unknown) =>
          err instanceof Error && 'code' in err && (err as { code?: string }).code === 'ABORTED',
      );

      // 3c. ensureThinkingAndSearch: requested 'Minimal' absent -> falls back to 'Low' from ['Low', 'Medium', 'High']
      win.document.body.innerHTML = `
        <div aria-label="Account: demo.studio@gmail.com"></div>
        <button class="model-selector-card" type="button">
          <span data-test-id="model-name">gemini-3.8-flash</span>
        </button>
        <button role="combobox" aria-label="Thinking Level">Medium</button>
        <button role="switch" aria-label="Grounding with Google Search" aria-checked="false"></button>
        <div id="listbox"></div>
      `;
      const combo = win.document.querySelector("[role='combobox'][aria-label='Thinking Level']");
      const listbox = win.document.getElementById('listbox');
      combo?.addEventListener('click', () => {
        if (!listbox) return;
        listbox.innerHTML = `
          <div role="option">Low</div>
          <div role="option">Medium</div>
          <div role="option">High</div>
        `;
        for (const opt of Array.from(listbox.querySelectorAll("[role='option']"))) {
          opt.addEventListener('click', () => {
            if (combo) combo.textContent = opt.textContent;
          });
        }
      });
      const domFallbackRes = await ensureThinkingAndSearch('Minimal');
      assert.equal(domFallbackRes.actualThinkingLevel, 'Low');
      assert.equal(domFallbackRes.thinkingFallbackUsed, true);
      assert.equal(domFallbackRes.skippedNoCombobox, false);
      assert.equal(combo?.textContent, 'Low');

      // 3d. ensureThinkingAndSearch: no Thinking Level combobox -> skips cleanly
      win.document.body.innerHTML = `
        <div aria-label="Account: demo.studio@gmail.com"></div>
        <button class="model-selector-card" type="button">
          <span data-test-id="model-name">gemini-2.0-flash</span>
        </button>
        <button role="switch" aria-label="Grounding with Google Search" aria-checked="false"></button>
      `;
      const domAbsentRes = await ensureThinkingAndSearch('Minimal');
      assert.equal(domAbsentRes.skippedNoCombobox, true);
      assert.equal(domAbsentRes.actualThinkingLevel, null);
      assert.equal(domAbsentRes.thinkingFallbackUsed, false);

      // 4. CDP path ensureThinkingAndDisableSearchInPage fallback + absent skip
      const clickedOptions: string[] = [];
      let cdpComboText = 'Medium';
      let cdpHasCombo = true;
      const mockCdpSession = {
        guard: () => {},
        page: {
          url: () => 'https://aistudio.google.com/prompts/new_chat',
          waitForTimeout: async () => {},
          evaluate: async <T>(fn: (...args: never[]) => T, arg?: unknown): Promise<T> => {
            const src = fn.toString();
            if (src.includes("querySelector('button.model-selector-card')")) {
              return true as T;
            }
            if (
              src.includes("aria-label='Thinking Level'") &&
              src.includes('panel-ready-no-thinking')
            ) {
              if (!cdpHasCombo) return 'panel-ready-no-thinking' as T;
              const req = String(arg ?? '');
              if (cdpComboText.toLowerCase().includes(req.toLowerCase())) return 'done' as T;
              return 'opened' as T;
            }
            if (src.includes("[role='option']") && !src.includes('hit.click')) {
              return ['Low', 'Medium', 'High'] as T;
            }
            if (src.includes('hit.click()')) {
              const target = String(arg ?? '');
              clickedOptions.push(target);
              cdpComboText = target;
              return true as T;
            }
            if (src.includes("aria-label='Thinking Level'") && src.includes('text.replace')) {
              return cdpComboText.toLowerCase().includes(String(arg ?? '').toLowerCase()) as T;
            }
            if (src.includes("aria-label='Grounding with Google Search'")) {
              return 'already-off' as T;
            }
            return true as T;
          },
        },
      } as unknown as PluginBrowserSessionHandle;

      const cdpFallbackRes = await ensureThinkingAndDisableSearchInPage(mockCdpSession, 'Minimal');
      assert.equal(cdpFallbackRes.actualThinkingLevel, 'Low');
      assert.equal(cdpFallbackRes.thinkingFallbackUsed, true);
      assert.deepEqual(clickedOptions, ['Low']);

      cdpHasCombo = false;
      const cdpAbsentRes = await ensureThinkingAndDisableSearchInPage(mockCdpSession, 'Minimal');
      assert.equal(cdpAbsentRes.skippedNoCombobox, true);
      assert.equal(cdpAbsentRes.actualThinkingLevel, null);
    } finally {
      for (const [k, v] of savedGlobals.entries()) {
        if (v === undefined) Reflect.deleteProperty(globalThis, k);
        else Reflect.set(globalThis, k, v);
      }
      await win.happyDOM.close();
    }

    // 5. Burmese-dominant audio budget (12,000) vs default audio budget (5,800)
    assert.equal(CONTEXT_INPUT_CHAR_BUDGETS.audio, 5_800);
    assert.equal(BURMESE_AUDIO_INPUT_CHAR_BUDGET, 12_000);
    const burmeseTranscript = 'မင်္ဂလာပါ။ '.repeat(850); // ~9,350 chars, >= 50% Myanmar
    assert.ok(burmeseTranscript.length > 8_000 && burmeseTranscript.length < 12_000);
    assert.ok(countMyanmarChars(burmeseTranscript) > 0);
    assert.equal(isBurmeseDominantText(burmeseTranscript), true);
    assert.equal(resolveContextInputCharBudget('audio', burmeseTranscript), 12_000);
    assert.equal(resolveContextInputCharBudget('audio', 'Hello world '.repeat(600)), 5_800);

    const burmesePlan = segmentTextSafely({ text: burmeseTranscript, field: 'audio' });
    assert.equal(burmesePlan.maxChars, 12_000);
    assert.equal(burmesePlan.segments.length, 1);

    const englishAudioPlan = segmentTextSafely({ text: 'a'.repeat(7_000), field: 'audio' });
    assert.equal(englishAudioPlan.maxChars, 5_800);
    assert.equal(englishAudioPlan.segments.length, 2);

    // 6. runDirectTranslateBatch sends 9,350-char Burmese audio transcript in a SINGLE turn
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bw-ais-burmese-'));
    const db = createTestPluginSqlite(path.join(dir, 'plugin.sqlite'));
    let submitCalls = 0;
    const hostLogs: Array<{ level: string; event: string; payload?: unknown }> = [];
    const mockHost = {
      pluginId: 'ai-studio-workbench',
      pluginVersion: '1.1.0',
      signal: new AbortController().signal,
      log: (level: string, event: string, payload?: unknown) => {
        hostLogs.push({ level, event, payload });
      },
      storage: { openSqlite: () => db },
      events: { emit: () => {} },
      http: { registerRoute: () => {} },
      execution: { setParticipant: () => {} },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      profiles: {
        list: async () => [
          {
            id: 'p-my',
            displayName: 'MY',
            alias: 'MY',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: false,
            supportsTabWorkers: true,
            account: { state: 'unknown', id: null, name: null, identityType: null },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 1,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
        releaseReservation: () => {},
      },
      browser: {
        withSession: async () => {},
        listTabs: async () => [],
        closeTab: async () => true,
      },
      services: {
        registerDriver: () => {},
        unregisterDriver: () => {},
        getReadyProfileIds: async () => ['p-my'],
        reportStatus: () => {},
      },
      workers: {
        isSupported: () => true,
        ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => ({
          profileId: opts.profileId,
          tabId: 501,
          windowId: 1,
          url: 'https://aistudio.google.com/prompts/new_chat',
          title: 'AI Studio',
          workerKey: opts.workerKey,
          workerVersion: '1.3.3',
          reused: true,
          created: false,
          call: async <T>(method: string): Promise<T> => {
            if (method === 'submitPrompt') {
              submitCalls += 1;
              return {
                ok: true,
                previousTurnCount: 0,
                submittedAtMs: Date.now(),
                actualThinkingLevel: 'Low',
                thinkingFallbackUsed: true,
              } as T;
            }
            if (method === 'pollResponse') {
              return {
                generating: false,
                hasTurn: true,
                responseText: JSON.stringify([{ idx: 0, translated: '缅语长音频中文译文' }]),
                errorText: '',
                rendered: true,
                hasTurnActions: true,
                stopActive: false,
                visibilityState: 'visible',
              } as T;
            }
            return { ok: true } as T;
          },
          close: async () => true,
        }),
      },
    } as unknown as PluginHostSdk;

    try {
      const store = new AiStudioStore(db);
      assert.equal(store.getSettings().thinkingLevel, 'Low');
      const runner = new AiStudioJobRunner(mockHost, store);
      const trRes = await runner.runDirectTranslateBatch({
        texts: [burmeseTranscript],
        targetLang: 'zh-CN',
        context: 'audio',
        profileIds: [],
      });
      assert.equal(trRes.status, 'OK');
      assert.equal(trRes.modelId, 'gemini-3.8-flash');
      assert.equal(trRes.actualThinkingLevel, 'Low');
      assert.equal(trRes.thinkingFallbackUsed, true);
      assert.equal(submitCalls, 1, 'Burmese 9.3k audio transcript must fit in 1 Studio turn');
      assert.equal(trRes.results[0]?.translatedText, '缅语长音频中文译文');
      assert.ok(
        hostLogs.some((l) => l.event === 'AI_STUDIO_THINKING_FALLBACK'),
        'TabWorker adaptive fallback must log AI_STUDIO_THINKING_FALLBACK telemetry',
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
