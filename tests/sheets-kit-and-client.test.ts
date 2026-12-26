import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { GoogleOAuthPort } from '../src/application/google-sheets-ports.js';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import type {
  PluginHostSdk,
  PluginSqliteDatabase,
  PluginSqliteStatement,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  coalesceColumnSpans,
  createBufferedCellWriter,
  parseColumnSpec,
  parseSpreadsheetGid,
  readSparseColumns,
} from '../plugins/_shared/sheets-kit.js';
import {
  executeClassifyJobFlow,
  executeOrganizeJobFlow,
} from '../plugins/ai-studio-workbench/server/job-executors.js';
import { AiStudioStore } from '../plugins/ai-studio-workbench/server/store.js';
import {
  ClassifierJobRequestSchema,
  OrganizerJobRequestSchema,
} from '../plugins/ai-studio-workbench/server/types.js';
import {
  inspectRegistrationSheet,
  loadTasksFromGoogleSheet,
  registerWorkspaceRowsToSheet,
  writeTranscriptResultToSheet,
} from '../plugins/notebooklm-transcriber/server/sheets-sink.js';
import { NotebookLmSettingsSchema } from '../plugins/notebooklm-transcriber/server/types.js';
import {
  inspectSpreadsheetHeaders,
  writePostsToGoogleSheet,
  writePostsToSubSheetSmart,
} from '../plugins/post-exporter/server/sheets-sink.js';
import { STANDARD_17_COLUMNS } from '../plugins/post-exporter/server/types.js';

function createMockOAuth(): GoogleOAuthPort {
  return {
    status: async () => ({
      hasCredentials: true,
      clientIdHint: 'hint',
      authorized: true,
      authorizedEmail: 'test@example.com',
      scopes: [],
      pendingAuthUrl: null,
      pendingAuthStartedAt: null,
      lastError: null,
    }),
    importCredentialsJson: async () => {
      throw Error('unused');
    },
    startAuthSession: async () => {
      throw Error('unused');
    },
    completeManualAuth: async () => {
      throw Error('unused');
    },
    revokeAuth: async () => {
      throw Error('unused');
    },
    getValidAccessToken: async () => 'tok-test',
    shutdown: async () => {},
  };
}

function createSqliteWrapper(dbPath: string): PluginSqliteDatabase {
  const db = new DatabaseSync(dbPath);
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string): PluginSqliteStatement => {
      const stmt = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const res = stmt.run(...(params as never[]));
          return {
            changes: Number(res.changes),
            lastInsertRowid: Number(res.lastInsertRowid),
          };
        },
        get: (...params: unknown[]) => stmt.get(...(params as never[])),
        all: (...params: unknown[]) => stmt.all(...(params as never[])),
      };
    },
    close: () => db.close(),
  };
}

function parseBatchGetFromMockTable(
  tablesByTitle: Readonly<Record<string, readonly (readonly string[])[]>>,
  range: string,
  majorDimension: 'ROWS' | 'COLUMNS',
): string[][] {
  const bangIdx = range.indexOf('!');
  if (bangIdx < 0) return [];
  const rawTab = range
    .slice(0, bangIdx)
    .replace(/^'(.*)'$/, '$1')
    .replace(/''/g, "'");
  const ref = range.slice(bangIdx + 1);
  const grid = tablesByTitle[rawTab] ?? [];

  const rowRangeMatch = /^(\d+):(\d+)$/.exec(ref);
  if (rowRangeMatch && rowRangeMatch[1] && rowRangeMatch[2]) {
    const startR = Math.max(1, Number.parseInt(rowRangeMatch[1], 10));
    const endR = Math.max(startR, Number.parseInt(rowRangeMatch[2], 10));
    return grid.slice(startR - 1, endR).map((row) => [...row]);
  }

  const colRefMatch = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/i.exec(ref);
  if (!colRefMatch || !colRefMatch[1] || !colRefMatch[2] || !colRefMatch[3]) {
    return [];
  }
  const colToIdx = (col: string): number => {
    let n = 0;
    for (let i = 0; i < col.length; i += 1) {
      n = n * 26 + (col.toUpperCase().charCodeAt(i) - 64);
    }
    return n - 1;
  };
  const startCol = colToIdx(colRefMatch[1]);
  const startRow = Math.max(1, Number.parseInt(colRefMatch[2], 10));
  const endCol = colToIdx(colRefMatch[3]);
  const endRow = colRefMatch[4] ? Number.parseInt(colRefMatch[4], 10) : grid.length;

  const maxRow = Math.min(grid.length, endRow);
  if (maxRow < startRow) return [];

  if (majorDimension === 'COLUMNS') {
    const cols: string[][] = [];
    for (let c = startCol; c <= endCol; c += 1) {
      const colVals: string[] = [];
      let lastNonEmpty = -1;
      for (let r = startRow; r <= maxRow; r += 1) {
        const val = String(grid[r - 1]?.[c] ?? '');
        colVals.push(val);
        if (val.length > 0) lastNonEmpty = colVals.length - 1;
      }
      cols.push(lastNonEmpty >= 0 ? colVals.slice(0, lastNonEmpty + 1) : []);
    }
    while (cols.length > 0 && (cols[cols.length - 1]?.length ?? 0) === 0) {
      cols.pop();
    }
    return cols;
  }

  const rows: string[][] = [];
  for (let r = startRow; r <= maxRow; r += 1) {
    const rowVals: string[] = [];
    for (let c = startCol; c <= endCol; c += 1) {
      rowVals.push(String(grid[r - 1]?.[c] ?? ''));
    }
    rows.push(rowVals);
  }
  return rows;
}

function createNoFullReadHost(opts: {
  readonly spreadsheetId?: string;
  readonly tabs: ReadonlyArray<{
    sheetId: number;
    title: string;
    rowCount?: number;
    columnCount?: number;
  }>;
  readonly formattedByTab: Record<string, string[][]>;
  readonly formulaByTab?: Record<string, string[][]>;
}): {
  host: PluginHostSdk;
  calls: {
    metaCalls: number;
    headerCalls: string[];
    rangeCalls: Array<{
      ranges: readonly string[];
      renderOption?: string;
      majorDimension?: string;
    }>;
    batchUpdateCalls: Array<{
      sheetTitle: string;
      updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>;
    }>;
    appendCalls: Array<{
      sheetTitle: string;
      rows: readonly (readonly (string | null)[])[];
      startRow?: number;
    }>;
  };
} {
  const spreadsheetId = opts.spreadsheetId ?? 'sp_1';
  const calls = {
    metaCalls: 0,
    headerCalls: [] as string[],
    rangeCalls: [] as Array<{
      ranges: readonly string[];
      renderOption?: string;
      majorDimension?: string;
    }>,
    batchUpdateCalls: [] as Array<{
      sheetTitle: string;
      updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>;
    }>,
    appendCalls: [] as Array<{
      sheetTitle: string;
      rows: readonly (readonly (string | null)[])[];
      startRow?: number;
    }>,
  };

  const host = {
    pluginId: 'test-plugin',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    log: () => {},
    events: { emit: () => {} },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: <T>(items: readonly T[]) => {
        const queue = [...items];
        return {
          claimNext: () => queue.shift(),
          requeue: (item: T, front?: boolean) => {
            if (front) queue.unshift(item);
            else queue.push(item);
          },
          remaining: () => queue.length,
        };
      },
    },
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'test@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = /\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw;
      },
      getSpreadsheetMeta: async (id?: string) => {
        calls.metaCalls += 1;
        return {
          spreadsheetId: id ?? spreadsheetId,
          title: 'TestWorkbook',
          sheets: opts.tabs.map((t) => ({
            sheetId: t.sheetId,
            title: t.title,
            rowCount: t.rowCount ?? Math.max(100, (opts.formattedByTab[t.title]?.length ?? 0) + 10),
            columnCount: t.columnCount ?? 53,
          })),
        };
      },
      readSheetValues: async () => {
        throw Error('FORBIDDEN_FULL_TABLE_READ');
      },
      readHeaderRow: async (_id: string, sheetTitle: string) => {
        calls.headerCalls.push(sheetTitle);
        return [...(opts.formattedByTab[sheetTitle]?.[0] ?? [])];
      },
      readRanges: async (
        _id: string,
        ranges: readonly string[],
        options?: {
          readonly renderOption?: 'FORMATTED_VALUE' | 'FORMULA';
          readonly majorDimension?: 'ROWS' | 'COLUMNS';
        },
      ) => {
        calls.rangeCalls.push({
          ranges,
          renderOption: options?.renderOption,
          majorDimension: options?.majorDimension,
        });
        const source =
          options?.renderOption === 'FORMULA' && opts.formulaByTab
            ? opts.formulaByTab
            : opts.formattedByTab;
        const major = options?.majorDimension ?? 'ROWS';
        return ranges.map((r) => parseBatchGetFromMockTable(source, r, major));
      },
      ensureSheetTab: async (_id: string, title: string, headers?: readonly string[]) => {
        if (!opts.formattedByTab[title] && headers) {
          opts.formattedByTab[title] = [[...headers]];
          return { sheetId: 999, created: true };
        }
        return {
          sheetId: opts.tabs.find((t) => t.title === title)?.sheetId ?? 999,
          created: false,
        };
      },
      batchUpdateCells: async (
        _id: string,
        sheetTitle: string,
        updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
      ) => {
        calls.batchUpdateCalls.push({ sheetTitle, updates });
        const grid = opts.formattedByTab[sheetTitle] ?? [];
        for (const u of updates) {
          while (grid.length < u.rowNumber) grid.push([]);
          const row = grid[u.rowNumber - 1] ?? [];
          while (row.length <= u.colIndex) row.push('');
          row[u.colIndex] = u.value;
          grid[u.rowNumber - 1] = row;
        }
        opts.formattedByTab[sheetTitle] = grid;
      },
      appendRows: async (
        _id: string,
        sheetTitle: string,
        rows: readonly (readonly (string | null)[])[],
        options?: { readonly startRow?: number },
      ) => {
        calls.appendCalls.push({ sheetTitle, rows, startRow: options?.startRow });
        const grid = opts.formattedByTab[sheetTitle] ?? [];
        for (const r of rows) {
          grid.push(r.map((c) => c ?? ''));
        }
        opts.formattedByTab[sheetTitle] = grid;
      },
    },
  } as unknown as PluginHostSdk;

  return { host, calls };
}

test('GoogleSheetsRestClient.readRanges chunks requests and preserves positional alignment', async () => {
  const requestedUrls: string[] = [];
  const mockFetch = (async (input: URL | RequestInfo) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    const parsed = new URL(url);
    const ranges = parsed.searchParams.getAll('ranges');
    const valueRanges = ranges.map((r, idx) =>
      r.includes('EMPTY') ? { range: r } : { range: r, values: [[`${r}_${idx}`]] },
    );
    return new Response(JSON.stringify({ valueRanges }), { status: 200 });
  }) as unknown as typeof fetch;

  const client = new GoogleSheetsRestClient(createMockOAuth(), mockFetch);
  assert.deepEqual(await client.readRanges('sp-1', []), []);

  const manyRanges = Array.from({ length: 45 }, (_, i) =>
    i === 1 ? "'EMPTY'!A2:A10" : `'Tab${i}'!A2:B10`,
  );
  const res = await client.readRanges('sp-1', manyRanges, {
    renderOption: 'FORMULA',
    majorDimension: 'COLUMNS',
  });
  assert.equal(requestedUrls.length, 2, '45 ranges should split into at least 2 batchGet requests');
  assert.ok(requestedUrls[0]?.includes('valueRenderOption=FORMULA'));
  assert.ok(requestedUrls[0]?.includes('majorDimension=COLUMNS'));
  assert.equal(res.length, 45);
  assert.deepEqual(res[1], []);
  assert.deepEqual(res[44], [["'Tab44'!A2:B10_4"]]);
});

test('GoogleSheetsRestClient retries mid-stream resp.text() abort for GET but never for appendRows', async () => {
  let getAttempt = 0;
  let appendAttempt = 0;
  const mockFetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      getAttempt += 1;
      if (getAttempt === 1) {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          body: null,
          text: async () => {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          },
        } as unknown as Response;
      }
      return new Response(JSON.stringify({ values: [['ID', 'URL']] }), { status: 200 });
    }
    appendAttempt += 1;
    return {
      status: 200,
      ok: true,
      headers: new Headers(),
      body: null,
      text: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const client = new GoogleSheetsRestClient(createMockOAuth(), mockFetch);
  const headers = await client.readHeaderRow('sp-1', '贴文库');
  assert.deepEqual(headers, ['ID', 'URL']);
  assert.equal(getAttempt, 2);

  await assert.rejects(() => client.appendRows('sp-1', '贴文库', [['a', 'b']]), /timeout/i);
  assert.equal(appendAttempt, 1, 'non-idempotent appendRows must never retry body timeout');
});

test('GoogleSheetsRestClient chunks large batchUpdateCells and appendRows by UTF-8 byte budget', async () => {
  const postBodies: string[] = [];
  const mockFetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
    postBodies.push(typeof init?.body === 'string' ? init.body : '');
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;

  const client = new GoogleSheetsRestClient(createMockOAuth(), mockFetch);
  const bigCell = '文'.repeat(48_000); // ~144KB UTF-8 each (within Sheets' 50k-char cell cap)
  await client.batchUpdateCells(
    'sp-1',
    'Tab1',
    Array.from({ length: 10 }, (_, idx) => ({
      rowNumber: idx + 2,
      colIndex: 0,
      value: bigCell,
    })),
  );
  assert.equal(
    postBodies.length,
    2,
    '10 x 144KB cells (~1.44MB) must split across 2 batchUpdate calls',
  );

  postBodies.length = 0;
  const bigRow = Array.from({ length: 6 }, () => bigCell); // ~864KB UTF-8 per row
  await client.appendRows('sp-1', 'Tab1', [bigRow, bigRow]);
  assert.equal(postBodies.length, 2, '2 x 864KB rows must split across 2 append calls');

  postBodies.length = 0;
  await client.batchUpdateCells('sp-1', 'Tab1', [
    { rowNumber: 2, colIndex: 0, value: '文'.repeat(80_000) },
  ]);
  const parsedClamp = JSON.parse(postBodies[0] ?? '{}') as {
    data?: Array<{ values?: string[][] }>;
  };
  const clampedCell = parsedClamp.data?.[0]?.values?.[0]?.[0] ?? '';
  assert.ok(
    clampedCell.length <= 50_000,
    'single cell > 50,000 chars must be clamped before Sheets API',
  );
});

test('sheets-kit coalesceColumnSpans, readSparseColumns, and createBufferedCellWriter', async () => {
  assert.deepEqual(coalesceColumnSpans([19, 2, 0, 1, 18, -1, 2]), [
    { startCol: 0, endCol: 2 },
    { startCol: 18, endCol: 19 },
  ]);
  assert.equal(
    parseSpreadsheetGid('https://docs.google.com/spreadsheets/d/x/edit#gid=991267961'),
    991267961,
  );
  assert.equal(parseColumnSpec('A'), 0);
  assert.equal(parseColumnSpec('ID'), null);

  const formattedByTab = {
    贴文库: [
      ['ID', 'URL', 'Ignore', 'Transcript'],
      ['p1', 'FB帖1', 'huge1', 'tr1'],
      ['p2', 'FB帖2', 'huge2', ''],
    ],
  };
  const formulaByTab = {
    贴文库: [
      ['ID', 'URL', 'Ignore', 'Transcript'],
      ['p1', '=HYPERLINK("https://fb.com/1","FB帖1")', 'huge1', 'tr1'],
      ['p2', 'https://fb.com/2', 'huge2', ''],
    ],
  };
  const { host, calls } = createNoFullReadHost({
    tabs: [{ sheetId: 991267961, title: '贴文库', rowCount: 6008, columnCount: 50 }],
    formattedByTab,
    formulaByTab,
  });

  // Out-of-bounds startRow short-circuits with 0 calls
  const emptyOob = await readSparseColumns({
    host,
    spreadsheetId: 'sp_1',
    sheetTitle: '贴文库',
    columns: [0],
    startRow: 7000,
    maxSheetRowCount: 6008,
  });
  assert.equal(emptyOob.lastRow, 6999);
  assert.equal(calls.rangeCalls.length, 0);

  // Sparse read fetches only A:B + D formatted and B formula
  const sparse = await readSparseColumns({
    host,
    spreadsheetId: 'sp_1',
    sheetTitle: '贴文库',
    columns: [0, 1, 3],
    formulaColumns: [1],
    startRow: 2,
    endRow: 6500,
    maxSheetRowCount: 6008,
  });
  assert.equal(sparse.lastRow, 3);
  assert.equal(sparse.getUrl(2, 1), 'https://fb.com/1');
  assert.equal(sparse.getUrl(3, 1), 'https://fb.com/2');
  assert.deepEqual(calls.rangeCalls[0]?.ranges, ["'贴文库'!A2:B6008", "'贴文库'!D2:D6008"]);
  assert.deepEqual(calls.rangeCalls[1]?.ranges, ["'贴文库'!B2:B6008"]);

  // Buffered writer batches up to threshold then flushes on force
  const writer = createBufferedCellWriter({
    host,
    spreadsheetId: 'sp_1',
    sheetTitle: '贴文库',
    defaultMinCells: 3,
  });
  writer.enqueue([{ rowNumber: 2, colIndex: 3, value: 'updated-1' }]);
  await writer.flush(false);
  assert.equal(calls.batchUpdateCalls.length, 0);
  writer.enqueue([{ rowNumber: 3, colIndex: 3, value: 'updated-2' }]);
  await writer.flush(true);
  assert.equal(calls.batchUpdateCalls.length, 1);
  assert.equal(calls.batchUpdateCalls[0]?.updates.length, 2);
});

test('All 3 plugins avoid full-table readSheetValues and fetch only headers / required columns', async () => {
  // 1. notebooklm-transcriber
  const nlmGrid: Record<string, string[][]> = {
    贴文库: [
      ['贴文ID', '贴文链接', '无用大列', '贴文音频文本', '贴文音频文本翻译'],
      ['id-1', 'https://fb.com/1', 'BIG_CELL', '', ''],
    ],
  };
  const nlmMock = createNoFullReadHost({
    tabs: [{ sheetId: 991267961, title: '贴文库', rowCount: 6008, columnCount: 5 }],
    formattedByTab: nlmGrid,
  });
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/sp_nlm/edit#gid=991267961';
  const nlmSettings = NotebookLmSettingsSchema.parse({ sheetUrl });

  const inspectedNlm = await inspectRegistrationSheet({
    host: nlmMock.host,
    spreadsheetUrlOrId: sheetUrl,
  });
  assert.equal(inspectedNlm.sheetTitle, '贴文库');
  assert.deepEqual(
    nlmMock.calls.rangeCalls[0]?.ranges,
    ["'贴文库'!1:2"],
    'inspectRegistrationSheet fetches only header rows 1:2',
  );

  nlmMock.calls.rangeCalls.length = 0;
  const regRes = await registerWorkspaceRowsToSheet({
    host: nlmMock.host,
    databaseUrl: sheetUrl,
    settings: nlmSettings,
    rows: [
      {
        rowId: 'r1',
        displayId: 'id-1',
        url: 'https://fb.com/1',
        provider: 'facebook',
        sourceId: '',
        notebookId: '',
        profileId: '',
        engineUsed: '',
        transcript: 'Tr1',
        translation: '译1',
        phase: 'done',
        translationPhase: 'done',
        error: '',
        registeredKey: '',
        locked: false,
        sortOrder: 0,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      {
        rowId: 'r2',
        displayId: 'id-new',
        url: 'https://fb.com/new',
        provider: 'facebook',
        sourceId: '',
        notebookId: '',
        profileId: '',
        engineUsed: '',
        transcript: 'Tr2',
        translation: '译2',
        phase: 'done',
        translationPhase: 'done',
        error: '',
        registeredKey: '',
        locked: false,
        sortOrder: 1,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
    ],
  });
  assert.equal(regRes.updatedCount, 1);
  assert.equal(regRes.appendedCount, 1);
  assert.deepEqual(
    nlmMock.calls.rangeCalls[1]?.ranges,
    ["'贴文库'!A2:A"],
    'When all rows have displayId, only ID column A is fetched',
  );

  await writeTranscriptResultToSheet({
    host: nlmMock.host,
    settings: nlmSettings,
    rowNumber: 2,
    postUrl: 'https://fb.com/1',
    transcript: 'UpdatedTr',
    translation: 'UpdatedZh',
  });

  // Clear transcript on row 2 to test loadTasksFromGoogleSheet sparse column load
  if (nlmGrid['贴文库']?.[1]) nlmGrid['贴文库'][1][3] = '';
  const loaded = await loadTasksFromGoogleSheet(nlmMock.host, nlmSettings);
  assert.equal(loaded.items.length, 1);
  assert.equal(loaded.items[0]?.rowNumber, 2);

  // 2. post-exporter
  const peGrid: Record<string, string[][]> = {
    目录: [['专页链接', '话题导出']],
    data: [['col1']],
    待下载: [['col2']],
    待整理文案: [['col3']],
    贴文库: [
      ['贴文ID', '贴文链接', '贴文信息', '忽略大列'],
      ['#p1', 'https://fb.com/p1', 'body', 'huge'],
    ],
    空子表: [],
    脚本工具: [['k']],
  };
  const peMock = createNoFullReadHost({
    tabs: [
      { sheetId: 1, title: '目录' },
      { sheetId: 2, title: 'data' },
      { sheetId: 3, title: '待下载' },
      { sheetId: 4, title: '待整理文案' },
      { sheetId: 991267961, title: '贴文库' },
      { sheetId: 5, title: '空子表' },
      { sheetId: 6, title: '脚本工具' },
    ],
    formattedByTab: peGrid,
  });
  const peInspect = await inspectSpreadsheetHeaders({
    host: peMock.host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/sp_pe/edit#gid=991267961',
  });
  assert.equal(peInspect.defaultTab.title, '贴文库');
  assert.equal(peInspect.tabs.length, 7);
  assert.equal(
    peMock.calls.rangeCalls.length,
    1,
    '7 tabs must be inspected in ONE values:batchGet call',
  );

  const samplePost: UnifiedPostRecord = {
    platform: 'facebook',
    postId: 'p2',
    postUrl: 'https://fb.com/p2',
    publishedAtIso: '2026-12-07T00:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-07T00:00:00.000Z'),
    imageUrls: [],
    hostedImageUrl: null,
    likesCount: 5,
    commentsCount: 1,
    sharesCount: 0,
    viewsCount: 0,
    contentText: 'hello',
    contentTextTranslated: '你好',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'a1',
    authorName: 'Author',
    sourceType: 'profile',
    sourceUrl: 'https://fb.com/page',
    rawPacketSource: 'test',
    capturedAtMs: Date.now(),
  };
  const emptySubWrite = await writePostsToSubSheetSmart({
    host: peMock.host,
    posts: [samplePost],
    preset: {
      id: 'std',
      name: 'std',
      isBuiltin: true,
      columns: [...STANDARD_17_COLUMNS],
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    spreadsheetId: 'sp_pe',
    sheetIdHint: 5,
    sheetNameHint: '空子表',
  });
  assert.equal(emptySubWrite.appendedCount, 1);
  assert.ok(
    (peGrid['空子表']?.[0]?.length ?? 0) > 5,
    'empty existing tab receives header row first',
  );

  const populatedWrite = await writePostsToGoogleSheet({
    host: peMock.host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/sp_pe/edit#gid=991267961',
    posts: [{ ...samplePost, postId: 'p1', postUrl: 'https://fb.com/p1' }, samplePost],
    columns: [
      { key: 'postId', header: '贴文ID' },
      { key: 'postUrl', header: '贴文链接' },
      { key: 'contentText', header: '贴文信息' },
    ],
  });
  assert.equal(populatedWrite.skippedDuplicateCount, 1);
  assert.equal(populatedWrite.appendedCount, 1);

  // 3. ai-studio-workbench (sparse classify & organize bounds + shared meta reuse)
  const aisGrid: Record<string, string[][]> = {
    分类目录: [
      ['分类', '示例', '对应分类'],
      ['祈祷', '阿门', '祈祷'],
    ],
    待整理文案: [
      [
        '贴文信息',
        '贴文信息翻译',
        '贴文OCR',
        '贴文OCR翻译',
        '贴文音频文本',
        '贴文音频文本翻译',
        '贴文类型',
        '整理外语文案',
        '整理中文文案',
        '超大无关列',
      ],
      ['post-a', '译a', '', '', '', '', '图文', 'done-my', 'done-zh', 'IGNORE_ME'],
      ['', '', '', '', '', '', '', '', '', 'IGNORE_ME'],
    ],
  };
  const aisMock = createNoFullReadHost({
    tabs: [
      { sheetId: 10, title: '分类目录', rowCount: 100, columnCount: 3 },
      { sheetId: 20, title: '待整理文案', rowCount: 3463, columnCount: 53 },
    ],
    formattedByTab: aisGrid,
  });
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-sheets-kit-'));
  const db = createSqliteWrapper(path.join(tmpDir, 'test.sqlite'));
  try {
    const store = new AiStudioStore(db);
    const orgCfg = OrganizerJobRequestSchema.parse({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sp_ais/edit#gid=20',
      startRow: 2,
      endRow: 3,
      skipDoneRows: true,
    });
    const orgJob = {
      id: 'job_org_1',
      kind: 'organize' as const,
      status: 'running' as const,
      config: orgCfg,
      sheetTitle: '',
      totalRows: 0,
      currentRow: 2,
      processedRows: 0,
      skippedRows: 0,
      failedRows: 0,
      message: '',
      lastError: null,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      finishedAtMs: null,
    };
    store.createJob(orgJob);
    const orgRuntime = {
      jobId: orgJob.id,
      controller: new AbortController(),
      activeProfiles: new Set<string>(),
      paused: false,
      pauseWaiters: [],
    };
    await executeOrganizeJobFlow(
      {
        host: aisMock.host,
        store,
        waitIfPaused: async () => {},
        runProfileWorker: async () => {},
        withProfileExecutor: async (_pid, _p, _s, w) =>
          w(async () => ({ ok: true, text: '[]', error: '', elapsedMs: 1 })),
      },
      orgJob.id,
      orgCfg,
      ['p1'],
      orgRuntime,
    );
    assert.equal(store.getJob(orgJob.id)?.status, 'completed');
    assert.equal(store.getJob(orgJob.id)?.skippedRows, 1);
    assert.equal(store.getJob(orgJob.id)?.totalRows, 1);
    assert.deepEqual(aisMock.calls.rangeCalls.at(-1)?.ranges, ["'待整理文案'!A2:I3"]);

    // Classify test sharing same workbook ID -> only 1 extra getSpreadsheetMeta call total
    const metaBeforeClassify = aisMock.calls.metaCalls;
    const clsCfg = ClassifierJobRequestSchema.parse({
      categorySpreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sp_ais/edit#gid=10',
      contentSpreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sp_ais/edit#gid=20',
      sourceColumn: 'A',
      targetColumn: 'H',
      startRow: 2,
      endRow: 3,
    });
    const clsJob = {
      ...orgJob,
      id: 'job_cls_1',
      kind: 'classify' as const,
      config: clsCfg,
    };
    store.createJob(clsJob);
    await executeClassifyJobFlow(
      {
        host: aisMock.host,
        store,
        waitIfPaused: async () => {},
        runProfileWorker: async () => {},
        withProfileExecutor: async (_pid, _p, _s, w) =>
          w(async () => ({ ok: true, text: '[]', error: '', elapsedMs: 1 })),
      },
      clsJob.id,
      clsCfg,
      ['p1'],
      orgRuntime,
    );
    assert.equal(
      aisMock.calls.metaCalls - metaBeforeClassify,
      1,
      'same-workbook classify reuses meta',
    );
    assert.equal(store.getJob(clsJob.id)?.status, 'completed');
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GoogleSheetsRestClient.appendRows honors explicit startRow anchor to avoid mid-table gaps', async () => {
  const urls: string[] = [];
  const mockFetch = (async (input: URL | RequestInfo) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;

  const client = new GoogleSheetsRestClient(createMockOAuth(), mockFetch);
  await client.appendRows('sp-1', '贴文库', [['#new_1']], { startRow: 5775 });
  assert.ok(
    decodeURIComponent(urls[0] ?? '').includes("'贴文库'!A5775:append"),
    `Expected explicit anchor A5775:append, got ${urls[0]}`,
  );
});

test('notebooklm registration prevents Col Z "a" collision, resolves A/S/T, matches row 5774, and anchors appends past gaps', async () => {
  assert.equal(parseColumnSpec('A · post_id / 贴文ID'), 0);
  assert.equal(parseColumnSpec('S · content / 缅文'), 18);
  assert.equal(parseColumnSpec('T · content_zh / 中文'), 19);
  assert.equal(parseColumnSpec('Z · a / A'), 25);
  assert.equal(parseColumnSpec('ID'), null);

  // Build realistic dual-header sheet where Col Z header is "a" (index 25),
  // row 5 is blank gap, and row 7 holds the real record.
  const row1 = Array.from({ length: 28 }, () => '');
  row1[0] = 'post_id';
  row1[1] = 'link';
  row1[18] = 'content';
  row1[19] = 'content_zh';
  row1[25] = 'a';
  row1[26] = 'b';
  row1[27] = 'c';

  const row2 = Array.from({ length: 28 }, () => '');
  row2[0] = '贴文ID';
  row2[1] = '贴文链接';
  row2[18] = '缅文';
  row2[19] = '中文';
  row2[25] = 'A';
  row2[26] = 'B';
  row2[27] = 'C';

  const grid: string[][] = [
    row1,
    row2,
    ['#111', 'https://fb.com/111'],
    ['#222', 'https://fb.com/222'],
    [], // mid-table blank gap (like Row 5258 in real 贴文库)
    ['#1555596109732506', 'https://fb.com/groups/1088761839749271/permalink/1555596109732506/'], // row 6
    ['#999', 'https://fb.com/999'], // row 7 (last populated row)
  ];

  const mock = createNoFullReadHost({
    tabs: [{ sheetId: 991267961, title: '贴文库', rowCount: 6008, columnCount: 50 }],
    formattedByTab: { 贴文库: grid },
  });
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/sp_real/edit#gid=991267961';
  const settings = NotebookLmSettingsSchema.parse({
    sheetUrl,
    sheetTab: '贴文库',
    idHeader: 'A',
    transcriptHeader: 'S',
    translationHeader: 'T',
  });

  const inspected = await inspectRegistrationSheet({
    host: mock.host,
    spreadsheetUrlOrId: sheetUrl,
    sheetTab: '贴文库',
  });
  assert.equal(inspected.secondaryHeaders.length > 0, true);
  assert.equal(inspected.columnOptions[0]?.colLetter, 'A');
  assert.equal(inspected.columnOptions[25]?.displayLabel, 'Z · a / A');

  mock.calls.rangeCalls.length = 0;
  const reg = await registerWorkspaceRowsToSheet({
    host: mock.host,
    databaseUrl: sheetUrl,
    settings,
    rows: [
      {
        rowId: 'r_match',
        displayId: '#1555596109732506',
        url: 'https://fb.com/groups/1088761839749271/permalink/1555596109732506/',
        provider: 'facebook',
        sourceId: '',
        notebookId: '',
        profileId: '',
        engineUsed: '',
        transcript: 'MY_TEXT',
        translation: 'ZH_TEXT',
        phase: 'done',
        translationPhase: 'done',
        error: '',
        registeredKey: '',
        locked: false,
        sortOrder: 0,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      {
        rowId: 'r_append',
        displayId: '#BRAND_NEW_ID',
        url: 'https://fb.com/brand_new',
        provider: 'facebook',
        sourceId: '',
        notebookId: '',
        profileId: '',
        engineUsed: '',
        transcript: 'NEW_MY',
        translation: 'NEW_ZH',
        phase: 'done',
        translationPhase: 'done',
        error: '',
        registeredKey: '',
        locked: false,
        sortOrder: 1,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
    ],
  });

  assert.deepEqual(reg.resolvedColumns, { idCol: 'A', transcriptCol: 'S', translationCol: 'T' });
  assert.deepEqual(mock.calls.rangeCalls[1]?.ranges, ["'贴文库'!A3:A"], 'Must read A3:A, never Z!');
  assert.equal(reg.updatedCount, 1, 'Row 6 must match exact #1555596109732506 via Col A');
  assert.equal(reg.appendedCount, 1);
  assert.equal(grid[5]?.[18], 'MY_TEXT', 'Row 6 Col S (index 18) must be updated in place');
  assert.equal(grid[5]?.[19], 'ZH_TEXT', 'Row 6 Col T (index 19) must be updated in place');
  assert.equal(
    mock.calls.appendCalls[0]?.startRow,
    8,
    'Must append strictly after last row 7, not gap row 5',
  );
});
