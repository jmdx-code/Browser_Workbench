import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import {
  UnifiedPostRecordSchema,
  type PluginGoogleSheetsFacade,
  type PluginHostSdk,
  type PluginSqliteDatabase,
  type UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import {
  isConfirmedUnauthorizedError,
  parseConfirmedRateLimitError,
} from '../plugins/post-exporter/server/library-write-helpers.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import {
  PostLibraryWriteService,
  type Stage2ACandidateFetchHook,
  type Stage2AEnrichHook,
} from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';

function wrapSqlite(raw: DatabaseSync): PluginSqliteDatabase {
  return {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: readonly unknown[]) => stmt.run(...(params as never[])),
        get: (...params: readonly unknown[]) => stmt.get(...(params as never[])),
        all: (...params: readonly unknown[]) => stmt.all(...(params as never[])),
      };
    },
    close: () => raw.close(),
  };
}

function colLettersToIndex(letters: string): number {
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    n = n * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
  }
  return n - 1;
}

function parseA1Range(a1: string): {
  readonly sheetName: string;
  readonly c1: number;
  readonly r1: number;
  readonly c2: number;
  readonly r2: number | null;
} | null {
  const bang = a1.indexOf('!');
  const sheetName = (bang >= 0 ? a1.slice(0, bang) : '')
    .replace(/^'(.*)'$/, '$1')
    .replace(/''/g, "'");
  const part = bang >= 0 ? a1.slice(bang + 1) : a1;
  const rowOnly = /^(\d+):(\d+)$/.exec(part);
  if (rowOnly?.[1] && rowOnly[2]) {
    return {
      sheetName,
      c1: 0,
      r1: Number.parseInt(rowOnly[1], 10),
      c2: 25,
      r2: Number.parseInt(rowOnly[2], 10),
    };
  }
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?$/i.exec(part);
  if (!m?.[1] || !m[2]) return null;
  const c1 = colLettersToIndex(m[1]);
  const r1 = Number.parseInt(m[2], 10);
  const c2 = m[3] ? colLettersToIndex(m[3]) : c1;
  const r2 = m[4] ? Number.parseInt(m[4], 10) : m[3] ? null : r1;
  return { sheetName, c1, r1, c2, r2 };
}

function readA1FromMatrix(
  matrix: readonly (readonly string[])[],
  a1: string,
  majorDimension: 'ROWS' | 'COLUMNS',
): string[][] {
  const parsed = parseA1Range(a1);
  if (!parsed) return [];
  const r2 = parsed.r2 ?? Math.max(matrix.length, parsed.r1);
  if (majorDimension === 'COLUMNS') {
    const cols: string[][] = [];
    for (let c = parsed.c1; c <= parsed.c2; c += 1) {
      const colVals: string[] = [];
      for (let r = parsed.r1; r <= r2; r += 1) {
        colVals.push(matrix[r - 1]?.[c] ?? '');
      }
      cols.push(colVals);
    }
    return cols;
  }
  const rows: string[][] = [];
  for (let r = parsed.r1; r <= r2; r += 1) {
    const rowVals: string[] = [];
    for (let c = parsed.c1; c <= parsed.c2; c += 1) {
      rowVals.push(matrix[r - 1]?.[c] ?? '');
    }
    rows.push(rowVals);
  }
  return rows;
}

const SUBSHEET_HEADERS = [
  '贴文ID',
  '贴文链接',
  '贴文时间',
  '贴文类型',
  '点赞量',
  '评论量',
  '播放量',
  '贴文正文',
  '贴文信息翻译',
  '贴文音频文本翻译',
  '贴文音频文本',
];

interface SheetRecord {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly title: string;
  rows: string[][];
}

interface HttpWriteLogEntry {
  readonly kind: 'batchUpdate' | 'append';
  readonly spreadsheetId: string;
  readonly url: string;
  readonly attemptIndex: number;
}

type WriteInterceptResult =
  | { readonly action: 'pass' }
  | {
      readonly action: 'commit_and_throw';
      readonly afterCommit?: () => void;
      readonly error?: Error;
    }
  | {
      readonly action: 'commit_and_body_error';
      readonly afterCommit?: () => void;
      readonly error?: Error;
    }
  | {
      readonly action: 'http_status';
      readonly status: number;
      readonly retryAfter?: string;
      readonly body?: string;
    }
  | { readonly action: 'after_commit'; readonly fn: () => void };

function createRealRestClientRig(params: {
  readonly masterId: string;
  readonly masterGid: number;
  readonly masterRows: readonly (readonly string[])[];
  readonly subId: string;
  readonly subGid: number;
  readonly subRows: readonly (readonly string[])[];
  readonly onHttpWrite?: (
    entry: HttpWriteLogEntry,
  ) => WriteInterceptResult | Promise<WriteInterceptResult>;
  readonly initialEmail?: string;
}) {
  const sheets = new Map<string, SheetRecord>();
  const register = (s: SheetRecord) => {
    sheets.set(`${s.spreadsheetId}:${s.title}`, s);
  };
  register({
    spreadsheetId: params.masterId,
    sheetId: params.masterGid,
    title: '目录',
    rows: params.masterRows.map((r) => [...r]),
  });
  register({
    spreadsheetId: params.subId,
    sheetId: params.subGid,
    title: '贴文库',
    rows: params.subRows.map((r) => [...r]),
  });

  const getSheet = (spreadsheetId: string, sheetName: string): SheetRecord => {
    const found = sheets.get(`${spreadsheetId}:${sheetName}`);
    if (!found) throw Error(`MOCK_SHEET_NOT_FOUND: ${spreadsheetId}/${sheetName}`);
    return found;
  };

  let email = params.initialEmail ?? 'sandbox@example.com';
  const invalidateAccessToken = vi.fn(async () => {});
  const httpWrites: HttpWriteLogEntry[] = [];

  const applyBatchUpdateBody = (spreadsheetId: string, bodyText: string): number => {
    const parsed = JSON.parse(bodyText) as {
      data?: { range: string; values: string[][] }[];
    };
    let updatedCells = 0;
    for (const item of parsed.data ?? []) {
      const range = parseA1Range(item.range);
      if (!range) continue;
      const sheet = getSheet(spreadsheetId, range.sheetName);
      const val = item.values[0]?.[0] ?? '';
      while (sheet.rows.length < range.r1) sheet.rows.push([]);
      const row = sheet.rows[range.r1 - 1];
      if (!row) continue;
      while (row.length <= range.c1) row.push('');
      row[range.c1] = val;
      updatedCells += 1;
    }
    return updatedCells;
  };

  const applyAppendBody = (spreadsheetId: string, sheetName: string, bodyText: string): number => {
    const parsed = JSON.parse(bodyText) as { values?: string[][] };
    const sheet = getSheet(spreadsheetId, sheetName);
    const rows = parsed.values ?? [];
    for (const r of rows) {
      sheet.rows.push([...r]);
    }
    return rows.length;
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();
    const pathMatch = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(url.pathname);
    if (!pathMatch?.[1]) {
      return new Response(JSON.stringify({ error: { message: `unexpected url ${urlStr}` } }), {
        status: 404,
      });
    }
    const spreadsheetId = decodeURIComponent(pathMatch[1]);
    const tail = pathMatch[2] ?? '';

    // 1. Metadata GET
    if (method === 'GET' && tail === '') {
      const matchedSheets = [...sheets.values()].filter((s) => s.spreadsheetId === spreadsheetId);
      return new Response(
        JSON.stringify({
          spreadsheetId,
          properties: { title: `Sheet ${spreadsheetId}` },
          sheets: matchedSheets.map((s) => ({
            properties: {
              sheetId: s.sheetId,
              title: s.title,
              gridProperties: {
                rowCount: Math.max(1000, s.rows.length + 200),
                columnCount: 26,
              },
            },
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // 2. values:batchGet GET
    if (method === 'GET' && tail === '/values:batchGet') {
      const ranges = url.searchParams.getAll('ranges');
      const majorDimension =
        url.searchParams.get('majorDimension') === 'COLUMNS' ? 'COLUMNS' : 'ROWS';
      const valueRanges = ranges.map((rawRange) => {
        const parsed = parseA1Range(rawRange);
        const sheet = parsed ? getSheet(spreadsheetId, parsed.sheetName) : null;
        return {
          range: rawRange,
          majorDimension,
          values: sheet ? readA1FromMatrix(sheet.rows, rawRange, majorDimension) : [],
        };
      });
      return new Response(JSON.stringify({ spreadsheetId, valueRanges }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // 3. Single range GET /values/...
    if (method === 'GET' && tail.startsWith('/values/')) {
      const rawRange = decodeURIComponent(tail.slice('/values/'.length));
      const parsed = parseA1Range(rawRange);
      const sheet = parsed ? getSheet(spreadsheetId, parsed.sheetName) : null;
      return new Response(
        JSON.stringify({
          range: rawRange,
          majorDimension: 'ROWS',
          values: sheet ? readA1FromMatrix(sheet.rows, rawRange, 'ROWS') : [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // 4. POST values:batchUpdate
    if (method === 'POST' && tail === '/values:batchUpdate') {
      const entry: HttpWriteLogEntry = {
        kind: 'batchUpdate',
        spreadsheetId,
        url: urlStr,
        attemptIndex: httpWrites.length + 1,
      };
      httpWrites.push(entry);
      const decision = (await params.onHttpWrite?.(entry)) ?? { action: 'pass' };
      if (decision.action === 'http_status') {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (decision.retryAfter !== undefined) headers['retry-after'] = decision.retryAfter;
        return new Response(
          decision.body ?? JSON.stringify({ error: { message: `HTTP ${decision.status}` } }),
          { status: decision.status, headers },
        );
      }
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const updated = applyBatchUpdateBody(spreadsheetId, bodyText);
      if (decision.action === 'commit_and_throw') {
        decision.afterCommit?.();
        throw decision.error ?? new TypeError('socket closed after commit');
      }
      if (decision.action === 'commit_and_body_error') {
        decision.afterCommit?.();
        const err = decision.error ?? new Error('aborted response body stream');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => {
            throw err;
          },
        } as unknown as Response;
      }
      if (decision.action === 'after_commit') {
        decision.fn();
      }
      return new Response(JSON.stringify({ totalUpdatedCells: updated }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // 5. POST /values/...:append
    if (method === 'POST' && tail.startsWith('/values/') && tail.endsWith(':append')) {
      const entry: HttpWriteLogEntry = {
        kind: 'append',
        spreadsheetId,
        url: urlStr,
        attemptIndex: httpWrites.length + 1,
      };
      httpWrites.push(entry);
      const decision = (await params.onHttpWrite?.(entry)) ?? { action: 'pass' };
      if (decision.action === 'http_status') {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (decision.retryAfter !== undefined) headers['retry-after'] = decision.retryAfter;
        return new Response(
          decision.body ?? JSON.stringify({ error: { message: `HTTP ${decision.status}` } }),
          { status: decision.status, headers },
        );
      }
      const encodedRange = tail.slice('/values/'.length, -':append'.length);
      const parsed = parseA1Range(decodeURIComponent(encodedRange));
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const appended = applyAppendBody(spreadsheetId, parsed?.sheetName ?? '贴文库', bodyText);
      if (decision.action === 'commit_and_throw') {
        decision.afterCommit?.();
        throw decision.error ?? new TypeError('socket closed after append');
      }
      if (decision.action === 'commit_and_body_error') {
        decision.afterCommit?.();
        const err = decision.error ?? new Error('aborted append body stream');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => {
            throw err;
          },
        } as unknown as Response;
      }
      if (decision.action === 'after_commit') {
        decision.fn();
      }
      return new Response(JSON.stringify({ updates: { updatedRows: appended } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: { message: `unhandled ${method} ${tail}` } }), {
      status: 500,
    });
  };

  // Instantiate the REAL GoogleSheetsRestClient wired to mockFetch!
  const restClient = new GoogleSheetsRestClient(
    {
      getValidAccessToken: async () => `tok-${email}`,
      invalidateAccessToken,
    },
    mockFetch,
  );

  // Expose via the exact same pass-through shape as plugin-host-runtime.ts!
  const googleSheets: PluginGoogleSheetsFacade = {
    status: async () => ({
      authorized: true,
      authorizedEmail: email,
      lastError: null,
    }),
    parseSpreadsheetId: (raw) => {
      const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
      return m?.[1] ?? raw.trim();
    },
    getSpreadsheetMeta: async (id) => {
      const meta = await restClient.getSpreadsheetMeta(id);
      return {
        spreadsheetId: meta.spreadsheetId,
        title: meta.title,
        sheets: meta.tabs.map((t) => ({
          sheetId: t.sheetId,
          title: t.title,
          rowCount: t.rowCount,
          columnCount: t.columnCount,
        })),
      };
    },
    readSheetValues: (id, name) => restClient.readSheetValues(id, name),
    readHeaderRow: (id, name) => restClient.readHeaderRow(id, name),
    readColumnValues: (id, name, colIdx) => restClient.readColumnValues(id, name, colIdx),
    readRanges: (id, ranges, opts) => restClient.readRanges(id, ranges, opts),
    ensureSheetTab: (id, name) => restClient.ensureSheetTab(id, name),
    createSpreadsheet: (title, sheetName, folderId) =>
      restClient.createSpreadsheet(title, sheetName, folderId),
    batchUpdateCells: (id, name, updates, opts) =>
      restClient.batchUpdateCells(id, name, updates, opts),
    appendRows: (id, name, rows, opts) => restClient.appendRows(id, name, rows, opts),
  };

  const host = {
    googleSheets,
    events: { emit: () => {} },
    log: () => {},
  } as unknown as PluginHostSdk;

  const accountScope = computeAccountScopeHash(email);
  const rawDb = new DatabaseSync(':memory:');
  const db = wrapSqlite(rawDb);
  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
  const sandbox = new Stage2ASandboxGuard('memory-client-control-test', {
    version: 1,
    enabled: true,
    label: 'test',
    allowedAccountScope: accountScope,
    masterSpreadsheetId: params.masterId,
    masterSheetGid: params.masterGid,
    allowedSubSheets: [{ spreadsheetId: params.subId, sheetGid: params.subGid }],
  });

  const makeService = (hooks?: {
    readonly fetchCandidates?: Stage2ACandidateFetchHook;
    readonly enrichPosts?: Stage2AEnrichHook;
    readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
  }) =>
    new PostLibraryWriteService(
      host,
      libraryStore,
      writeStore,
      sandbox,
      syncService,
      metrics,
      undefined,
      {
        nowProvider: () => Date.parse('2026-12-13T10:00:00Z'),
        todayYmdProvider: () => '2026-12-13',
        ...(hooks?.fetchCandidates ? { fetchCandidates: hooks.fetchCandidates } : {}),
        ...(hooks?.enrichPosts ? { enrichPosts: hooks.enrichPosts } : {}),
        ...(hooks?.rateLimitBackoffMs ? { rateLimitBackoffMs: hooks.rateLimitBackoffMs } : {}),
      },
    );

  const bootstrapPage = async () => {
    const dir = await syncService.connectAndOptionallySyncDirectory({
      accountScope,
      spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${params.masterId}/edit#gid=${params.masterGid}`,
      name: '测试副本目录',
      syncNow: true,
    });
    const pages = libraryStore.listPages({ accountScope, directoryId: dir.id });
    const page = pages[0];
    if (!page) throw Error('expected page');
    await syncService.syncPageSubSheet(accountScope, page.id);
    return { dir, page };
  };

  return {
    accountScope,
    host,
    libraryStore,
    writeStore,
    syncService,
    sandbox,
    metrics,
    httpWrites,
    invalidateAccessToken,
    getMasterSheet: () => getSheet(params.masterId, '目录'),
    getSubSheet: () => getSheet(params.subId, '贴文库'),
    setEmail: (next: string) => {
      email = next;
    },
    makeService,
    bootstrapPage,
    cleanup: () => {
      db.close();
    },
  };
}

function makeMasterRows(subId: string, pageName: string, handle: string, postCount: string) {
  return [
    ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
    [
      `https://www.youtube.com/@${handle}`,
      pageName,
      `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
      '2026-12-01',
      postCount,
    ],
  ];
}

function makeCandidate(id: string, views: number): UnifiedPostRecord {
  return UnifiedPostRecordSchema.parse({
    platform: 'youtube',
    postId: id,
    postUrl: `https://www.youtube.com/watch?v=${id.replace(/^#/, '')}`,
    publishedAtIso: '2026-12-12T10:00:00Z',
    publishedAtEpochMs: Date.parse('2026-12-12T10:00:00Z'),
    postType: '视频',
    originType: '原创贴',
    editedStatus: '未改贴',
    likesCount: 50,
    commentsCount: 5,
    sharesCount: 0,
    viewsCount: views,
    contentText: `orig ${id}`,
    contentTextTranslated: `中文 ${id}`,
    sourceType: 'profile',
    capturedAtMs: Date.parse('2026-12-13T10:00:00Z'),
  });
}

describe('Stage 2A Patch 3 — Real REST Client Single-Attempt, Full-Sheet Update ID Guard, and Resume Control', () => {
  it('A1: real GoogleSheetsRestClient sends strictly 1 HTTP write on sub-sheet lost-ACK and preserves manual edit 999999', async () => {
    const masterId = 'SANDBOX_M_A1';
    const subId = 'SANDBOX_S_A1';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 A1', 'a1', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId) {
          return {
            action: 'commit_and_throw',
            afterCommit: () => {
              const row = rig.getSubSheet().rows[1];
              if (row) row[6] = '999999';
            },
          };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      const subWrites = rig.httpWrites.filter((w) => w.spreadsheetId === subId);
      const masterWrites = rig.httpWrites.filter((w) => w.spreadsheetId === masterId);
      expect(subWrites.length).toBe(1);
      expect(masterWrites.length).toBe(0);
      expect(rig.getSubSheet().rows[1]?.[6]).toBe('999999');
      expect(done.status).toBe('pending_review');
      expect(done.telemetry.sheetsWriteCount).toBe(1);
      expect(done.telemetry.waitingReason).toBeTruthy();

      const rec = await service.reconcileBatch(rig.accountScope, done.id);
      expect(rig.httpWrites.length).toBe(1);
      expect(rec.conflictCount).toBeGreaterThanOrEqual(1);
      expect(rig.getSubSheet().rows[1]?.[6]).toBe('999999');
    } finally {
      rig.cleanup();
    }
  });

  it('A2: real GoogleSheetsRestClient sub-sheet lost-ACK WITHOUT manual edit converges via read-only reconcile with 0 extra writes', async () => {
    const masterId = 'SANDBOX_M_A2';
    const subId = 'SANDBOX_S_A2';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 A2', 'a2', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId) {
          return { action: 'commit_and_throw' };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(1);
      expect(done.status).toBe('pending_review');
      expect(rig.getSubSheet().rows[1]?.[6]).toBe('5210');

      const rec = await service.reconcileBatch(rig.accountScope, done.id);
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(1);
      expect(rec.settledCount).toBe(1);
      expect(rec.remainingPendingCount).toBe(0);
      expect(rec.batch.subsheetStatus).toBe('confirmed');

      const finished = await service.retryMasterOnly(rig.accountScope, done.id);
      expect(finished.status).toBe('completed');
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(1);
    } finally {
      rig.cleanup();
    }
  });

  it('A3: real GoogleSheetsRestClient response body read failure (resp.text throws) sends strictly 1 HTTP write and preserves manual edit 999999', async () => {
    const masterId = 'SANDBOX_M_A3';
    const subId = 'SANDBOX_S_A3';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 A3', 'a3', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId) {
          return {
            action: 'commit_and_body_error',
            afterCommit: () => {
              const row = rig.getSubSheet().rows[1];
              if (row) row[6] = '999999';
            },
          };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(1);
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(0);
      expect(rig.getSubSheet().rows[1]?.[6]).toBe('999999');
      expect(done.status).toBe('pending_review');
    } finally {
      rig.cleanup();
    }
  });

  it('A4: real GoogleSheetsRestClient master lost-ACK sends strictly 1 master HTTP write and preserves manual edit 999999', async () => {
    const masterId = 'SANDBOX_M_A4';
    const subId = 'SANDBOX_S_A4';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 A4', 'a4', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === masterId) {
          return {
            action: 'commit_and_throw',
            afterCommit: () => {
              const row = rig.getMasterSheet().rows[1];
              if (row) row[4] = '999999';
            },
          };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(1);
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(1);
      expect(rig.getSubSheet().rows[1]?.[6]).toBe('5210');
      expect(rig.getMasterSheet().rows[1]?.[4]).toBe('999999');
      expect(done.status).toBe('pending_review');
      expect(done.subsheetStatus).toBe('confirmed');
      expect(done.masterStatus).toBe('pending_review');
    } finally {
      rig.cleanup();
    }
  });

  it('A5 & A6: HTTP 429 delegates backoff to upper layer (re-verifies before resend) and blocks resend if Google account switches mid-wait', async () => {
    // Part 1: 429 then unchanged account/sheet -> upper layer re-verifies and succeeds on 2nd HTTP send
    const masterId1 = 'SANDBOX_M_A5';
    const subId1 = 'SANDBOX_S_A5';
    let subAttempts1 = 0;
    const rig1 = createRealRestClientRig({
      masterId: masterId1,
      masterGid: 0,
      masterRows: makeMasterRows(subId1, '测试专页 A5', 'a5', '1'),
      subId: subId1,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId1) {
          subAttempts1 += 1;
          if (subAttempts1 === 1) {
            return { action: 'http_status', status: 429, retryAfter: '0' };
          }
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig1.bootstrapPage();
      const service = rig1.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
        rateLimitBackoffMs: () => 5,
      });
      const preview = await service.previewSinglePageUpdate({
        accountScope: rig1.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig1.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });
      expect(rig1.httpWrites.filter((w) => w.spreadsheetId === subId1).length).toBe(2);
      expect(done.status).toBe('completed');
      expect(done.telemetry.backoffRetryCount).toBeGreaterThanOrEqual(1);
      expect(done.telemetry.sheetsWriteCount).toBe(3);
      expect(rig1.getSubSheet().rows[1]?.[6]).toBe('5210');
    } finally {
      rig1.cleanup();
    }

    // Part 2: 429 + Google account switches DURING backoff wait -> 0 writes under switched account!
    const masterId2 = 'SANDBOX_M_A6';
    const subId2 = 'SANDBOX_S_A6';
    const rig2 = createRealRestClientRig({
      masterId: masterId2,
      masterGid: 0,
      masterRows: makeMasterRows(subId2, '测试专页 A6', 'a6', '1'),
      subId: subId2,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId2) {
          return { action: 'http_status', status: 429, retryAfter: '0' };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig2.bootstrapPage();
      const service = rig2.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
        rateLimitBackoffMs: () => {
          // Account switches right during the 429 wait!
          rig2.setEmail('switched-other-account@example.com');
          return 5;
        },
      });
      const preview = await service.previewSinglePageUpdate({
        accountScope: rig2.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig2.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      expect(rig2.httpWrites.filter((w) => w.spreadsheetId === subId2).length).toBe(1);
      expect(rig2.httpWrites.filter((w) => w.spreadsheetId === masterId2).length).toBe(0);
      expect(rig2.getSubSheet().rows[1]?.[6]).toBe('100');
      expect(done.status).toBe('pending_review');
      expect(done.lastError).toMatch(/SANDBOX_ACCOUNT_MISMATCH|授权账号/);
    } finally {
      rig2.cleanup();
    }
  });

  it('A7: HTTP 401 unauthorized sends strictly 1 HTTP write (0 silent token-refresh retries)', async () => {
    const masterId = 'SANDBOX_M_A7';
    const subId = 'SANDBOX_S_A7';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 A7', 'a7', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId) {
          return { action: 'http_status', status: 401 };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(1);
      expect(rig.invalidateAccessToken).not.toHaveBeenCalled();
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(0);
      expect(done.status).toBe('pending_review');
      const intents = rig.writeStore.listBatchIntents(rig.accountScope, done.id);
      expect(intents[0]?.status).toBe('planned');
      expect(intents[0]?.httpRequestsUsed).toBe(1);
    } finally {
      rig.cleanup();
    }
  });

  it('B1: update pre-check blocks full-sheet duplicate IDs added between chunks on BOTH initial submit and resume', async () => {
    const buildRows = (count: number) => [
      SUBSHEET_HEADERS,
      ...Array.from({ length: count }, (_, i) => [
        `#U${String(i).padStart(2, '0')}`,
        `https://www.youtube.com/watch?v=U${String(i).padStart(2, '0')}`,
        '2026-12-12',
        'video',
        '50',
        '5',
        '100',
        `orig ${i}`,
        `中文 ${i}`,
        '',
        '',
      ]),
    ];

    // Part 1: Initial submit multi-chunk update (105 rows -> chunk 0 = 100 cells, chunk 1 = 5 cells)
    // External duplicate #U104 appended after chunk 0 -> chunk 1 blocked pre-write!
    const masterId1 = 'SANDBOX_M_B1A';
    const subId1 = 'SANDBOX_S_B1A';
    let subCalls1 = 0;
    const rig1 = createRealRestClientRig({
      masterId: masterId1,
      masterGid: 0,
      masterRows: makeMasterRows(subId1, '测试专页 B1A', 'b1a', '105'),
      subId: subId1,
      subGid: 0,
      subRows: buildRows(105),
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId1) {
          subCalls1 += 1;
          if (subCalls1 === 1) {
            return {
              action: 'after_commit',
              fn: () => {
                rig1
                  .getSubSheet()
                  .rows.push([
                    '#U104',
                    'https://www.youtube.com/watch?v=U104',
                    '2026-12-12',
                    'video',
                    '50',
                    '5',
                    '999999',
                    'external dup',
                    '外部重复',
                    '',
                    '',
                  ]);
              },
            };
          }
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig1.bootstrapPage();
      const candidates = Array.from({ length: 105 }, (_, i) =>
        makeCandidate(`#U${String(i).padStart(2, '0')}`, 5000 + i),
      );
      const service = rig1.makeService({
        fetchCandidates: async () => candidates,
        enrichPosts: async ({ posts }) => [...posts],
      });
      const preview = await service.previewSinglePageUpdate({
        accountScope: rig1.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics', maxCount: 250 },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig1.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics', maxCount: 250 },
      });
      const u104Views = rig1
        .getSubSheet()
        .rows.filter((r) => r[0] === '#U104')
        .map((r) => r[6]);
      expect(u104Views).toEqual(['100', '999999']);
      expect(rig1.httpWrites.filter((w) => w.spreadsheetId === masterId1).length).toBe(0);
      expect(done.status).toBe('pending_review');
      expect(done.lastError).toMatch(/106.*107|重复/);
    } finally {
      rig1.cleanup();
    }

    // Part 2: Resume multi-chunk update (205 rows -> 3 chunks: 100 + 100 + 5)
    // Pause after chunk 0, then external duplicate #U204 appended after resumed chunk 1 -> chunk 2 blocked!
    const masterId2 = 'SANDBOX_M_B1B';
    const subId2 = 'SANDBOX_S_B1B';
    let subCalls2 = 0;
    let serviceRef2: PostLibraryWriteService | null = null;
    const rig2 = createRealRestClientRig({
      masterId: masterId2,
      masterGid: 0,
      masterRows: makeMasterRows(subId2, '测试专页 B1B', 'b1b', '205'),
      subId: subId2,
      subGid: 0,
      subRows: buildRows(205),
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId2) {
          subCalls2 += 1;
          if (subCalls2 === 1) {
            return {
              action: 'after_commit',
              fn: () => {
                const running = rig2.writeStore
                  .listBatches(rig2.accountScope)
                  .find((b) => b.status === 'running');
                if (running) serviceRef2?.pauseBatch(rig2.accountScope, running.id);
              },
            };
          }
          if (subCalls2 === 2) {
            return {
              action: 'after_commit',
              fn: () => {
                rig2
                  .getSubSheet()
                  .rows.push([
                    '#U204',
                    'https://www.youtube.com/watch?v=U204',
                    '2026-12-12',
                    'video',
                    '50',
                    '5',
                    '999999',
                    'external dup on resume',
                    '续跑外部重复',
                    '',
                    '',
                  ]);
              },
            };
          }
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig2.bootstrapPage();
      const candidates = Array.from({ length: 205 }, (_, i) =>
        makeCandidate(`#U${String(i).padStart(2, '0')}`, 5000 + i),
      );
      const service = rig2.makeService({
        fetchCandidates: async () => candidates,
        enrichPosts: async ({ posts }) => [...posts],
      });
      serviceRef2 = service;
      const preview = await service.previewSinglePageUpdate({
        accountScope: rig2.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics', maxCount: 250 },
      });
      const paused = await service.executeSinglePageUpdate({
        accountScope: rig2.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics', maxCount: 250 },
      });
      expect(paused.status).toBe('paused');

      const resumed = await service.resumeRemainingChunks({
        accountScope: rig2.accountScope,
        batchId: paused.id,
        confirmResume: true,
      });
      const u204Views = rig2
        .getSubSheet()
        .rows.filter((r) => r[0] === '#U204')
        .map((r) => r[6]);
      expect(u204Views).toEqual(['100', '999999']);
      expect(rig2.httpWrites.filter((w) => w.spreadsheetId === masterId2).length).toBe(0);
      expect(resumed.status).toBe('pending_review');
    } finally {
      rig2.cleanup();
    }
  });

  it('B2: duplicate ID added ONLY between write and post-write readback marks conflict, preserves both rows, and skips master write', async () => {
    const masterId = 'SANDBOX_M_B2';
    const subId = 'SANDBOX_S_B2';
    const rig = createRealRestClientRig({
      masterId,
      masterGid: 0,
      masterRows: makeMasterRows(subId, '测试专页 B2', 'b2', '1'),
      subId,
      subGid: 0,
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#P1',
          'https://www.youtube.com/watch?v=P1',
          '2026-12-12',
          'video',
          '50',
          '5',
          '100',
          'orig #P1',
          '中文 #P1',
          '',
          '',
        ],
      ],
      onHttpWrite: (entry) => {
        if (entry.spreadsheetId === subId) {
          return {
            action: 'after_commit',
            fn: () => {
              // Duplicate appears AFTER write committed and BEFORE readback snapshot!
              rig
                .getSubSheet()
                .rows.push([
                  '#P1',
                  'https://www.youtube.com/watch?v=P1',
                  '2026-12-12',
                  'video',
                  '50',
                  '5',
                  '888888',
                  'post-write dup',
                  '写后重复',
                  '',
                  '',
                ]);
            },
          };
        }
        return { action: 'pass' };
      },
    });
    try {
      const { page } = await rig.bootstrapPage();
      const service = rig.makeService({
        fetchCandidates: async () => [makeCandidate('#P1', 5210)],
        enrichPosts: async ({ posts }) => [...posts],
      });

      const preview = await service.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        preparePlan: true,
        options: { duplicatePolicy: 'update_metrics' },
      });
      const done = await service.executeSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: preview.batch.id,
        options: { duplicatePolicy: 'update_metrics' },
      });

      const p1Rows = rig
        .getSubSheet()
        .rows.filter((r) => r[0] === '#P1')
        .map((r) => r[6]);
      expect(p1Rows).toEqual(['5210', '888888']);
      expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(0);
      expect(done.status).toBe('pending_review');
      const intents = rig.writeStore.listBatchIntents(rig.accountScope, done.id);
      expect(intents[0]?.status).toBe('conflict');
      expect(intents[0]?.lastError).toMatch(/重复|2/);
    } finally {
      rig.cleanup();
    }
  });

  it('C1: pauseBatch during resume stops after in-flight chunk and allows explicit follow-up resume; stopBatch stays stopped and blocks old resume', async () => {
    const runControlScenario = async (mode: 'pause' | 'stop') => {
      const masterId = `SANDBOX_M_C1_${mode}`;
      const subId = `SANDBOX_S_C1_${mode}`;
      let appendCount = 0;
      let serviceRef: PostLibraryWriteService | null = null;
      let batchIdRef = '';
      let controlAckStatus = '';

      const rig = createRealRestClientRig({
        masterId,
        masterGid: 0,
        masterRows: makeMasterRows(subId, `测试专页 C1 ${mode}`, `c1_${mode}`, '0'),
        subId,
        subGid: 0,
        subRows: [SUBSHEET_HEADERS],
        onHttpWrite: async (entry) => {
          if (entry.spreadsheetId === subId && entry.kind === 'append') {
            appendCount += 1;
            if (appendCount === 1 && serviceRef) {
              const running = rig.writeStore
                .listBatches(rig.accountScope)
                .find((b) => b.status === 'running');
              if (running) {
                batchIdRef = running.id;
                serviceRef.pauseBatch(rig.accountScope, running.id);
              }
            } else if (appendCount === 2 && serviceRef && batchIdRef) {
              const ack =
                mode === 'pause'
                  ? serviceRef.pauseBatch(rig.accountScope, batchIdRef)
                  : serviceRef.stopBatch(rig.accountScope, batchIdRef);
              controlAckStatus = ack.status;
            }
          }
          return { action: 'pass' };
        },
      });

      try {
        const { page } = await rig.bootstrapPage();
        const candidates = Array.from({ length: 105 }, (_, i) =>
          makeCandidate(`#C${String(i).padStart(3, '0')}`, 100 + i),
        );
        const service = rig.makeService({
          fetchCandidates: async () => candidates,
          enrichPosts: async ({ posts }) => [...posts],
        });
        serviceRef = service;

        const preview = await service.previewSinglePageUpdate({
          accountScope: rig.accountScope,
          pageId: page.id,
          preparePlan: true,
          options: { duplicatePolicy: 'update_metrics', maxCount: 200 },
        });

        const pausedFirst = await service.executeSinglePageUpdate({
          accountScope: rig.accountScope,
          pageId: page.id,
          confirmSandboxTarget: true,
          previewBatchId: preview.batch.id,
          options: { duplicatePolicy: 'update_metrics', maxCount: 200 },
        });
        expect(pausedFirst.status).toBe('paused');
        expect(rig.getSubSheet().rows.length - 1).toBe(50);

        const resumed = await service.resumeRemainingChunks({
          accountScope: rig.accountScope,
          batchId: pausedFirst.id,
          confirmResume: true,
        });

        const intentsAfterControl = rig.writeStore
          .listBatchIntents(rig.accountScope, pausedFirst.id)
          .filter((i) => i.targetKind === 'subsheet_append');

        expect(rig.getSubSheet().rows.length - 1).toBe(100);
        expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(0);
        expect(intentsAfterControl.map((i) => i.status)).toEqual([
          'confirmed',
          'confirmed',
          'planned',
        ]);

        if (mode === 'pause') {
          expect(controlAckStatus).toBe('running');
          expect(resumed.status).toBe('paused');
          // Explicit follow-up resume MUST finish the remaining 5 rows cleanly!
          const completed = await service.resumeRemainingChunks({
            accountScope: rig.accountScope,
            batchId: pausedFirst.id,
            confirmResume: true,
          });
          expect(completed.status).toBe('completed');
          expect(rig.getSubSheet().rows.length - 1).toBe(105);
          const uniqueIds = new Set(
            rig
              .getSubSheet()
              .rows.slice(1)
              .map((r) => r[0]),
          );
          expect(uniqueIds.size).toBe(105);
          expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(1);
        } else {
          expect(controlAckStatus).toBe('stopped');
          expect(resumed.status).toBe('stopped');
          // Stopped batch MUST NEVER be resumed via old entry!
          await expect(
            service.resumeRemainingChunks({
              accountScope: rig.accountScope,
              batchId: pausedFirst.id,
              confirmResume: true,
            }),
          ).rejects.toThrow(/RESUME_BLOCKED_STOPPED/);
          expect(rig.getSubSheet().rows.length - 1).toBe(100);
          expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(0);
        }
      } finally {
        rig.cleanup();
      }
    };

    await runControlScenario('pause');
    await runControlScenario('stop');
  });

  it('D1: error classifiers strictly trust structured HTTP status (or host code when absent) and ignore misleading body text', async () => {
    // 1) Pure classifier unit boundaries
    expect(
      parseConfirmedRateLimitError(
        Object.assign(Error('Google Sheets 限流 (429) (retry-after=7s)'), {
          code: 'GOOGLE_SHEETS_RATE_LIMITED',
          status: 429,
        }),
      ),
    ).toEqual({ retryAfterSec: 7 });
    expect(
      parseConfirmedRateLimitError(
        Object.assign(Error('Upstream rate limit exceeded (429)'), {
          code: 'GOOGLE_SHEETS_API_ERROR',
          status: 502,
        }),
      ),
    ).toBeNull();
    expect(
      parseConfirmedRateLimitError(
        Object.assign(Error('Authorization failed, trace 429'), {
          code: 'GOOGLE_SHEETS_UNAUTHORIZED',
          status: 401,
        }),
      ),
    ).toBeNull();
    expect(parseConfirmedRateLimitError(Error('429 rate limit too many requests'))).toBeNull();
    expect(
      parseConfirmedRateLimitError(
        Object.assign(Error('host rate limited (retry-after=3s)'), {
          code: 'GOOGLE_SHEETS_RATE_LIMITED',
        }),
      ),
    ).toEqual({ retryAfterSec: 3 });
    expect(
      parseConfirmedRateLimitError(
        Object.assign(Error('host rate limited'), {
          code: 'GOOGLE_SHEETS_RATE_LIMITED',
          status: null,
        }),
      ),
    ).toEqual({ retryAfterSec: null });

    expect(
      isConfirmedUnauthorizedError(
        Object.assign(Error('Authorization failed, trace 429'), {
          code: 'GOOGLE_SHEETS_UNAUTHORIZED',
          status: 401,
        }),
      ),
    ).toBe(true);
    expect(
      isConfirmedUnauthorizedError(
        Object.assign(Error('Upstream failed, trace 401'), {
          code: 'GOOGLE_SHEETS_API_ERROR',
          status: 502,
        }),
      ),
    ).toBe(false);
    expect(isConfirmedUnauthorizedError(Error('401 unauthorized'))).toBe(false);
    expect(
      isConfirmedUnauthorizedError(
        Object.assign(Error('host auth expired'), {
          code: 'GOOGLE_SHEETS_UNAUTHORIZED',
        }),
      ),
    ).toBe(true);

    // 2) Real GoogleSheetsRestClient + mock fetch 6-case matrix
    const matrix: readonly [
      number,
      string,
      number,
      number,
      'confirmed' | 'submitted_unknown' | 'planned',
    ][] = [
      [429, 'rate limit', 2, 1, 'confirmed'],
      [503, 'backend unavailable', 1, 0, 'submitted_unknown'],
      [503, 'Upstream rate limit exceeded', 1, 0, 'submitted_unknown'],
      [503, 'Upstream failed, trace 401', 1, 0, 'submitted_unknown'],
      [401, 'Authorization failed', 1, 0, 'planned'],
      [401, 'Authorization failed, trace 429', 1, 0, 'planned'],
    ];

    for (let idx = 0; idx < matrix.length; idx += 1) {
      const item = matrix[idx];
      if (!item) continue;
      const [status, errMessage, expectedSubCalls, expectedMasterCalls, expectedIntentStatus] =
        item;
      const masterId = `SANDBOX_M_D1_${idx}`;
      const subId = `SANDBOX_S_D1_${idx}`;
      let subCalls = 0;
      const rig = createRealRestClientRig({
        masterId,
        masterGid: 0,
        masterRows: makeMasterRows(subId, `测试专页 D1_${idx}`, `d1_${idx}`, '1'),
        subId,
        subGid: 0,
        subRows: [
          SUBSHEET_HEADERS,
          [
            '#P1',
            'https://www.youtube.com/watch?v=P1',
            '2026-12-12',
            'video',
            '50',
            '5',
            '100',
            'orig #P1',
            '中文 #P1',
            '',
            '',
          ],
        ],
        onHttpWrite: (entry) => {
          if (entry.spreadsheetId === subId) {
            subCalls += 1;
            if (subCalls === 1) {
              return {
                action: 'http_status',
                status,
                retryAfter: '0',
                body: JSON.stringify({ error: { message: errMessage } }),
              };
            }
          }
          return { action: 'pass' };
        },
      });

      try {
        const { page } = await rig.bootstrapPage();
        const service = rig.makeService({
          fetchCandidates: async () => [makeCandidate('#P1', 5210)],
          enrichPosts: async ({ posts }) => [...posts],
          rateLimitBackoffMs: () => 5,
        });
        const preview = await service.previewSinglePageUpdate({
          accountScope: rig.accountScope,
          pageId: page.id,
          preparePlan: true,
          options: { duplicatePolicy: 'update_metrics' },
        });
        const done = await service.executeSinglePageUpdate({
          accountScope: rig.accountScope,
          pageId: page.id,
          confirmSandboxTarget: true,
          previewBatchId: preview.batch.id,
          options: { duplicatePolicy: 'update_metrics' },
        });

        expect(rig.httpWrites.filter((w) => w.spreadsheetId === subId).length).toBe(
          expectedSubCalls,
        );
        expect(rig.httpWrites.filter((w) => w.spreadsheetId === masterId).length).toBe(
          expectedMasterCalls,
        );
        const subIntents = rig.writeStore
          .listBatchIntents(rig.accountScope, done.id)
          .filter((z) => z.targetKind === 'subsheet_update');
        expect(subIntents[0]?.status).toBe(expectedIntentStatus);
        if (status === 429) {
          expect(done.status).toBe('completed');
        } else {
          expect(done.status).not.toBe('completed');
        }
      } finally {
        rig.cleanup();
      }
    }
  });
});
