import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  PostPlatform,
} from '../src/shared/plugin-sdk.js';
import {
  PostLibraryBackfillService,
  type BackfillSimulatedProviders,
} from '../plugins/post-exporter/server/library-backfill-service.js';
import { PostLibraryBackfillStore } from '../plugins/post-exporter/server/library-backfill-store.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';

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

function sliceSheetMatrix(
  matrix: readonly (readonly string[])[],
  a1: string,
  majorDimension: 'ROWS' | 'COLUMNS',
): string[][] {
  const bang = a1.indexOf('!');
  const part = bang >= 0 ? a1.slice(bang + 1) : a1;
  const rowOnly = /^(\d+):(\d+)$/.exec(part);
  if (rowOnly?.[1] && rowOnly[2]) {
    const r1 = Number.parseInt(rowOnly[1], 10);
    const r2 = Number.parseInt(rowOnly[2], 10);
    const rows: string[][] = [];
    for (let r = r1; r <= r2; r += 1) rows.push([...(matrix[r - 1] ?? [])]);
    return rows;
  }
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?$/i.exec(part);
  if (!m?.[1] || !m[2]) return [];
  const c1 = colLettersToIndex(m[1]);
  const r1 = Number.parseInt(m[2], 10);
  const c2 = m[3] ? colLettersToIndex(m[3]) : c1;
  const r2 = m[4] ? Number.parseInt(m[4], 10) : m[3] ? Math.max(matrix.length, r1) : r1;
  if (majorDimension === 'COLUMNS') {
    const cols: string[][] = [];
    for (let c = c1; c <= c2; c += 1) {
      const colVals: string[] = [];
      for (let r = r1; r <= r2; r += 1) colVals.push(matrix[r - 1]?.[c] ?? '');
      cols.push(colVals);
    }
    return cols;
  }
  const rows: string[][] = [];
  for (let r = r1; r <= r2; r += 1) {
    const rowVals: string[] = [];
    for (let c = c1; c <= c2; c += 1) rowVals.push(matrix[r - 1]?.[c] ?? '');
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
  '贴文音频文本',
  '贴文音频文本翻译',
] as const;

const COL = {
  postId: 0,
  postUrl: 1,
  publishedAt: 2,
  postType: 3,
  likes: 4,
  comments: 5,
  views: 6,
  content: 7,
  contentZh: 8,
  audio: 9,
  audioZh: 10,
} as const;

interface SheetMem {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly title: string;
  formattedRows: string[][];
  formulaRows: string[][];
}

function makeSubRow(opts: {
  readonly postId: string;
  readonly postUrl?: string;
  readonly publishedAt?: string;
  readonly postType?: string;
  readonly likes?: string;
  readonly comments?: string;
  readonly views?: string;
  readonly content?: string;
  readonly contentZh?: string;
  readonly audio?: string;
  readonly audioZh?: string;
}): string[] {
  return [
    opts.postId,
    opts.postUrl ?? `https://www.youtube.com/watch?v=${opts.postId.replace('#', '')}`,
    opts.publishedAt ?? '2026-12-10 10:00:00',
    opts.postType ?? '视频',
    opts.likes ?? '120',
    opts.comments ?? '15',
    opts.views ?? '2400',
    opts.content ?? `Original body for ${opts.postId}`,
    opts.contentZh ?? '',
    opts.audio ?? '',
    opts.audioZh ?? '',
  ];
}

function cloneMatrix(m: readonly (readonly string[])[]): string[][] {
  return m.map((r) => [...r]);
}

interface BackfillFixture {
  readonly rawDb: DatabaseSync;
  readonly db: PluginSqliteDatabase;
  readonly accountScope: string;
  readonly masterSheet: SheetMem;
  readonly subSheet: SheetMem;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly syncService: PostLibrarySyncService;
  readonly quotaScheduler: AccountSheetsQuotaScheduler;
  readonly writeService: PostLibraryWriteService;
  readonly backfillService: PostLibraryBackfillService;
  readonly directoryId: string;
  readonly pageId: string;
  readonly host: PluginHostSdk;
  readonly setAuthorizedEmail: (email: string | null) => void;
  readonly readRangesLog: Array<{
    readonly ranges: readonly string[];
    readonly renderOption: string;
  }>;
  readonly writeCallsLog: Array<{
    readonly spreadsheetId: string;
    readonly sheetName: string;
    readonly valueInputOption: string;
    readonly updates: ReadonlyArray<{
      readonly rowNumber: number;
      readonly colIndex: number;
      readonly value: string;
    }>;
  }>;
  readonly routes: Map<
    string,
    (req: {
      readonly method: string;
      readonly path: string;
      readonly query: Record<string, string>;
      readonly body: unknown;
    }) => Promise<unknown> | unknown
  >;
}

async function createBackfillFixture(options?: {
  readonly subRows?: string[][];
  readonly subFormulaRows?: string[][];
  readonly headers?: string[];
  readonly platform?: PostPlatform;
  readonly providers?: BackfillSimulatedProviders;
  readonly sandboxEnabled?: boolean;
  readonly quotaScheduler?: AccountSheetsQuotaScheduler;
  readonly nowProvider?: () => number;
  readonly chunkMaxCells?: number;
  readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
  readonly onBatchUpdateCells?: (
    sheet: SheetMem,
    updates: ReadonlyArray<{
      readonly rowNumber: number;
      readonly colIndex: number;
      readonly value: string;
    }>,
    applyDefault: () => void,
  ) => Promise<void> | void;
  readonly useRealRestClient?: boolean;
  readonly onRestFetch?: (
    url: string,
    init: RequestInit | undefined,
    defaultHandler: () => Promise<Response>,
  ) => Promise<Response>;
}): Promise<BackfillFixture> {
  let authorizedEmail: string | null = 'stage2b-tester@example.com';
  const accountScope = computeAccountScopeHash(authorizedEmail);
  const masterId = 'STAGE2B_MASTER_1';
  const subId = 'STAGE2B_SUB_1';
  const headers = options?.headers ? [...options.headers] : [...SUB_HEADERS];
  const initialSubFormatted = [
    [...headers],
    ...(options?.subRows
      ? cloneMatrix(options.subRows)
      : [makeSubRow({ postId: '#P001' }), makeSubRow({ postId: '#P002' })]),
  ];
  const initialSubFormula = options?.subFormulaRows
    ? [[...headers], ...cloneMatrix(options.subFormulaRows)]
    : cloneMatrix(initialSubFormatted);

  const masterSheet: SheetMem = {
    spreadsheetId: masterId,
    sheetId: 0,
    title: '目录',
    formattedRows: [
      ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.youtube.com/@stage2b_demo',
        'Stage 2B Demo Page',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
        '2026-12-01',
        String(initialSubFormatted.length - 1),
      ],
    ],
    formulaRows: [
      ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.youtube.com/@stage2b_demo',
        'Stage 2B Demo Page',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
        '2026-12-01',
        String(initialSubFormatted.length - 1),
      ],
    ],
  };

  const subSheet: SheetMem = {
    spreadsheetId: subId,
    sheetId: 0,
    title: '贴文库',
    formattedRows: initialSubFormatted,
    formulaRows: initialSubFormula,
  };

  const byId = new Map<string, SheetMem>([
    [masterId, masterSheet],
    [subId, subSheet],
  ]);

  const readRangesLog: BackfillFixture['readRangesLog'] = [];
  const writeCallsLog: BackfillFixture['writeCallsLog'] = [];

  const applyCellUpdatesToSheet = (
    sheet: SheetMem,
    updates: ReadonlyArray<{
      readonly rowNumber: number;
      readonly colIndex: number;
      readonly value: string;
    }>,
  ) => {
    for (const u of updates) {
      while (sheet.formattedRows.length < u.rowNumber) sheet.formattedRows.push([]);
      while (sheet.formulaRows.length < u.rowNumber) sheet.formulaRows.push([]);
      const fRow = sheet.formattedRows[u.rowNumber - 1];
      const fmRow = sheet.formulaRows[u.rowNumber - 1];
      if (fRow) fRow[u.colIndex] = u.value;
      if (fmRow) fmRow[u.colIndex] = u.value;
    }
  };

  let sheetsFacade: PluginGoogleSheetsFacade;

  if (options?.useRealRestClient) {
    const defaultFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const idMatch = /\/v4\/spreadsheets\/([^/:?]+)/.exec(parsed.pathname);
      const sheetIdStr = idMatch?.[1] ?? '';
      const sheet = byId.get(sheetIdStr);
      if (!sheet) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
      }

      if (method === 'GET' && parsed.pathname.endsWith(`/v4/spreadsheets/${sheetIdStr}`)) {
        return new Response(
          JSON.stringify({
            spreadsheetId: sheet.spreadsheetId,
            properties: { title: sheet.title },
            sheets: [
              {
                properties: {
                  sheetId: sheet.sheetId,
                  title: sheet.title,
                  gridProperties: {
                    rowCount: Math.max(sheet.formattedRows.length + 10, 100),
                    columnCount: Math.max(headers.length + 5, 20),
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'GET' && parsed.pathname.endsWith('/values:batchGet')) {
        const ranges = parsed.searchParams.getAll('ranges');
        const renderOption = parsed.searchParams.get('valueRenderOption') ?? 'FORMATTED_VALUE';
        const major = (parsed.searchParams.get('majorDimension') ?? 'ROWS') as 'ROWS' | 'COLUMNS';
        readRangesLog.push({ ranges, renderOption });
        const src = renderOption === 'FORMULA' ? sheet.formulaRows : sheet.formattedRows;
        return new Response(
          JSON.stringify({
            spreadsheetId: sheet.spreadsheetId,
            valueRanges: ranges.map((r) => ({
              range: r,
              majorDimension: major,
              values: sliceSheetMatrix(src, r, major),
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'GET' && parsed.pathname.includes('/values/')) {
        const encoded = parsed.pathname.split('/values/')[1] ?? '';
        const range = decodeURIComponent(encoded);
        const renderOption = parsed.searchParams.get('valueRenderOption') ?? 'FORMATTED_VALUE';
        const src = renderOption === 'FORMULA' ? sheet.formulaRows : sheet.formattedRows;
        return new Response(
          JSON.stringify({
            range,
            majorDimension: 'ROWS',
            values: sliceSheetMatrix(src, range, 'ROWS'),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && parsed.pathname.endsWith('/values:batchUpdate')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          valueInputOption?: string;
          data?: Array<{ range: string; values: string[][] }>;
        };
        const updates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
        for (const item of body.data ?? []) {
          const bang = item.range.indexOf('!');
          const part = bang >= 0 ? item.range.slice(bang + 1) : item.range;
          const m = /^([A-Z]+)(\d+)/i.exec(part);
          if (m?.[1] && m[2]) {
            updates.push({
              colIndex: colLettersToIndex(m[1]),
              rowNumber: Number.parseInt(m[2], 10),
              value: String(item.values?.[0]?.[0] ?? ''),
            });
          }
        }
        writeCallsLog.push({
          spreadsheetId: sheet.spreadsheetId,
          sheetName: sheet.title,
          valueInputOption: body.valueInputOption ?? 'RAW',
          updates,
        });
        applyCellUpdatesToSheet(sheet, updates);
        return new Response(
          JSON.stringify({
            spreadsheetId: sheet.spreadsheetId,
            totalUpdatedCells: updates.length,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ error: { message: 'unhandled mock endpoint' } }), {
        status: 500,
      });
    };

    const restClient = new GoogleSheetsRestClient(
      {
        getValidAccessToken: async () => 'mock-access-token',
        getStatus: () => ({
          authorized: Boolean(authorizedEmail),
          authorizedEmail,
          lastError: authorizedEmail ? null : 'revoked',
          scopes: [],
        }),
        forceRefreshAccessToken: async () => 'mock-access-token',
      } as never,
      async (input, init) => {
        const url = String(input);
        if (options.onRestFetch) {
          return options.onRestFetch(url, init, () => defaultFetch(url, init));
        }
        return defaultFetch(url, init);
      },
    );

    sheetsFacade = {
      status: async () => ({
        authorized: Boolean(authorizedEmail),
        authorizedEmail,
        lastError: authorizedEmail ? null : 'revoked',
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
      readRanges: (id, ranges, opts) => restClient.readRanges(id, ranges, opts),
      ensureSheetTab: async () => {
        throw Error('UNEXPECTED_ENSURE_TAB');
      },
      createSpreadsheet: async () => {
        throw Error('UNEXPECTED_CREATE');
      },
      batchUpdateCells: (id, name, updates, opts) =>
        restClient.batchUpdateCells(id, name, updates, opts),
      appendRows: (id, name, rows, opts) => restClient.appendRows(id, name, rows, opts),
    };
  } else {
    sheetsFacade = {
      status: async () => ({
        authorized: Boolean(authorizedEmail),
        authorizedEmail,
        lastError: authorizedEmail ? null : 'revoked',
      }),
      parseSpreadsheetId: (raw) => {
        const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (id) => {
        const sheet = byId.get(id);
        if (!sheet) throw Error(`NOT_FOUND: ${id}`);
        return {
          spreadsheetId: sheet.spreadsheetId,
          title: sheet.title,
          sheets: [
            {
              sheetId: sheet.sheetId,
              title: sheet.title,
              rowCount: Math.max(sheet.formattedRows.length + 10, 100),
              columnCount: Math.max(headers.length + 5, 20),
            },
          ],
        };
      },
      readSheetValues: async (id, _name) => {
        const sheet = byId.get(id);
        if (!sheet) throw Error(`NOT_FOUND: ${id}`);
        return {
          formattedRows: cloneMatrix(sheet.formattedRows),
          formulaRows: cloneMatrix(sheet.formulaRows),
        };
      },
      readHeaderRow: async (id, _name) => {
        const sheet = byId.get(id);
        return [...(sheet?.formattedRows[0] ?? [])];
      },
      readRanges: async (id, ranges, opts) => {
        const sheet = byId.get(id);
        if (!sheet) throw Error(`NOT_FOUND: ${id}`);
        const renderOption = opts?.renderOption ?? 'FORMATTED_VALUE';
        const major = opts?.majorDimension ?? 'ROWS';
        readRangesLog.push({ ranges: [...ranges], renderOption });
        const src = renderOption === 'FORMULA' ? sheet.formulaRows : sheet.formattedRows;
        return ranges.map((r) => sliceSheetMatrix(src, r, major));
      },
      ensureSheetTab: async () => {
        throw Error('UNEXPECTED_ENSURE_TAB');
      },
      createSpreadsheet: async () => {
        throw Error('UNEXPECTED_CREATE');
      },
      batchUpdateCells: async (id, name, updates, opts) => {
        const sheet = byId.get(id);
        if (!sheet) throw Error(`NOT_FOUND: ${id}`);
        writeCallsLog.push({
          spreadsheetId: id,
          sheetName: name,
          valueInputOption: opts?.valueInputOption ?? 'RAW',
          updates: updates.map((u) => ({ ...u })),
        });
        const applyDefault = () => applyCellUpdatesToSheet(sheet, updates);
        if (options?.onBatchUpdateCells) {
          await options.onBatchUpdateCells(sheet, updates, applyDefault);
        } else {
          applyDefault();
        }
        return { updatedCells: updates.length };
      },
      appendRows: async () => {
        throw Error('BACKFILL_MUST_NEVER_APPEND');
      },
    };
  }

  const rawDb = new DatabaseSync(':memory:');
  const db = wrapSqlite(rawDb);
  const routes = new Map<
    string,
    (req: {
      readonly method: string;
      readonly path: string;
      readonly query: Record<string, string>;
      readonly body: unknown;
    }) => Promise<unknown> | unknown
  >();

  const host = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: 'C:/tmp/stage2b-test',
    signal: new AbortController().signal,
    log: () => {},
    events: { emit: () => {} },
    http: {
      registerRoute: (method: string, routePath: string, handler: (req: never) => unknown) => {
        routes.set(`${method.toUpperCase()} ${routePath}`, handler as never);
      },
    },
    storage: { openSqlite: () => db },
    googleSheets: sheetsFacade,
  } as unknown as PluginHostSdk;

  const legacyStore = new PostExporterStore(db);
  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const backfillStore = new PostLibraryBackfillStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
  const thumbProxy = new LibraryThumbProxy('C:/tmp/stage2b-test', metrics);
  const sandbox = new Stage2ASandboxGuard(
    'C:/tmp/stage2b-test',
    options?.sandboxEnabled === false
      ? null
      : {
          version: 1,
          enabled: true,
          allowedAccountScope: accountScope,
          allowedAccountEmailMasked: 'st***@example.com',
          masterSpreadsheetId: masterId,
          masterSheetGid: 0,
          allowedSubSheets: [{ spreadsheetId: subId, sheetGid: 0, label: '贴文库' }],
          label: 'Stage 2B 模拟测试副本',
        },
  );
  const quotaScheduler = options?.quotaScheduler ?? new AccountSheetsQuotaScheduler();
  const writeService = new PostLibraryWriteService(
    host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    { quotaScheduler, ...(options?.nowProvider ? { nowProvider: options.nowProvider } : {}) },
  );
  const backfillService = new PostLibraryBackfillService(
    host,
    libraryStore,
    writeStore,
    backfillStore,
    sandbox,
    metrics,
    quotaScheduler,
    {
      ...(options?.providers ? { providers: options.providers } : {}),
      ...(options?.nowProvider ? { nowProvider: options.nowProvider } : {}),
      ...(options?.chunkMaxCells !== undefined ? { chunkMaxCells: options.chunkMaxCells } : {}),
      ...(options?.rateLimitBackoffMs ? { rateLimitBackoffMs: options.rateLimitBackoffMs } : {}),
    },
  );

  registerLibraryRoutes({
    host,
    libraryStore,
    syncService,
    thumbProxy,
    metrics,
    legacyStore,
    isLegacyRunning: () => false,
    writeStore,
    sandbox,
    writeService,
    backfillService,
  });

  const dir = await syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
    sheetName: '目录',
    syncNow: true,
  });
  const pages = libraryStore.listPages({ accountScope, directoryId: dir.id });
  const page = pages[0];
  if (!page) throw Error('FIXTURE_PAGE_MISSING');
  await syncService.syncPageSubSheet(accountScope, page.id);
  readRangesLog.length = 0;
  writeCallsLog.length = 0;

  return {
    rawDb,
    db,
    accountScope,
    masterSheet,
    subSheet,
    libraryStore,
    writeStore,
    backfillStore,
    sandbox,
    metrics,
    syncService,
    quotaScheduler,
    writeService,
    backfillService,
    directoryId: dir.id,
    pageId: page.id,
    host,
    setAuthorizedEmail: (email: string | null) => {
      authorizedEmail = email;
    },
    readRangesLog,
    writeCallsLog,
    routes,
  };
}

describe('Stage 2B Targeted Backfill — 2B-3 Local Acceptance Matrix', () => {
  it('1. 50,56 under reversed sort/filter/pagination: ONLY rows 50 & 56 target cells modified, rows 51-55 & all other columns byte-for-byte unchanged, master untouched', async () => {
    const subRows: string[][] = [];
    for (let sheetRow = 2; sheetRow <= 65; sheetRow += 1) {
      subRows.push(
        makeSubRow({
          postId: `#R${String(sheetRow).padStart(3, '0')}`,
          publishedAt: `2026-12-${String(((sheetRow - 2) % 28) + 1).padStart(2, '0')} 09:00:00`,
          likes: String(sheetRow * 10),
          comments: String(sheetRow),
          views: String(sheetRow * 100),
          content: `Body line ${sheetRow}`,
          contentZh: '',
          audio: '',
          audioZh: '',
        }),
      );
    }

    const fix = await createBackfillFixture({ subRows });
    const beforeSub = cloneMatrix(fix.subSheet.formattedRows);
    const beforeMaster = cloneMatrix(fix.masterSheet.formattedRows);

    // Query local index in reversed order + filter + pagination (proving UI sort/filter/page never shifts row numbers!)
    const page2Reversed = fix.libraryStore.queryPosts({
      accountScope: fix.accountScope,
      directoryId: fix.directoryId,
      pageId: fix.pageId,
      filter: 'missing_zh',
      sort: 'likes_desc',
      offset: 20,
      limit: 10,
    });
    expect(page2Reversed.posts.length).toBe(10);

    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '50,56',
      fieldGroup: 'zh',
    });

    expect(preview.selectedCount).toBe(2);
    expect(preview.actionablePostCount).toBe(2);
    expect(preview.plannedCellCount).toBe(2);
    expect(preview.actionableRowNumbers).toEqual([50, 56]);
    expect(fix.writeCallsLog.length).toBe(0);
    // Verify sparse read did NOT request rows 51-55 data spans
    const requestedRowRanges = fix.readRangesLog.flatMap((entry) => entry.ranges);
    expect(requestedRowRanges.some((r) => /51:/.test(r) || /:.*55$/.test(r))).toBe(false);

    const completed = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });

    expect(completed.status).toBe('completed');
    expect(completed.subsheetStatus).toBe('confirmed');
    expect(completed.masterStatus).toBe('skipped');
    expect(completed.newlyAddedPostIds).toEqual([]);
    expect(completed.backfillSummary?.confirmedPostCount).toBe(2);
    expect(completed.backfillSummary?.confirmedCellCount).toBe(2);
    expect(completed.backfillSummary?.backfilledPostIds).toEqual(['#R050', '#R056']);

    // Assert every single write call used RAW and ONLY touched sub-sheet rows 50 & 56 column contentZh
    expect(fix.writeCallsLog.length).toBe(1);
    expect(fix.writeCallsLog[0]?.valueInputOption).toBe('RAW');
    expect(fix.writeCallsLog[0]?.spreadsheetId).toBe(fix.subSheet.spreadsheetId);

    // Master sheet byte-for-byte unchanged
    expect(fix.masterSheet.formattedRows).toEqual(beforeMaster);

    // Sub-sheet: ONLY rows 50 & 56 col contentZh changed; rows 51-55 & every other cell byte-for-byte unchanged!
    for (let r = 1; r <= fix.subSheet.formattedRows.length; r += 1) {
      const beforeRow = beforeSub[r - 1] ?? [];
      const afterRow = fix.subSheet.formattedRows[r - 1] ?? [];
      for (let c = 0; c < SUB_HEADERS.length; c += 1) {
        if ((r === 50 || r === 56) && c === COL.contentZh) {
          expect(afterRow[c]).toBe(`[模拟中文文案:sim_google] Body line ${r}`);
        } else {
          expect(afterRow[c]).toBe(beforeRow[c]);
        }
      }
    }

    // Local SQLite mirror updated surgically without altering engagement metrics or master count
    const localPosts = fix.libraryStore.getAllPostsForPage(fix.accountScope, fix.pageId);
    const local50 = localPosts.find((p) => p.sheetRowNumber === 50);
    const local51 = localPosts.find((p) => p.sheetRowNumber === 51);
    expect(local50?.contentTextZh).toBe('[模拟中文文案:sim_google] Body line 50');
    expect(local50?.likesCount).toBe(500);
    expect(local51?.contentTextZh).toBe('');
  });

  it('2. 50-56,56,61 with header row, invalid tokens, unknown rows, missing/duplicate ID, invalid URL, ambiguous columns & single-use/expiry/replay guards', async () => {
    const subRows: string[][] = [];
    for (let r = 2; r <= 62; r += 1) {
      if (r === 52) {
        // Missing postId
        subRows.push(makeSubRow({ postId: '', content: 'no id' }));
      } else if (r === 53 || r === 54) {
        // Duplicate postId
        subRows.push(makeSubRow({ postId: '#DUP53', content: `dup ${r}` }));
      } else if (r === 55) {
        // Invalid URL
        subRows.push(
          makeSubRow({ postId: '#BADURL55', postUrl: 'not-a-valid-url', content: 'bad url' }),
        );
      } else if (r === 61) {
        // Empty row in sheet
        subRows.push(Array(SUB_HEADERS.length).fill(''));
      } else {
        subRows.push(makeSubRow({ postId: `#P${r}`, content: `Text ${r}` }));
      }
    }

    let nowMs = Date.parse('2026-12-14T08:00:00Z');
    const fix = await createBackfillFixture({ subRows, nowProvider: () => nowMs });

    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '1, 50-56, 56, 61, 999, bad-token',
      fieldGroup: 'zh',
    });

    // Deduplicated: 56 appears only once!
    expect(preview.actionableRowNumbers).toEqual([50, 51, 56]);
    expect(preview.actionablePostCount).toBe(3);
    expect(preview.rejectedHeaderRowNumbers).toEqual([1]);
    expect(preview.invalidTokens).toEqual(['bad-token']);
    expect(preview.unloadedRowNumbers).toEqual([61, 999]);

    const byRow = new Map(preview.rows.map((r) => [r.rowNumber, r]));
    expect(byRow.get(1)?.status).toBe('rejected_header');
    expect(byRow.get(52)?.status).toBe('conflict_unreliable_id');
    expect(byRow.get(53)?.status).toBe('conflict_duplicate');
    expect(byRow.get(54)?.status).toBe('conflict_duplicate');
    expect(byRow.get(55)?.status).toBe('conflict_missing_url');
    expect(byRow.get(61)?.status).toBe('unloaded');
    expect(byRow.get(999)?.status).toBe('unloaded');

    // Options mismatch rejected
    await expect(
      fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: 'tampered-fingerprint',
      }),
    ).rejects.toThrow(/PREVIEW_OPTIONS_CHANGED/);

    // Expired preview rejected
    nowMs += 31 * 60_000;
    await expect(
      fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      }),
    ).rejects.toThrow(/PREVIEW_EXPIRED/);

    // Fresh preview -> start succeeds -> replay rejected; only confirmed rows [50,51,56] enter targets table!
    const fresh = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '1, 50-56, 56, 61, 999, bad-token',
      fieldGroup: 'zh',
    });
    const run = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: fresh.preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: fresh.preview.optionsFingerprint,
    });
    expect(run.status).toBe('completed');
    const persistedTargets = fix.backfillStore.listTargets(fix.accountScope, run.id);
    expect(persistedTargets.map((t) => t.sheetRowNumber)).toEqual([50, 51, 56]);

    // Replay rejected!
    await expect(
      fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: fresh.preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: fresh.preview.optionsFingerprint,
      }),
    ).rejects.toThrow(/PREVIEW_ALREADY_CONSUMED/);

    // Ambiguous duplicate column headers block queueing cleanly
    const ambFix = await createBackfillFixture({
      headers: [...SUB_HEADERS, '贴文信息翻译'],
      subRows: [[...makeSubRow({ postId: '#AMB1' }), '']],
    });
    const ambPreview = await ambFix.backfillService.previewTargetedBackfill({
      accountScope: ambFix.accountScope,
      pageId: ambFix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2',
      fieldGroup: 'zh',
    });
    expect(ambPreview.preview.actionablePostCount).toBe(0);
    expect(ambPreview.preview.columnDriftReason).toMatch(/歧义/);
    expect(ambPreview.preview.rows[0]?.status).toBe('conflict_column');
  });

  it('3. Missing audio translation only, missing zh only, all-complete (including literal "0"), and no-audio-track: exact service call & cell write counts', async () => {
    const calls = { audioTranscribe: 0, audioTranslate: 0, zhTranslate: 0 };
    const providers: BackfillSimulatedProviders = {
      transcribeAudio: async ({ target }) => {
        calls.audioTranscribe += 1;
        if (target.postId === '#NOAUDIO_RUNTIME') {
          return { status: 'no_audio_track', reason: '视频流检测无音轨，跳过' };
        }
        return { status: 'ok', text: `TRANSCRIPT:${target.postId}` };
      },
      translateText: async ({ kind, sourceText }) => {
        if (kind === 'audio_zh') calls.audioTranslate += 1;
        else calls.zhTranslate += 1;
        return { text: `ZH(${kind}):${sourceText}` };
      },
    };

    const subRows = [
      // Row 2: existing audioText, missing audioTextTranslated, existing contentZh -> reuse transcript (0 transcribe, 1 audioTranslate, 1 cell)
      makeSubRow({
        postId: '#REUSE_AUDIO',
        postType: '视频',
        content: 'Src 2',
        contentZh: '已有中文 2',
        audio: 'Existing English transcript',
        audioZh: '',
      }),
      // Row 3: missing zh only, audio already complete -> 0 audio calls, 1 zhTranslate, 1 cell
      makeSubRow({
        postId: '#ONLY_ZH',
        postType: '视频',
        content: 'Need zh 3',
        contentZh: '',
        audio: 'Audio 3',
        audioZh: '已有音频译文 3',
      }),
      // Row 4: all complete (with literal '0' in contentZh!) -> 0 calls, 0 writes, '0' preserved!
      makeSubRow({
        postId: '#COMPLETE_ZERO',
        postType: '视频',
        content: 'Has zero zh',
        contentZh: '0',
        audio: 'Audio 4',
        audioZh: '音频译文 4',
      }),
      // Row 5: non-video图文 with existing zh -> not_applicable for audio -> 0 calls, 0 writes
      makeSubRow({
        postId: '#PHOTO_NO_AUDIO',
        postType: '图文',
        postUrl: 'https://www.facebook.com/page/posts/555',
        content: 'Photo body',
        contentZh: '已有图文中文',
        audio: '',
        audioZh: '',
      }),
      // Row 6: video post that turns out to have no audio track at runtime -> 1 transcribe, 0 audioTranslate, 0 writes!
      makeSubRow({
        postId: '#NOAUDIO_RUNTIME',
        postType: '视频',
        content: 'Silent video',
        contentZh: '静音视频中文',
        audio: '',
        audioZh: '',
      }),
    ];

    const fix = await createBackfillFixture({ subRows, providers });

    // 3A. Run `both` across rows 2-6
    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2-6',
      fieldGroup: 'both',
    });

    // Rows 2, 3, 6 are actionable (row 4 complete, row 5 non-video skip); no double counting!
    expect(preview.selectedCount).toBe(5);
    expect(preview.actionablePostCount).toBe(3);
    expect(preview.audioProcessCount).toBe(2); // rows 2 & 6
    expect(preview.audioTranscribeCount).toBe(1); // ONLY row 6 (row 2 reuses transcript!)
    expect(preview.audioTranslateCount).toBe(2); // rows 2 & 6
    expect(preview.zhTranslateCount).toBe(1); // row 3
    expect(preview.plannedCellCount).toBe(4); // row2(1) + row3(1) + row6(2)

    const done = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });

    expect(done.status).toBe('completed');
    expect(calls).toEqual({ audioTranscribe: 1, audioTranslate: 1, zhTranslate: 1 });
    expect(done.backfillSummary?.serviceCalls).toMatchObject({
      ...calls,
      simulated: true,
      breakdown: {
        audioTranscribe: { attempts: 1, succeeded: 1, failed: 0, reused: 1 },
        audioTranslate: { attempts: 1, succeeded: 1, failed: 0, reused: 0 },
        zhTranslate: { attempts: 1, succeeded: 1, failed: 0, reused: 0 },
      },
    });
    expect(done.backfillSummary?.confirmedCellCount).toBe(2); // ONLY row2 audioZh + row3 contentZh!
    expect(done.backfillSummary?.skippedFieldCount).toBe(2); // row6 audio_transcript + audio_zh skipped (no audio track)

    // Verify exact cell contents and literal '0' untouched
    expect(fix.subSheet.formattedRows[1]?.[COL.audio]).toBe('Existing English transcript');
    expect(fix.subSheet.formattedRows[1]?.[COL.audioZh]).toBe(
      'ZH(audio_zh):Existing English transcript',
    );
    expect(fix.subSheet.formattedRows[2]?.[COL.contentZh]).toBe('ZH(zh):Need zh 3');
    expect(fix.subSheet.formattedRows[3]?.[COL.contentZh]).toBe('0');
    expect(fix.subSheet.formattedRows[4]?.[COL.audio]).toBe('');
    expect(fix.subSheet.formattedRows[5]?.[COL.audio]).toBe('');
    expect(fix.subSheet.formattedRows[5]?.[COL.audioZh]).toBe('');

    // 3B. Re-preview on all-complete rows (rows 2, 3, 4, 5) -> 0 actionable, 0 service calls, 0 writes!
    const callsBefore = { ...calls };
    const writesBefore = fix.writeCallsLog.length;
    const allCompletePreview = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2-5',
      fieldGroup: 'both',
    });
    expect(allCompletePreview.preview.actionablePostCount).toBe(0);
    expect(allCompletePreview.preview.plannedCellCount).toBe(0);
    await expect(
      fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: allCompletePreview.preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: allCompletePreview.preview.optionsFingerprint,
      }),
    ).rejects.toThrow(/BACKFILL_NO_ACTIONABLE_TARGETS/);
    expect(calls).toEqual(callsBefore);
    expect(fix.writeCallsLog.length).toBe(writesBefore);
  });

  it('4. Human edit, row reorder, duplicate ID, source mutation, and empty-string formula =IF(...) injected at ALL 3 stages (after preview, during generation, during quota wait) preserve human values with 0 overwrites', async () => {
    const injectFiveMutations = (subSheet: SheetMem) => {
      // Row 2: human edited translation
      subSheet.formattedRows[1]![COL.contentZh] = '人工精修中文译文';
      subSheet.formulaRows[1]![COL.contentZh] = '人工精修中文译文';
      // Row 3 & Row 4: reordered / swapped row identities!
      const tmpF = subSheet.formattedRows[2]!;
      subSheet.formattedRows[2] = subSheet.formattedRows[3]!;
      subSheet.formattedRows[3] = tmpF;
      const tmpFm = subSheet.formulaRows[2]!;
      subSheet.formulaRows[2] = subSheet.formulaRows[3]!;
      subSheet.formulaRows[3] = tmpFm;
      // Row 5: duplicate ID introduced in row 8
      subSheet.formattedRows.push(makeSubRow({ postId: '#M005', content: 'External dup' }));
      subSheet.formulaRows.push(makeSubRow({ postId: '#M005', content: 'External dup' }));
      // Row 6: source contentText mutated!
      subSheet.formattedRows[5]![COL.content] = 'Updated source text after preview';
      subSheet.formulaRows[5]![COL.content] = 'Updated source text after preview';
      // Row 7: empty-string-returning formula injected into blank translation cell!
      subSheet.formattedRows[6]![COL.contentZh] = '';
      subSheet.formulaRows[6]![COL.contentZh] = '=IF(A7="","","")';
    };

    const makeSevenRows = () => [
      makeSubRow({ postId: '#M002', content: 'Src 2' }),
      makeSubRow({ postId: '#M003', content: 'Src 3' }),
      makeSubRow({ postId: '#M004', content: 'Src 4' }),
      makeSubRow({ postId: '#M005', content: 'Src 5' }),
      makeSubRow({ postId: '#M006', content: 'Src 6' }),
      makeSubRow({ postId: '#M007', content: 'Src 7' }),
    ];

    // Phase 4A: Inject AFTER preview, BEFORE start (using `selected` mode!)
    {
      const fix = await createBackfillFixture({ subRows: makeSevenRows() });
      const allIds = fix.libraryStore
        .getAllPostsForPage(fix.accountScope, fix.pageId)
        .map((p) => p.id);
      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'selected',
        selectedPostRowIds: allIds,
        rowSpec: '',
        fieldGroup: 'zh',
      });
      expect(preview.actionablePostCount).toBe(6);

      injectFiveMutations(fix.subSheet);

      const res = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(fix.writeCallsLog.length).toBe(0);
      expect(res.backfillSummary?.confirmedCellCount).toBe(0);
      expect(res.backfillSummary?.conflictFieldCount).toBe(6);
      expect(fix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('人工精修中文译文');
      expect(fix.subSheet.formulaRows[6]?.[COL.contentZh]).toBe('=IF(A7="","","")');
    }

    // Phase 4B: Inject DURING long-running service generation!
    {
      let injected = false;
      let fixtureRef: BackfillFixture | null = null;
      const fix = await createBackfillFixture({
        subRows: makeSevenRows(),
        providers: {
          transcribeAudio: async () => ({ status: 'ok', text: 't' }),
          translateText: async ({ sourceText }) => {
            if (!injected && fixtureRef) {
              injected = true;
              injectFiveMutations(fixtureRef.subSheet);
            }
            return { text: `STALE_ZH:${sourceText}` };
          },
        },
      });
      fixtureRef = fix;
      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2-7',
        fieldGroup: 'zh',
      });
      const res = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(injected).toBe(true);
      expect(fix.writeCallsLog.length).toBe(0);
      expect(res.backfillSummary?.confirmedCellCount).toBe(0);
      expect(res.backfillSummary?.conflictFieldCount).toBe(6);
      expect(fix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('人工精修中文译文');
      expect(fix.subSheet.formulaRows[6]?.[COL.contentZh]).toBe('=IF(A7="","","")');
    }

    // Phase 4C: Inject DURING quota wait (exhausted write quota + fake clock!)
    {
      let fakeNow = Date.parse('2026-12-14T10:00:00Z');
      let injectedDuringWait = false;
      let fixtureRef: BackfillFixture | null = null;
      const quota = new AccountSheetsQuotaScheduler({
        windowMs: 60_000,
        readSoftLimit: 50,
        readVerifyLimit: 56,
        writeSoftLimit: 1,
        writeVerifyLimit: 1,
        now: () => fakeNow,
        sleep: async (ms) => {
          if (!injectedDuringWait && fixtureRef) {
            injectedDuringWait = true;
            injectFiveMutations(fixtureRef.subSheet);
          }
          fakeNow += ms;
        },
      });
      const fix = await createBackfillFixture({
        subRows: makeSevenRows(),
        quotaScheduler: quota,
        nowProvider: () => fakeNow,
      });
      fixtureRef = fix;

      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2-7',
        fieldGroup: 'zh',
      });
      // Exhaust the 1-slot write window so Stage 4 MUST enter quota wait!
      await quota.acquire({ accountScope: fix.accountScope, kind: 'write', priority: 'high' });

      const res = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(injectedDuringWait).toBe(true);
      expect(fix.writeCallsLog.length).toBe(0);
      expect(res.backfillSummary?.confirmedCellCount).toBe(0);
      expect(res.backfillSummary?.conflictFieldCount).toBe(6);
      expect(fix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('人工精修中文译文');
      expect(fix.subSheet.formulaRows[6]?.[COL.contentZh]).toBe('=IF(A7="","","")');
    }
  });

  it('5. Real GoogleSheetsRestClient + 429 per-packet quota, account switch, allowlist revoke, lost ACK, and SQLite restart recovery (read-only reconcile first, zero duplicate writes or service calls)', async () => {
    // 5A. Real REST client + 429 on first batchUpdate + per-packet quota accounting
    {
      let fakeNow = Date.parse('2026-12-14T11:00:00Z');
      let writePostCount = 0;
      const quota = new AccountSheetsQuotaScheduler({
        windowMs: 60_000,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      });
      const fix = await createBackfillFixture({
        subRows: [makeSubRow({ postId: '#RL1', content: 'Rate limit test' })],
        useRealRestClient: true,
        quotaScheduler: quota,
        nowProvider: () => fakeNow,
        rateLimitBackoffMs: () => 5,
        onRestFetch: async (url, init, defaultHandler) => {
          if (init?.method === 'POST' && url.includes('values:batchUpdate')) {
            writePostCount += 1;
            if (writePostCount === 1) {
              return new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
                status: 429,
                headers: { 'retry-after': '1', 'content-type': 'application/json' },
              });
            }
          }
          return defaultHandler();
        },
      });

      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'zh',
      });
      expect(preview.metricsSource).toBe('http_actual');

      const done = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(done.status).toBe('completed');
      expect(writePostCount).toBe(2); // 1st = 429, 2nd = 200
      expect(done.telemetry.metricsSource).toBe('http_actual');
      expect(done.telemetry.sheetsWriteCount).toBe(2);
      expect(done.telemetry.backoffRetryCount).toBe(1);
      expect(quota.inspectLane(fix.accountScope, 'write').usedInWindow).toBe(2);
    }

    // 5B. Account switch & allowlist revoke during wait -> 0 remote writes sent!
    for (const faultKind of ['account_switch', 'allowlist_revoke'] as const) {
      let fakeNow = Date.parse('2026-12-14T11:30:00Z');
      let fixtureRef: BackfillFixture | null = null;
      const quota = new AccountSheetsQuotaScheduler({
        windowMs: 60_000,
        writeSoftLimit: 1,
        writeVerifyLimit: 1,
        now: () => fakeNow,
        sleep: async (ms) => {
          if (fixtureRef) {
            if (faultKind === 'account_switch') {
              fixtureRef.setAuthorizedEmail('other-account@example.com');
            } else {
              fixtureRef.sandbox.setOverrideConfig(null);
            }
          }
          fakeNow += ms;
        },
      });
      const fix = await createBackfillFixture({
        subRows: [makeSubRow({ postId: '#GUARD1', content: 'Guard test' })],
        useRealRestClient: true,
        quotaScheduler: quota,
        nowProvider: () => fakeNow,
      });
      fixtureRef = fix;
      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'zh',
      });
      await quota.acquire({ accountScope: fix.accountScope, kind: 'write', priority: 'high' });

      const failed = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(fix.writeCallsLog.length).toBe(0);
      expect(failed.status).toBe('failed');
      expect(failed.telemetry.sheetsWriteCount).toBe(0);
      // Unsent intent stays `planned` (distinct from `submitted_unknown`)!
      const intents = fix.writeStore.listBatchIntents(fix.accountScope, failed.id);
      expect(intents[0]?.status).toBe('planned');
    }

    // 5C. Lost ACK on chunk 0 (applied on Google) + chunk 1 still planned + restart recovery!
    {
      let translateCalls = 0;
      let lostAckTriggered = false;
      const fix = await createBackfillFixture({
        subRows: [
          makeSubRow({ postId: '#LOST0', content: 'Chunk 0 text' }),
          makeSubRow({ postId: '#PLAN1', content: 'Chunk 1 text' }),
        ],
        chunkMaxCells: 1,
        providers: {
          transcribeAudio: async () => ({ status: 'ok', text: 'a' }),
          translateText: async ({ sourceText }) => {
            translateCalls += 1;
            return { text: `ZH:${sourceText}` };
          },
        },
        onBatchUpdateCells: async (_sheet, _updates, applyDefault) => {
          // Apply write to sheet, then drop network response BEFORE caller gets 200!
          applyDefault();
          if (!lostAckTriggered) {
            lostAckTriggered = true;
            throw Error('SOCKET_HANG_UP: connection reset after write');
          }
        },
      });

      const { preview } = await fix.backfillService.previewTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2-3',
        fieldGroup: 'zh',
      });

      // Simulate lost ACK followed by immediate crash BEFORE verify ran by failing verify once?
      // Better: directly test the real lost-ACK run AND explicit crash recovery on a submitting intent!
      const afterLostAck = await fix.backfillService.startTargetedBackfill({
        accountScope: fix.accountScope,
        pageId: fix.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });

      // Both chunks were generated once (2 calls); chunk 0 landed & got confirmed by Stage 5 verify,
      // while chunk 1 was NEVER sent (remains `planned`) because loop stopped on lost ACK!
      expect(translateCalls).toBe(2);
      expect(fix.writeCallsLog.length).toBe(1);
      const intentsAfterLost = fix.writeStore.listBatchIntents(fix.accountScope, afterLostAck.id);
      expect(intentsAfterLost.map((i) => i.status)).toEqual(['confirmed', 'planned']);

      // Simulate abrupt process crash mid-submit on chunk 1: mark batch running + intent 1 submitting
      fix.writeStore.updateBatch(fix.accountScope, afterLostAck.id, { status: 'running' });
      fix.writeStore.updateIntent(fix.accountScope, intentsAfterLost[1]!.id, {
        status: 'submitting',
      });
      const target1 = fix.backfillStore
        .listTargets(fix.accountScope, afterLostAck.id)
        .find((t) => t.sheetRowNumber === 3)!;
      fix.backfillStore.updateResult(fix.accountScope, target1.id, { status: 'submitting' });

      // Restart recovery converts in-flight batch -> pending_review & submitting -> submitted_unknown!
      const recov = fix.writeStore.recoverInterruptedBatches();
      expect(recov.batchesRecovered).toBe(1);
      expect(recov.intentsMarkedUnknown).toBe(1);
      expect(fix.writeStore.getBatch(fix.accountScope, afterLostAck.id)?.status).toBe(
        'pending_review',
      );
      expect(fix.backfillStore.getResult(fix.accountScope, target1.id)?.status).toBe(
        'submitted_unknown',
      );

      // Read-only reconcile performs 0 writes, confirms chunk 1 is still blank -> reverts to planned/generated!
      const writesBeforeReconcile = fix.writeCallsLog.length;
      const reconciled = await fix.backfillService.reconcileBatch(
        fix.accountScope,
        afterLostAck.id,
      );
      expect(fix.writeCallsLog.length).toBe(writesBeforeReconcile);
      expect(reconciled.unsubmittedChunks).toBe(1);
      expect(fix.backfillStore.getResult(fix.accountScope, target1.id)?.status).toBe('generated');

      // Resume sends ONLY chunk 1, reuses persisted generated value (0 duplicate service calls, 0 duplicate writes to chunk 0!)
      const resumed = await fix.backfillService.resumeBatch({
        accountScope: fix.accountScope,
        batchId: afterLostAck.id,
        confirmResume: true,
      });
      expect(resumed.status).toBe('completed');
      expect(translateCalls).toBe(2); // ZERO extra translation calls!
      expect(fix.writeCallsLog.length).toBe(2); // 1 for chunk 0 + 1 for chunk 1 ONLY!
      expect(fix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('ZH:Chunk 0 text');
      expect(fix.subSheet.formattedRows[2]?.[COL.contentZh]).toBe('ZH:Chunk 1 text');
    }
  });

  it('6. Oversize >49,500-char quarantine (0 column shift, full text recoverable), per-field translation failure in `both` mode, Pause & Resume retrying ONLY unfinished fields', async () => {
    const hugeZh = `超长中文译文_${'甲'.repeat(50_200)}`;
    let failRow3ZhOnce = true;
    const calls = { audioTranscribe: 0, audioTranslate: 0, zhTranslate: 0 };

    const fix = await createBackfillFixture({
      subRows: [
        // Row 2: both mode -> zh is oversize (>49,500), audio succeeds -> audio written cleanly, zh quarantined, 0 column shift!
        makeSubRow({ postId: '#OVERSIZE2', postType: '视频', content: 'Huge source 2' }),
        // Row 3: both mode -> zh fails once, audio succeeds -> audio confirmed, zh recorded as service_failed independently!
        makeSubRow({ postId: '#PARTIAL3', postType: '视频', content: 'Flaky source 3' }),
      ],
      providers: {
        transcribeAudio: async ({ target }) => {
          calls.audioTranscribe += 1;
          return { status: 'ok', text: `AUD:${target.postId}` };
        },
        translateText: async ({ kind, target, sourceText }) => {
          if (kind === 'audio_zh') {
            calls.audioTranslate += 1;
            return { text: `AUD_ZH:${sourceText}` };
          }
          calls.zhTranslate += 1;
          if (target.postId === '#OVERSIZE2') {
            return { text: hugeZh };
          }
          if (target.postId === '#PARTIAL3' && failRow3ZhOnce) {
            failRow3ZhOnce = false;
            throw Error('SIM_TRANSLATOR_TIMEOUT');
          }
          return { text: `FIXED_ZH:${sourceText}` };
        },
      },
    });

    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2-3',
      fieldGroup: 'both',
    });
    expect(preview.actionablePostCount).toBe(2);
    expect(preview.plannedCellCount).toBe(6);

    const firstRun = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });

    expect(firstRun.status).toBe('partial');
    expect(firstRun.backfillSummary?.confirmedCellCount).toBe(4); // audio + audio_zh on BOTH rows!
    expect(firstRun.backfillSummary?.quarantinedFieldCount).toBe(1); // row 2 zh
    expect(firstRun.backfillSummary?.failedFieldCount).toBe(1); // row 3 zh
    expect(calls).toEqual({ audioTranscribe: 2, audioTranslate: 2, zhTranslate: 2 });

    // Oversize cell stays blank in sheet (0 column shift), adjacent audio columns written accurately, full text recoverable!
    expect(fix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('');
    expect(fix.subSheet.formattedRows[1]?.[COL.audio]).toBe('AUD:#OVERSIZE2');
    expect(fix.subSheet.formattedRows[1]?.[COL.audioZh]).toBe('AUD_ZH:AUD:#OVERSIZE2');
    expect(fix.subSheet.formattedRows[2]?.[COL.contentZh]).toBe('');
    expect(fix.subSheet.formattedRows[2]?.[COL.audio]).toBe('AUD:#PARTIAL3');
    expect(fix.subSheet.formattedRows[2]?.[COL.audioZh]).toBe('AUD_ZH:AUD:#PARTIAL3');

    const quarantine = fix.writeStore.listQuarantine(fix.accountScope, { batchId: firstRun.id });
    expect(quarantine.length).toBe(1);
    expect(quarantine[0]?.fullValue).toBe(hugeZh);
    expect(quarantine[0]?.columnKey).toBe('contentTextTranslated');

    // Resume retries ONLY Row 3's failed `zh` field! Audio services are NOT re-called!
    const resumed = await fix.backfillService.resumeBatch({
      accountScope: fix.accountScope,
      batchId: firstRun.id,
      confirmResume: true,
    });
    expect(calls).toEqual({ audioTranscribe: 2, audioTranslate: 2, zhTranslate: 3 });
    expect(fix.subSheet.formattedRows[2]?.[COL.contentZh]).toBe('FIXED_ZH:Flaky source 3');
    expect(resumed.backfillSummary?.confirmedCellCount).toBe(5);
    expect(resumed.backfillSummary?.failedFieldCount).toBe(0);
    // Still `partial` because open quarantine on row 2 hasn't been resolved yet
    expect(resumed.status).toBe('partial');

    // Keep quarantine local-only -> batch auto-archives to `completed` while full text stays preserved!
    fix.writeService.keepQuarantineLocalOnly(fix.accountScope, quarantine[0]!.id);
    const archived = fix.writeStore.getBatch(fix.accountScope, firstRun.id);
    expect(archived?.status).toBe('completed');
    expect(fix.writeStore.getQuarantine(fix.accountScope, quarantine[0]!.id)?.fullValue).toBe(
      hugeZh,
    );

    // Pause during enrich stops dispatching remaining rows, and Resume finishes without re-calling completed row!
    let pauseCalls = 0;
    let pauseFixRef: BackfillFixture | null = null;
    let activeBatchId = '';
    const pauseFix = await createBackfillFixture({
      subRows: [
        makeSubRow({ postId: '#PAUSE2', content: 'Row 2' }),
        makeSubRow({ postId: '#PAUSE3', content: 'Row 3' }),
      ],
      providers: {
        transcribeAudio: async () => ({ status: 'ok', text: '' }),
        translateText: async ({ target, sourceText }) => {
          pauseCalls += 1;
          if (target.postId === '#PAUSE2' && pauseFixRef && activeBatchId) {
            // Request soft pause immediately after Row 2 finishes generating!
            queueMicrotask(() => {
              pauseFixRef?.backfillService.pauseBatch(pauseFixRef.accountScope, activeBatchId);
            });
          }
          await Promise.resolve();
          return { text: `PZH:${sourceText}` };
        },
      },
    });
    pauseFixRef = pauseFix;
    const pPrev = await pauseFix.backfillService.previewTargetedBackfill({
      accountScope: pauseFix.accountScope,
      pageId: pauseFix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2-3',
      fieldGroup: 'zh',
    });
    activeBatchId = pPrev.preview.batchId;
    const pausedBatch = await pauseFix.backfillService.startTargetedBackfill({
      accountScope: pauseFix.accountScope,
      pageId: pauseFix.pageId,
      previewBatchId: pPrev.preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: pPrev.preview.optionsFingerprint,
    });
    expect(pausedBatch.status).toBe('paused');
    expect(pauseCalls).toBe(1); // Row 3 never dispatched!
    expect(pauseFix.writeCallsLog.length).toBe(0);

    const resumedAfterPause = await pauseFix.backfillService.resumeBatch({
      accountScope: pauseFix.accountScope,
      batchId: pausedBatch.id,
      confirmResume: true,
    });
    expect(resumedAfterPause.status).toBe('completed');
    expect(pauseCalls).toBe(2); // Row 2 reused from SQLite; ONLY Row 3 called translator!
    expect(pauseFix.subSheet.formattedRows[1]?.[COL.contentZh]).toBe('PZH:Row 2');
    expect(pauseFix.subSheet.formattedRows[2]?.[COL.contentZh]).toBe('PZH:Row 3');
  });

  it('7. HTTP route security: production returns 403 SANDBOX_DISABLED, executeTargetedCellsTestWrite is NOT exposed, retry-master rejects backfill, and backfillBatchId is isolated from newlyAddedPostIds', async () => {
    const prodFix = await createBackfillFixture({ sandboxEnabled: false });
    // Verify no route exposes targeted cell test write
    const routeKeys = [...prodFix.routes.keys()];
    expect(routeKeys.some((k) => /targeted.?cell/i.test(k))).toBe(false);

    const previewRoute = prodFix.routes.get('POST /library/write/backfill/preview');
    const startRoute = prodFix.routes.get('POST /library/write/backfill/start');
    expect(previewRoute).toBeTruthy();
    expect(startRoute).toBeTruthy();

    const prevResp = (await previewRoute!({
      method: 'POST',
      path: '/library/write/backfill/preview',
      query: {},
      body: {
        pageId: prodFix.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'zh',
      },
    })) as { status: number; body: { code: string } };
    expect(prevResp.status).toBe(403);
    expect(prevResp.body.code).toBe('SANDBOX_DISABLED');

    const startResp = (await startRoute!({
      method: 'POST',
      path: '/library/write/backfill/start',
      query: {},
      body: {
        pageId: prodFix.pageId,
        previewBatchId: 'fake',
        confirmSandboxTarget: true,
        optionsFingerprint: 'fake',
      },
    })) as { status: number; body: { code: string } };
    expect(startResp.status).toBe(403);
    expect(startResp.body.code).toBe('SANDBOX_DISABLED');

    // On writable sandbox: backfillBatchId returns ONLY backfilled posts while batchId (`newlyAddedPostIds`) stays empty!
    const sbFix = await createBackfillFixture({
      subRows: [
        makeSubRow({ postId: '#BF1', content: 'Backfill target 1' }),
        makeSubRow({ postId: '#OTHER2', content: 'Untouched 2' }),
      ],
    });
    const { preview } = await sbFix.backfillService.previewTargetedBackfill({
      accountScope: sbFix.accountScope,
      pageId: sbFix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2',
      fieldGroup: 'zh',
    });
    const completed = await sbFix.backfillService.startTargetedBackfill({
      accountScope: sbFix.accountScope,
      pageId: sbFix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });

    const retryMasterRoute = sbFix.routes.get('POST /library/write/retry-master')!;
    const rmResp = (await retryMasterRoute({
      method: 'POST',
      path: '/library/write/retry-master',
      query: {},
      body: { batchId: completed.id },
    })) as { status: number; body: { code: string } };
    expect(rmResp.status).toBe(400);
    expect(rmResp.body.code).toBe('BACKFILL_MASTER_FORBIDDEN');

    const postsRoute = sbFix.routes.get('GET /library/posts')!;
    const backfillPosts = (await postsRoute({
      method: 'GET',
      path: '/library/posts',
      query: { directoryId: sbFix.directoryId, backfillBatchId: completed.id },
      body: null,
    })) as { posts: Array<{ postId: string }> };
    expect(backfillPosts.posts.map((p) => p.postId)).toEqual(['#BF1']);

    const newlyAddedPosts = (await postsRoute({
      method: 'GET',
      path: '/library/posts',
      query: { directoryId: sbFix.directoryId, batchId: completed.id },
      body: null,
    })) as { posts: Array<{ postId: string }> };
    expect(newlyAddedPosts.posts).toEqual([]);
  });

  it('8. Selected mode resolves pre-preview row shift via stable sourceRecordId, blocks post-confirmation row shift with ROW_IDENTITY_CHANGED, and persists plan/results separately across real SQLite file reopen', async () => {
    const fix = await createBackfillFixture({
      subRows: [
        makeSubRow({ postId: '#SEL_A', content: 'Alpha body' }),
        makeSubRow({ postId: '#SEL_B', content: 'Beta body' }),
      ],
    });
    const localPosts = fix.libraryStore.getAllPostsForPage(fix.accountScope, fix.pageId);
    const localB = localPosts.find((p) => p.postId === '#SEL_B');
    expect(localB?.sheetRowNumber).toBe(3);

    // Insert a row at row 2 BEFORE preview -> #SEL_B shifts from row 3 to row 4!
    fix.subSheet.formattedRows.splice(
      1,
      0,
      makeSubRow({ postId: '#INSERTED_BEFORE', content: 'New top' }),
    );
    fix.subSheet.formulaRows.splice(
      1,
      0,
      makeSubRow({ postId: '#INSERTED_BEFORE', content: 'New top' }),
    );

    // Preview using stable sourceRecordId finds #SEL_B at its LIVE row 4 cleanly!
    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'selected',
      selectedPostRowIds: [localB!.id],
      rowSpec: '',
      fieldGroup: 'zh',
    });
    expect(preview.actionableRowNumbers).toEqual([4]);
    expect(preview.rows[0]?.postId).toBe('#SEL_B');

    // Now insert ANOTHER row AFTER preview confirmation -> #SEL_B shifts from row 4 to row 5!
    fix.subSheet.formattedRows.splice(
      1,
      0,
      makeSubRow({ postId: '#INSERTED_AFTER', content: 'After confirm' }),
    );
    fix.subSheet.formulaRows.splice(
      1,
      0,
      makeSubRow({ postId: '#INSERTED_AFTER', content: 'After confirm' }),
    );

    // MUST reject with ROW_IDENTITY_CHANGED (0 writes, NEVER silently shifts to row 5!)
    const blocked = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });
    expect(fix.writeCallsLog.length).toBe(0);
    expect(blocked.backfillSummary?.conflictFieldCount).toBe(1);
    const detail = fix.backfillService.getBatchDetail(fix.accountScope, blocked.id);
    expect(detail.items[0]?.result.conflictKind).toBe('ROW_IDENTITY_CHANGED');

    // Real file-backed SQLite restart recovery: `generating` -> `planned`, `generated` preserved, `submitting` -> `submitted_unknown`!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-stage2b-restart-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    try {
      const db1 = new DatabaseSync(dbPath);
      const wrapped1 = wrapSqlite(db1);
      const ws1 = new PostLibraryWriteStore(wrapped1);
      const bs1 = new PostLibraryBackfillStore(wrapped1);
      const now = Date.parse('2026-12-14T12:00:00Z');
      const batch = ws1.createBatch({
        accountScope: 'scope-file',
        directoryId: 'dir-f',
        pageId: 'pg-f',
        pageName: 'File Page',
        platform: 'youtube',
        mode: 'targeted_backfill',
        status: 'running',
        currentStage: 'enrich',
        masterStatus: 'skipped',
        target: detail.batch.target,
        bindingGuardJson: '{}',
        filterScope: detail.batch.filterScope,
        preview: null,
        telemetry: detail.batch.telemetry,
        nowMs: now,
      });
      bs1.saveTargetPlanAndInitialResults({
        batchId: batch.id,
        accountScope: 'scope-file',
        pageId: 'pg-f',
        targets: [
          {
            targetId: 't-gen-ing',
            sheetRowNumber: 2,
            postId: '#F2',
            sourceRecordId: 's2',
            postUrl: 'https://www.youtube.com/watch?v=f2',
            postType: '视频',
            shortCopy: 'f2',
            fieldKey: 'zh',
            columnKey: 'contentTextTranslated',
            columnHeader: '贴文信息翻译',
            colIndex: 8,
            sourceFingerprint: 'fp2',
            sourceTextSnapshot: 'src2',
            baselineFormatted: '',
            baselineFormula: '',
          },
          {
            targetId: 't-gen-done',
            sheetRowNumber: 3,
            postId: '#F3',
            sourceRecordId: 's3',
            postUrl: 'https://www.youtube.com/watch?v=f3',
            postType: '视频',
            shortCopy: 'f3',
            fieldKey: 'zh',
            columnKey: 'contentTextTranslated',
            columnHeader: '贴文信息翻译',
            colIndex: 8,
            sourceFingerprint: 'fp3',
            sourceTextSnapshot: 'src3',
            baselineFormatted: '',
            baselineFormula: '',
          },
          {
            targetId: 't-sub',
            sheetRowNumber: 4,
            postId: '#F4',
            sourceRecordId: 's4',
            postUrl: 'https://www.youtube.com/watch?v=f4',
            postType: '视频',
            shortCopy: 'f4',
            fieldKey: 'zh',
            columnKey: 'contentTextTranslated',
            columnHeader: '贴文信息翻译',
            colIndex: 8,
            sourceFingerprint: 'fp4',
            sourceTextSnapshot: 'src4',
            baselineFormatted: '',
            baselineFormula: '',
          },
        ],
        nowMs: now,
      });
      bs1.updateResult('scope-file', 't-gen-ing', { status: 'generating', nowMs: now });
      bs1.updateResult('scope-file', 't-gen-done', {
        status: 'generated',
        generatedValue: 'SAVED_ZH_3',
        nowMs: now,
      });
      bs1.updateResult('scope-file', 't-sub', {
        status: 'submitting',
        generatedValue: 'SAVED_ZH_4',
        nowMs: now,
      });
      db1.close();

      // Reopen fresh SQLite connection simulating process restart
      const db2 = new DatabaseSync(dbPath);
      const wrapped2 = wrapSqlite(db2);
      const ws2 = new PostLibraryWriteStore(wrapped2);
      const bs2 = new PostLibraryBackfillStore(wrapped2);
      ws2.recoverInterruptedBatches(now + 10_000);

      expect(ws2.getBatch('scope-file', batch.id)?.status).toBe('pending_review');
      expect(bs2.getResult('scope-file', 't-gen-ing')?.status).toBe('planned');
      expect(bs2.getResult('scope-file', 't-gen-done')?.status).toBe('generated');
      expect(bs2.getResult('scope-file', 't-gen-done')?.generatedValue).toBe('SAVED_ZH_3');
      expect(bs2.getResult('scope-file', 't-sub')?.status).toBe('submitted_unknown');
      expect(bs2.listTargets('scope-file', batch.id).length).toBe(3);
      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. Stage 2B sparse HTTP read/write cost baseline (reported separately from Stage 2A.1 35-read baseline)', async () => {
    const subRows: string[][] = [];
    for (let r = 2; r <= 65; r += 1) {
      subRows.push(makeSubRow({ postId: `#COST${r}`, content: `Cost body ${r}` }));
    }
    const fix = await createBackfillFixture({ subRows, useRealRestClient: true });

    const { preview } = await fix.backfillService.previewTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '50,56',
      fieldGroup: 'zh',
    });
    // Sparse 2-row preview = 1 meta + 1 header + 1 FORMATTED batchGet + 1 FORMULA batchGet = 4 HTTP reads!
    expect(preview.metricsSource).toBe('http_actual');
    expect(preview.previewSheetsReadCount).toBe(4);

    const done = await fix.backfillService.startTargetedBackfill({
      accountScope: fix.accountScope,
      pageId: fix.pageId,
      previewBatchId: preview.batchId,
      confirmSandboxTarget: true,
      optionsFingerprint: preview.optionsFingerprint,
    });
    expect(done.status).toBe('completed');
    expect(done.telemetry.metricsSource).toBe('http_actual');
    // Pre-gen live source check (4 reads) + pre-commit re-read (4 reads) + post-write verify readback (4 reads) = 12 execution reads; 1 write!
    // Total end-to-end for 2 disjoint rows on a 65-row sheet = 16 HTTP reads, 1 HTTP write (rows 51-55 & engagement cols never read)!
    expect(done.telemetry.sheetsReadCount).toBe(12);
    expect(done.telemetry.sheetsWriteCount).toBe(1);
    expect(done.telemetry.totalOperationReadCount).toBe(16);
    expect(done.telemetry.totalOperationWriteCount).toBe(1);
  });
});
