import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import {
  UnifiedPostRecordSchema,
  type PluginGoogleSheetsFacade,
  type PluginHostSdk,
  type PluginSqliteDatabase,
  type UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  AccountSheetsQuotaScheduler,
  SheetsQuotaAbortedError,
} from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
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

function parseA1(a1: string): {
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

function sliceMatrix(
  matrix: readonly (readonly string[])[],
  a1: string,
  majorDimension: 'ROWS' | 'COLUMNS',
): string[][] {
  const parsed = parseA1(a1);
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

const SUB_HEADERS = [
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

interface SheetMem {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly title: string;
  formattedRows: string[][];
  formulaRows: string[][];
}

function makePost(overrides: Partial<UnifiedPostRecord> = {}): UnifiedPostRecord {
  return UnifiedPostRecordSchema.parse({
    platform: 'youtube',
    postId: overrides.postId ?? '#NEW1',
    postUrl: overrides.postUrl ?? 'https://www.youtube.com/watch?v=new001',
    publishedAtIso: overrides.publishedAtIso ?? '2026-12-12T10:00:00Z',
    publishedAtEpochMs: Date.parse(overrides.publishedAtIso ?? '2026-12-12T10:00:00Z'),
    postType: overrides.postType ?? '视频',
    authorName: overrides.authorName ?? 'Quota Test Page',
    originType: '原创贴',
    editedStatus: '未改贴',
    sourceType: 'profile',
    capturedAtMs: Date.parse('2026-12-13T08:00:00Z'),
    contentText: overrides.contentText ?? 'raw text',
    contentTextTranslated: overrides.contentTextTranslated ?? '中文文案',
    imageUrls: overrides.imageUrls ?? [],
    ocrText: overrides.ocrText ?? '',
    ocrTextTranslated: overrides.ocrTextTranslated ?? '',
    audioText: overrides.audioText ?? '',
    audioTextTranslated: overrides.audioTextTranslated ?? '',
    likesCount: overrides.likesCount ?? 100,
    commentsCount: overrides.commentsCount ?? 10,
    sharesCount: overrides.sharesCount ?? 0,
    viewsCount: overrides.viewsCount ?? 1000,
  });
}

interface HttpLogEntry {
  readonly method: 'GET' | 'POST';
  readonly spreadsheetId: string;
  readonly tail: string;
}

async function createHttpBackedFixture(params: {
  readonly accountEmail?: string;
  readonly masterId?: string;
  readonly subSpecs: ReadonlyArray<{
    readonly subId: string;
    readonly subGid: number;
    readonly pageUrl: string;
    readonly pageName: string;
    readonly rows?: string[][];
  }>;
  readonly useRealHttpClient?: boolean;
  readonly failMasterWrite?: boolean;
  readonly quotaScheduler?: AccountSheetsQuotaScheduler;
  readonly nowMs?: number;
}) {
  const email = params.accountEmail ?? 'quota-tester@example.com';
  const accountScope = computeAccountScopeHash(email);
  const masterId = params.masterId ?? 'Q_MASTER_1';
  const masterGid = 0;

  const sheetsByKey = new Map<string, SheetMem>();
  const metaById = new Map<string, SheetMem[]>();

  const registerSheet = (s: SheetMem) => {
    sheetsByKey.set(`${s.spreadsheetId}:${s.title}`, s);
    const arr = metaById.get(s.spreadsheetId) ?? [];
    arr.push(s);
    metaById.set(s.spreadsheetId, arr);
  };

  const masterRows: string[][] = [
    ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
    ...params.subSpecs.map((spec) => [
      spec.pageUrl,
      spec.pageName,
      `https://docs.google.com/spreadsheets/d/${spec.subId}/edit#gid=${spec.subGid}`,
      '2026-09-10',
      String((spec.rows?.length ?? 3) - 1),
    ]),
  ];

  registerSheet({
    spreadsheetId: masterId,
    sheetId: masterGid,
    title: '目录',
    formattedRows: masterRows.map((r) => [...r]),
    formulaRows: masterRows.map((r) => [...r]),
  });

  for (const spec of params.subSpecs) {
    const rows = spec.rows ?? [
      [...SUB_HEADERS],
      [
        '#P001',
        'https://www.youtube.com/watch?v=vid001',
        '2026-09-10 08:00',
        '视频',
        '120',
        '14',
        '3000',
        'Raw one',
        '旧中文一',
        '旧音频中文一',
        'old audio 1',
      ],
      [
        '#P002',
        'https://www.youtube.com/watch?v=vid002',
        '2026-09-01 08:00',
        '视频',
        '80',
        '5',
        '1200',
        'Raw two',
        '旧中文二',
        '旧音频中文二',
        'old audio 2',
      ],
    ];
    registerSheet({
      spreadsheetId: spec.subId,
      sheetId: spec.subGid,
      title: '贴文库',
      formattedRows: rows.map((r) => [...r]),
      formulaRows: rows.map((r) => [...r]),
    });
  }

  const httpLog: HttpLogEntry[] = [];
  const getSheet = (id: string, title: string): SheetMem => {
    const clean = title.replace(/^'|'$/g, '').replace(/''/g, "'");
    const hit = sheetsByKey.get(`${id}:${clean}`);
    if (!hit) throw Error(`UNKNOWN_SHEET:${id}:${clean}`);
    return hit;
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url);
    const m = /\/spreadsheets\/([^/]+)(.*)$/.exec(u.pathname);
    if (!m?.[1]) return new Response('Not Found', { status: 404 });
    const id = m[1];
    const tail = m[2] ?? '';
    const method = (init?.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    httpLog.push({ method, spreadsheetId: id, tail });

    if (method === 'GET' && !tail) {
      const tabs = metaById.get(id) ?? [];
      return new Response(
        JSON.stringify({
          spreadsheetId: id,
          properties: { title: `Sheet ${id}` },
          sheets: tabs.map((s) => ({
            properties: {
              sheetId: s.sheetId,
              title: s.title,
              gridProperties: {
                rowCount: Math.max(1000, s.formattedRows.length + 200),
                columnCount: 26,
              },
            },
          })),
        }),
        { status: 200 },
      );
    }

    if (method === 'GET' && tail === '/values:batchGet') {
      const ranges = u.searchParams.getAll('ranges');
      const render =
        u.searchParams.get('valueRenderOption') === 'FORMULA' ? 'FORMULA' : 'FORMATTED_VALUE';
      const dim = u.searchParams.get('majorDimension') === 'COLUMNS' ? 'COLUMNS' : 'ROWS';
      const valueRanges = ranges.map((range) => {
        const parsed = parseA1(range);
        const s = getSheet(id, parsed?.sheetName || '贴文库');
        const matrix = render === 'FORMULA' ? s.formulaRows : s.formattedRows;
        return { range, values: sliceMatrix(matrix, range, dim) };
      });
      return new Response(JSON.stringify({ valueRanges }), { status: 200 });
    }

    if (method === 'POST' && tail === '/values:batchUpdate') {
      if (id === masterId && params.failMasterWrite) {
        return new Response(
          JSON.stringify({ error: { code: 500, message: 'Injected master write error' } }),
          {
            status: 500,
          },
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        data?: ReadonlyArray<{ range: string; values: string[][] }>;
      };
      for (const item of body.data ?? []) {
        const parsed = parseA1(item.range);
        if (!parsed) continue;
        const s = getSheet(id, parsed.sheetName);
        const val = item.values[0]?.[0] ?? '';
        while (s.formattedRows.length < parsed.r1) {
          s.formattedRows.push([]);
          s.formulaRows.push([]);
        }
        const fRow = s.formattedRows[parsed.r1 - 1] ?? [];
        const formRow = s.formulaRows[parsed.r1 - 1] ?? [];
        while (fRow.length <= parsed.c1) fRow.push('');
        while (formRow.length <= parsed.c1) formRow.push('');
        fRow[parsed.c1] = val;
        formRow[parsed.c1] = val;
        s.formattedRows[parsed.r1 - 1] = fRow;
        s.formulaRows[parsed.r1 - 1] = formRow;
      }
      return new Response(JSON.stringify({ totalUpdatedCells: body.data?.length ?? 0 }), {
        status: 200,
      });
    }

    if (method === 'POST' && tail.endsWith(':append')) {
      const rangeEnc = tail.slice('/values/'.length, -':append'.length);
      const parsed = parseA1(decodeURIComponent(rangeEnc));
      const s = getSheet(id, parsed?.sheetName || '贴文库');
      const body = JSON.parse(String(init?.body ?? '{}')) as { values?: string[][] };
      for (const row of body.values ?? []) {
        s.formattedRows.push([...row]);
        s.formulaRows.push([...row]);
      }
      return new Response(JSON.stringify({ updates: { updatedRows: body.values?.length ?? 0 } }), {
        status: 200,
      });
    }

    return new Response(
      JSON.stringify({ error: { code: 404, message: `Unhandled ${method} ${tail}` } }),
      {
        status: 404,
      },
    );
  };

  const restClient = new GoogleSheetsRestClient(
    { getValidAccessToken: async () => 'fake-oauth-token' },
    mockFetch,
  );

  const useReal = params.useRealHttpClient !== false;

  const googleSheets: PluginGoogleSheetsFacade = useReal
    ? {
        status: async () => ({ authorized: true, authorizedEmail: email, lastError: null }),
        parseSpreadsheetId: (raw) =>
          /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw.trim(),
        getSpreadsheetMeta: async (id) => {
          const m = await restClient.getSpreadsheetMeta(id);
          return { spreadsheetId: m.spreadsheetId, title: m.title, sheets: m.tabs };
        },
        readSheetValues: (id, name) => restClient.readSheetValues(id, name),
        readHeaderRow: (id, name) => restClient.readHeaderRow(id, name),
        readColumnValues: (id, name, colIndex) => restClient.readColumnValues(id, name, colIndex),
        readRanges: (id, ranges, opts) => restClient.readRanges(id, ranges, opts),
        batchUpdateCells: (id, name, updates, opts) =>
          restClient.batchUpdateCells(id, name, updates, opts),
        appendRows: (id, name, rows, opts) => restClient.appendRows(id, name, rows, opts),
        ensureSheetTab: async () => {
          throw Error('UNUSED');
        },
        createSpreadsheet: async () => {
          throw Error('UNUSED');
        },
      }
    : {
        status: async () => ({ authorized: true, authorizedEmail: email, lastError: null }),
        parseSpreadsheetId: (raw) =>
          /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw.trim(),
        getSpreadsheetMeta: async (id) => ({
          spreadsheetId: id,
          title: `Mock ${id}`,
          sheets: (metaById.get(id) ?? []).map((s) => ({
            sheetId: s.sheetId,
            title: s.title,
            rowCount: 1000,
            columnCount: 26,
          })),
        }),
        readSheetValues: async (id, name) => {
          const s = getSheet(id, name);
          return {
            formattedRows: s.formattedRows.map((r) => [...r]),
            formulaRows: s.formulaRows.map((r) => [...r]),
          };
        },
        readRanges: async (id, ranges, opts) => {
          const dim = opts?.majorDimension ?? 'ROWS';
          const isFormula = opts?.renderOption === 'FORMULA';
          return ranges.map((range) => {
            const parsed = parseA1(range);
            const s = getSheet(id, parsed?.sheetName || '贴文库');
            return sliceMatrix(isFormula ? s.formulaRows : s.formattedRows, range, dim);
          });
        },
        batchUpdateCells: async (id, name, updates) => {
          const s = getSheet(id, name);
          for (const u of updates) {
            const fRow = s.formattedRows[u.rowNumber - 1] ?? [];
            const formRow = s.formulaRows[u.rowNumber - 1] ?? [];
            while (fRow.length <= u.colIndex) fRow.push('');
            while (formRow.length <= u.colIndex) formRow.push('');
            fRow[u.colIndex] = u.value;
            formRow[u.colIndex] = u.value;
            s.formattedRows[u.rowNumber - 1] = fRow;
            s.formulaRows[u.rowNumber - 1] = formRow;
          }
        },
        appendRows: async (id, name, rows) => {
          const s = getSheet(id, name);
          for (const r of rows) {
            s.formattedRows.push([...r]);
            s.formulaRows.push([...r]);
          }
        },
        ensureSheetTab: async () => {
          throw Error('UNUSED');
        },
        createSpreadsheet: async () => {
          throw Error('UNUSED');
        },
      };

  const rawDb = new DatabaseSync(':memory:');
  const db = wrapSqlite(rawDb);
  const ac = new AbortController();
  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: 'memory-only',
    signal: ac.signal,
    storage: { openSqlite: () => db },
    profiles: { list: async () => [] },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: () => {
        throw Error('UNUSED');
      },
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async () => ({ ok: false, aborted: false, error: 'UNUSED' }),
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      withSession: async () => {
        throw Error('UNUSED');
      },
    },
    googleSheets,
    http: { registerRoute: () => {} },
    capabilities: { register: () => {}, invoke: async () => null },
    events: { emit: () => {} },
    log: () => {},
  };

  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
  const sandbox = new Stage2ASandboxGuard('memory-only', {
    version: 1,
    enabled: true,
    label: 'stage2a1-test',
    allowedAccountScope: accountScope,
    masterSpreadsheetId: masterId,
    masterSheetGid: masterGid,
    allowedSubSheets: params.subSpecs.map((s) => ({ spreadsheetId: s.subId, sheetGid: s.subGid })),
  });
  let currentNow = params.nowMs ?? Date.parse('2026-12-13T08:00:00Z');
  const writeService = new PostLibraryWriteService(
    host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    {
      nowProvider: () => currentNow,
      todayYmdProvider: () => '2026-12-13',
      ...(params.quotaScheduler ? { quotaScheduler: params.quotaScheduler } : {}),
    },
  );

  const dir = await syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=${masterGid}`,
    name: '测试副本母表',
    syncNow: true,
  });
  const pages = libraryStore.listPages({ accountScope, directoryId: dir.id });
  for (const p of pages) {
    await syncService.syncPageSubSheet(accountScope, p.id);
  }
  httpLog.length = 0;

  return {
    db,
    accountScope,
    masterId,
    dir,
    pages: libraryStore.listPages({ accountScope, directoryId: dir.id }),
    sheetsByKey,
    httpLog,
    libraryStore,
    writeStore,
    syncService,
    sandbox,
    writeService,
    setNow: (ms: number) => {
      currentNow = ms;
    },
  };
}

describe('Stage 2A.1: Real HTTP Metering, Read Cost Budget, Quota Scheduler & Exception Archiving', () => {
  it('并行双批次真实 HTTP 计量严格按批次隔离（零串账）且纯内存 mock 诚实标记为 estimated', async () => {
    // Two independent accounts & directories running in parallel via Promise.all
    const fxA = await createHttpBackedFixture({
      accountEmail: 'parallel-a@example.com',
      masterId: 'M_PAR_A',
      subSpecs: [
        {
          subId: 'SUB_PAR_A',
          subGid: 0,
          pageUrl: 'https://www.youtube.com/@par_a',
          pageName: '并行专页 A',
        },
      ],
    });
    const fxB = await createHttpBackedFixture({
      accountEmail: 'parallel-b@example.com',
      masterId: 'M_PAR_B',
      subSpecs: [
        {
          subId: 'SUB_PAR_B',
          subGid: 0,
          pageUrl: 'https://www.youtube.com/@par_b',
          pageName: '并行专页 B',
        },
      ],
    });
    try {
      const pageA = fxA.pages[0];
      const pageB = fxB.pages[0];
      expect(pageA && pageB).toBeTruthy();
      if (!pageA || !pageB) return;

      const postsA = [
        makePost({
          postId: '#P001',
          postUrl: 'https://www.youtube.com/watch?v=vid001',
          viewsCount: 3099,
        }),
        makePost({ postId: '#NEW_A', postUrl: 'https://www.youtube.com/watch?v=newa' }),
      ];
      // Page B has NO changes -> fewer execution reads & 0 writes!
      const postsB: UnifiedPostRecord[] = [];

      const [prevA, prevB] = await Promise.all([
        fxA.writeService.previewSinglePageUpdate({
          accountScope: fxA.accountScope,
          pageId: pageA.id,
          candidatePosts: postsA,
        }),
        fxB.writeService.previewSinglePageUpdate({
          accountScope: fxB.accountScope,
          pageId: pageB.id,
          candidatePosts: postsB,
        }),
      ]);

      const prevGetsA = fxA.httpLog.filter((e) => e.method === 'GET').length;
      const prevGetsB = fxB.httpLog.filter((e) => e.method === 'GET').length;
      expect(prevA.batch.telemetry.sheetsReadCount).toBe(prevGetsA);
      expect(prevB.batch.telemetry.sheetsReadCount).toBe(prevGetsB);
      expect(prevA.batch.telemetry.metricsSource).toBe('http_actual');
      expect(prevB.batch.telemetry.metricsSource).toBe('http_actual');

      fxA.httpLog.length = 0;
      fxB.httpLog.length = 0;

      const [runA, runB] = await Promise.all([
        fxA.writeService.startSinglePageUpdateAsync({
          accountScope: fxA.accountScope,
          pageId: pageA.id,
          confirmSandboxTarget: true,
          previewBatchId: prevA.batch.id,
        }),
        fxB.writeService.startSinglePageUpdateAsync({
          accountScope: fxB.accountScope,
          pageId: pageB.id,
          confirmSandboxTarget: true,
          previewBatchId: prevB.batch.id,
        }),
      ]);

      for (
        let i = 0;
        i < 400 && (fxA.writeService.hasActiveExecution() || fxB.writeService.hasActiveExecution());
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const doneA = fxA.writeStore.getBatch(fxA.accountScope, runA.id);
      const doneB = fxB.writeStore.getBatch(fxB.accountScope, runB.id);
      expect(doneA?.status).toBe('completed');
      expect(doneB?.status).toBe('completed');

      const execGetsA = fxA.httpLog.filter((e) => e.method === 'GET').length;
      const execPostsA = fxA.httpLog.filter((e) => e.method === 'POST').length;
      const execGetsB = fxB.httpLog.filter((e) => e.method === 'GET').length;
      const execPostsB = fxB.httpLog.filter((e) => e.method === 'POST').length;

      // Exact per-batch attribution with zero cross-contamination!
      expect(doneA?.telemetry.sheetsReadCount).toBe(execGetsA);
      expect(doneA?.telemetry.sheetsWriteCount).toBe(execPostsA);
      expect(doneA?.telemetry.previewSheetsReadCount).toBe(prevGetsA);
      expect(doneA?.telemetry.totalOperationReadCount).toBe(prevGetsA + execGetsA);
      expect(doneA?.telemetry.metricsSource).toBe('http_actual');

      expect(doneB?.telemetry.sheetsReadCount).toBe(execGetsB);
      expect(doneB?.telemetry.sheetsWriteCount).toBe(execPostsB);
      expect(doneB?.telemetry.previewSheetsReadCount).toBe(prevGetsB);
      expect(doneB?.telemetry.totalOperationReadCount).toBe(prevGetsB + execGetsB);
      expect(doneB?.telemetry.metricsSource).toBe('http_actual');
      expect(doneA?.telemetry.sheetsReadCount).not.toBe(doneB?.telemetry.sheetsReadCount);

      // Pure in-memory mock MUST be explicitly labeled `estimated`, never masquerading as `http_actual`!
      const fxMock = await createHttpBackedFixture({
        accountEmail: 'mock-only@example.com',
        masterId: 'M_MOCK_1',
        subSpecs: [
          {
            subId: 'SUB_MOCK_1',
            subGid: 0,
            pageUrl: 'https://www.youtube.com/@mock_only',
            pageName: '纯内存 Mock 专页',
          },
        ],
        useRealHttpClient: false,
      });
      try {
        const mp = fxMock.pages[0];
        expect(mp).toBeTruthy();
        if (!mp) return;
        const mockPrev = await fxMock.writeService.previewSinglePageUpdate({
          accountScope: fxMock.accountScope,
          pageId: mp.id,
          candidatePosts: [],
        });
        expect(mockPrev.batch.telemetry.metricsSource).toBe('estimated');
        expect(mockPrev.batch.telemetry.sheetsReadCount).toBeGreaterThan(0);
      } finally {
        fxMock.db.close();
      }
    } finally {
      fxA.db.close();
      fxB.db.close();
    }
  });

  it('单页读取成本门禁：更新并追加 + 原样复跑 合计 ≤ 45 GET 且写前/写后防漂移守卫零削弱', async () => {
    const fx = await createHttpBackedFixture({
      subSpecs: [
        {
          subId: 'SUB_BUDGET_1',
          subGid: 0,
          pageUrl: 'https://www.youtube.com/@budget_page',
          pageName: '配额预算测试页',
        },
      ],
    });
    try {
      const page = fx.pages[0];
      expect(page).toBeTruthy();
      if (!page) return;

      const sample = [
        makePost({
          postId: '#P001',
          postUrl: 'https://www.youtube.com/watch?v=vid001',
          viewsCount: 3001,
        }),
        makePost({
          postId: '#P002',
          postUrl: 'https://www.youtube.com/watch?v=vid002',
          likesCount: 80,
          commentsCount: 5,
          viewsCount: 1200,
        }),
        makePost({ postId: '#NEW_BUDGET', postUrl: 'https://www.youtube.com/watch?v=newbudget' }),
      ];

      const runFlow = async (posts: readonly UnifiedPostRecord[]) => {
        fx.httpLog.length = 0;
        const prev = await fx.writeService.previewSinglePageUpdate({
          accountScope: fx.accountScope,
          pageId: page.id,
          candidatePosts: posts,
          options: { duplicatePolicy: 'update_metrics', recentDays: 365, maxCount: 50 },
        });
        const previewGets = fx.httpLog.filter((e) => e.method === 'GET').length;
        const started = await fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: page.id,
          confirmSandboxTarget: true,
          previewBatchId: prev.batch.id,
          options: { duplicatePolicy: 'update_metrics', recentDays: 365, maxCount: 50 },
        });
        for (let i = 0; i < 400 && fx.writeService.hasActiveExecution(); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const batch = fx.writeStore.getBatch(fx.accountScope, started.id);
        const totalGets = fx.httpLog.filter((e) => e.method === 'GET').length;
        const totalPosts = fx.httpLog.filter((e) => e.method === 'POST').length;
        return {
          previewBatch: prev.batch,
          batch,
          previewGets,
          execGets: totalGets - previewGets,
          totalGets,
          totalPosts,
        };
      };

      const first = await runFlow(sample);
      const rerun = await runFlow(sample);
      const empty = await runFlow([]);

      expect(first.batch?.status).toBe('completed');
      expect(rerun.batch?.status).toBe('completed');
      expect(empty.batch?.status).toBe('completed');

      expect(first.totalGets).toBe(21);
      expect(rerun.totalGets).toBe(14);
      expect(empty.totalGets).toBe(14);
      expect(first.totalGets + rerun.totalGets).toBeLessThanOrEqual(45);
      expect(first.totalPosts).toBe(3);
      expect(rerun.totalPosts).toBe(0);
      expect(empty.totalPosts).toBe(0);

      // Verify exact HTTP metering matches real fetch logs!
      expect(first.previewBatch.telemetry.sheetsReadCount).toBe(first.previewGets);
      expect(first.batch?.telemetry.sheetsReadCount).toBe(first.execGets);
      expect(first.batch?.telemetry.sheetsWriteCount).toBe(3);
      expect(first.batch?.telemetry.totalOperationReadCount).toBe(first.totalGets);
      expect(first.batch?.telemetry.cacheHitCount).toBeGreaterThanOrEqual(2);
      expect(rerun.batch?.telemetry.cacheHitCount).toBeGreaterThanOrEqual(3);

      // Verify merged pre-chunk batchGet STILL rejects external duplicate ID added between chunks!
      // Use a fresh fixture so the 49 reads from the 3 baseline scenarios don't trigger the 60s window throttle.
      const fxDup = await createHttpBackedFixture({
        accountEmail: 'dup-check-tester@example.com',
        masterId: 'Q_MASTER_DUP',
        subSpecs: [
          {
            subId: 'SUB_BUDGET_DUP',
            subGid: 0,
            pageUrl: 'https://www.youtube.com/@budget_dup',
            pageName: '合并预检防重复页',
          },
        ],
      });
      try {
        const dupPage = fxDup.pages[0];
        expect(dupPage).toBeTruthy();
        if (!dupPage) return;
        const subMem = fxDup.sheetsByKey.get('SUB_BUDGET_DUP:贴文库');
        expect(subMem).toBeTruthy();
        const dupBatch = await fxDup.writeService.executeSinglePageUpdate({
          accountScope: fxDup.accountScope,
          pageId: dupPage.id,
          confirmSandboxTarget: true,
          skipEnrich: true,
          candidatePosts: [
            makePost({
              postId: '#P001',
              postUrl: 'https://www.youtube.com/watch?v=vid001',
              viewsCount: 3005,
            }),
            makePost({
              postId: '#NEW_DUP_TEST',
              postUrl: 'https://www.youtube.com/watch?v=newdup',
            }),
          ],
          onAfterChunkSubmitted: () => {
            // External user inserts #NEW_DUP_TEST right before chunk 1 (append)!
            subMem?.formattedRows.push(['#NEW_DUP_TEST', 'https://www.youtube.com/watch?v=newdup']);
            subMem?.formulaRows.push(['#NEW_DUP_TEST', 'https://www.youtube.com/watch?v=newdup']);
          },
        });
        expect(dupBatch.status).toBe('pending_review');
        expect(dupBatch.masterStatus).toBe('pending');
        expect(subMem?.formattedRows.filter((r) => r[0] === '#NEW_DUP_TEST').length).toBe(1);
      } finally {
        fxDup.db.close();
      }
    } finally {
      fx.db.close();
    }
  });

  it('账号级配额调度器（假时钟）：读写分队列、核对高优预留余量、同号 429 共享冷却与可取消等待', async () => {
    let fakeNow = 1_000_000;
    const pendingSleeps: Array<{
      readonly wakeAt: number;
      readonly signal?: AbortSignal | null;
      resolve: () => void;
      reject: (err: unknown) => void;
    }> = [];

    const fakeSleep = (ms: number, signal?: AbortSignal | null): Promise<void> => {
      if (signal?.aborted) return Promise.reject(new SheetsQuotaAbortedError());
      return new Promise<void>((resolve, reject) => {
        const entry = { wakeAt: fakeNow + ms, signal: signal ?? null, resolve, reject };
        pendingSleeps.push(entry);
        if (signal) {
          signal.addEventListener(
            'abort',
            () => {
              const idx = pendingSleeps.indexOf(entry);
              if (idx >= 0) pendingSleeps.splice(idx, 1);
              reject(new SheetsQuotaAbortedError());
            },
            { once: true },
          );
        }
      });
    };

    const advanceFakeClock = async (deltaMs: number) => {
      fakeNow += deltaMs;
      for (let i = pendingSleeps.length - 1; i >= 0; i -= 1) {
        const s = pendingSleeps[i];
        if (s && s.wakeAt <= fakeNow) {
          pendingSleeps.splice(i, 1);
          s.resolve();
        }
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    const scheduler = new AccountSheetsQuotaScheduler({
      windowMs: 60_000,
      readSoftLimit: 3,
      readVerifyLimit: 5,
      writeSoftLimit: 2,
      writeVerifyLimit: 3,
      now: () => fakeNow,
      sleep: fakeSleep,
    });

    // 1) Fill soft read budget (3/3) on account A
    await scheduler.acquire({ accountScope: 'acc-A', kind: 'read', priority: 'normal' });
    await scheduler.acquire({ accountScope: 'acc-A', kind: 'read', priority: 'normal' });
    await scheduler.acquire({ accountScope: 'acc-A', kind: 'read', priority: 'normal' });

    // 2) Normal read on acc-A must wait, while:
    //    - Write on acc-A proceeds immediately (separate read/write queues!)
    //    - Read on acc-B proceeds immediately (isolated per account!)
    //    - High-priority verify read on acc-A jumps ahead using reserved verify headroom (4/5)!
    const waits: Array<{ waitMs: number; retryAtMs: number; reason: string }> = [];
    const order: string[] = [];

    const normalReadP = scheduler
      .acquire({
        accountScope: 'acc-A',
        kind: 'read',
        priority: 'normal',
        onWait: (n) => waits.push({ waitMs: n.waitMs, retryAtMs: n.retryAtMs, reason: n.reason }),
      })
      .then(() => order.push('accA-normal-read'));

    await Promise.resolve();
    expect(waits.length).toBe(1);
    expect(waits[0]?.waitMs).toBe(60_000);
    expect(waits[0]?.retryAtMs).toBe(fakeNow + 60_000);

    await scheduler.acquire({ accountScope: 'acc-A', kind: 'write', priority: 'high' });
    order.push('accA-write');
    await scheduler.acquire({ accountScope: 'acc-B', kind: 'read', priority: 'normal' });
    order.push('accB-read');
    await scheduler.acquire({ accountScope: 'acc-A', kind: 'read', priority: 'high' });
    order.push('accA-high-verify-read');

    expect(order).toEqual(['accA-write', 'accB-read', 'accA-high-verify-read']);

    // 3) Abortable waiter (Pause/Stop) cancels immediately with SheetsQuotaAbortedError
    const ac = new AbortController();
    const abortedWaitP = scheduler.acquire({
      accountScope: 'acc-A',
      kind: 'read',
      priority: 'normal',
      signal: ac.signal,
    });
    ac.abort('USER_STOPPED');
    await expect(abortedWaitP).rejects.toBeInstanceOf(SheetsQuotaAbortedError);

    // 4) Advance fake clock 60s -> original normal read wakes up cleanly
    await advanceFakeClock(60_000);
    await normalReadP;
    expect(order).toContain('accA-normal-read');

    // 5) Shared per-account 429 cooldown pauses sibling acc-A writes for 5s, while acc-B writes immediately
    scheduler.recordRateLimitCooldown('acc-A', 'write', 5_000, '同账号 429 共享退避');
    const writeWaits: number[] = [];
    let siblingWoke = false;
    const siblingWriteP = scheduler
      .acquire({
        accountScope: 'acc-A',
        kind: 'write',
        priority: 'high',
        onWait: (n) => writeWaits.push(n.waitMs),
      })
      .then(() => {
        siblingWoke = true;
      });
    await Promise.resolve();
    expect(writeWaits).toEqual([5_000]);
    expect(siblingWoke).toBe(false);

    // Account B write is unaffected by Account A's 429 cooldown
    await scheduler.acquire({ accountScope: 'acc-B', kind: 'write', priority: 'high' });
    expect(siblingWoke).toBe(false);

    await advanceFakeClock(5_000);
    await siblingWriteP;
    expect(siblingWoke).toBe(true);
  });

  it('已处理超长隔离自动归档 partial -> completed 且保留全文；零写入失败允许确认知悉、未决写入严禁隐藏', async () => {
    const fx = await createHttpBackedFixture({
      subSpecs: [
        {
          subId: 'SUB_ARCHIVE_1',
          subGid: 0,
          pageUrl: 'https://www.youtube.com/@archive_page',
          pageName: '归档测试专页',
        },
      ],
    });
    try {
      const page = fx.pages[0];
      expect(page).toBeTruthy();
      if (!page) return;

      // 1) Trigger oversize quarantine on append -> batch settles as `partial`
      const oversizeText = '超长音频译文'.repeat(10_000); // 60,000 chars > 49,500
      const b1 = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [
          makePost({
            postId: '#OV_KEEP_LOCAL',
            postUrl: 'https://www.youtube.com/watch?v=ovlocal',
            audioTextTranslated: oversizeText,
          }),
        ],
      });
      expect(b1.status).toBe('partial');
      expect(b1.subsheetStatus).toBe('confirmed');
      expect(b1.masterStatus).toBe('confirmed');
      const qList1 = fx.writeStore.listQuarantine(fx.accountScope, { batchId: b1.id });
      expect(qList1.length).toBe(1);
      expect(qList1[0]?.status).toBe('quarantined');

      // Cannot acknowledge `partial` batch with open quarantine!
      expect(() => fx.writeService.acknowledgeFailedBatch(fx.accountScope, b1.id)).toThrow(
        /ACKNOWLEDGE_FAILED_BLOCKED/,
      );

      // Resolving last open quarantine via keepQuarantineLocalOnly -> auto-archives batch `partial -> completed`!
      const resolved1 = fx.writeService.keepQuarantineLocalOnly(
        fx.accountScope,
        qList1[0]?.id ?? '',
      );
      expect(resolved1.status).toBe('resolved_local_only');
      expect(resolved1.fullValue.length).toBe(oversizeText.length);
      const b1After = fx.writeStore.getBatch(fx.accountScope, b1.id);
      expect(b1After?.status).toBe('completed');
      // Full historical quarantine record still preserved!
      const qHistory1 = fx.writeStore.listQuarantine(fx.accountScope, { batchId: b1.id });
      expect(qHistory1[0]?.status).toBe('resolved_local_only');
      expect(qHistory1[0]?.fullValue).toBe(oversizeText);

      // 2) Trigger second oversize quarantine and resolve via truncated writeback -> ALSO auto-archives `partial -> completed`!
      const b2 = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [
          makePost({
            postId: '#OV_TRUNCATE',
            postUrl: 'https://www.youtube.com/watch?v=ovtrunc',
            audioTextTranslated: oversizeText,
          }),
        ],
      });
      expect(b2.status).toBe('partial');
      const qList2 = fx.writeStore.listQuarantine(fx.accountScope, { batchId: b2.id });
      expect(qList2.length).toBe(1);
      const truncRes = await fx.writeService.executeTruncatedQuarantineWrite({
        accountScope: fx.accountScope,
        quarantineId: qList2[0]?.id ?? '',
        confirmed: true,
      });
      expect(truncRes.record.status).toBe('written_truncated');
      expect(truncRes.record.fullValue).toBe(oversizeText);
      const b2After = fx.writeStore.getBatch(fx.accountScope, b2.id);
      expect(b2After?.status).toBe('completed');

      // 3) Zero-write failed batch can be explicitly acknowledged via `acknowledgeFailedBatch`
      const zeroWriteFailed = fx.writeStore.createBatch({
        accountScope: fx.accountScope,
        directoryId: fx.dir.id,
        pageId: page.id,
        pageName: page.pageName,
        platform: page.platform,
        mode: 'single_page_update',
        status: 'failed',
        currentStage: 'check_sheet',
        target: b1.target,
        bindingGuardJson: '{}',
        filterScope: b1.filterScope,
        preview: null,
        telemetry: {
          ...b1.telemetry,
          sheetsWriteCount: 0,
          unconfirmedChunks: 0,
          conflictChunks: 0,
          unsubmittedChunks: 0,
        },
      });
      const acked = fx.writeService.acknowledgeFailedBatch(fx.accountScope, zeroWriteFailed.id);
      expect(acked.summaryDismissed).toBe(true);
      expect(
        fx.writeStore
          .listBatches(fx.accountScope, fx.dir.id)
          .some((x) => x.id === zeroWriteFailed.id),
      ).toBe(false);
      expect(
        fx.writeStore
          .listBatches(fx.accountScope, fx.dir.id, { includeDismissed: true })
          .some((x) => x.id === zeroWriteFailed.id),
      ).toBe(true);

      // 4) Failed/pending_review batch with remote writes or unsettled intents MUST BE REJECTED!
      const failedWithWrite = fx.writeStore.createBatch({
        accountScope: fx.accountScope,
        directoryId: fx.dir.id,
        pageId: page.id,
        pageName: page.pageName,
        platform: page.platform,
        mode: 'single_page_update',
        status: 'failed',
        currentStage: 'write_subsheet',
        target: b1.target,
        bindingGuardJson: '{}',
        filterScope: b1.filterScope,
        preview: null,
        telemetry: { ...b1.telemetry, sheetsWriteCount: 1 },
      });
      expect(() =>
        fx.writeService.acknowledgeFailedBatch(fx.accountScope, failedWithWrite.id),
      ).toThrow(/ACKNOWLEDGE_FAILED_BLOCKED/);
    } finally {
      fx.db.close();
    }
  });
});
