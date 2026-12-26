import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UnifiedPostRecordSchema,
  type PluginHostSdk,
  type PluginSqliteDatabase,
  type UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import {
  Stage2ASandboxGuard,
  STAGE2A_SANDBOX_CONFIG_FILENAME,
  SandboxWriteDeniedError,
} from '../plugins/post-exporter/server/library-write-sandbox.js';
import {
  MAX_SAFE_CELL_CHARS,
  exactPostIdentityKey,
  truncateCellSafelyWithNotice,
} from '../plugins/post-exporter/server/library-write-schema.js';
import {
  loadStrictSubSheetFullSnapshot,
  planSinglePageSubSheetWrite,
} from '../plugins/post-exporter/server/library-write-planner.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import {
  buildPostsViewKey,
  classifyPluginSseEvent,
} from '../plugins/post-exporter/ui/library-query-guard.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-stage2a-'));
  tempDirs.push(dir);
  return dir;
}

function wrapMemorySqlite(): PluginSqliteDatabase {
  const raw = new DatabaseSync(':memory:');
  return {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: unknown[]) =>
          stmt.run(...(params as Parameters<typeof stmt.run>)) as {
            changes: number | bigint;
            lastInsertRowid: number | bigint;
          },
        get: (...params: unknown[]) =>
          stmt.get(...(params as Parameters<typeof stmt.get>)) as
            Record<string, unknown> | undefined,
        all: (...params: unknown[]) =>
          stmt.all(...(params as Parameters<typeof stmt.all>)) as Array<Record<string, unknown>>,
      };
    },
    close: () => raw.close(),
  };
}

interface MockSheetData {
  spreadsheetId: string;
  sheetId: number;
  title: string;
  formattedRows: string[][];
  formulaRows: string[][];
}

interface MockSheetsFaults {
  failMasterWritesWith?: string | null;
  dropAppendResponseAfterWriting?: boolean;
}

function colLettersToIndex(letters: string): number {
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    n = n * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
  }
  return n - 1;
}

function sliceSheetMatrix(
  matrix: string[][],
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
    for (let r = r1; r <= r2; r += 1) {
      rows.push([...(matrix[r - 1] ?? [])]);
    }
    return rows;
  }
  const m = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/i.exec(part);
  if (!m?.[1] || !m[2] || !m[3]) return [];
  const c1 = colLettersToIndex(m[1]);
  const r1 = Number.parseInt(m[2], 10);
  const c2 = colLettersToIndex(m[3]);
  const r2 = m[4] ? Number.parseInt(m[4], 10) : Math.max(matrix.length, r1);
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

function createInMemorySheetsRig(params: {
  readonly dataDir: string;
  readonly masterId: string;
  readonly masterGid: number;
  readonly masterRows: string[][];
  readonly subSheets: ReadonlyArray<{
    readonly spreadsheetId: string;
    readonly sheetId: number;
    readonly title: string;
    readonly formattedRows: string[][];
    readonly formulaRows?: string[][];
  }>;
  readonly faults?: MockSheetsFaults;
}) {
  const sheetsByKey = new Map<string, MockSheetData>();
  const metaBySpreadsheet = new Map<
    string,
    {
      spreadsheetId: string;
      title: string;
      sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
    }
  >();

  const registerSheet = (s: MockSheetData): void => {
    sheetsByKey.set(`${s.spreadsheetId}:${s.title}`, s);
    const existing = metaBySpreadsheet.get(s.spreadsheetId) ?? {
      spreadsheetId: s.spreadsheetId,
      title: `Sheet ${s.spreadsheetId}`,
      sheets: [],
    };
    existing.sheets.push({
      sheetId: s.sheetId,
      title: s.title,
      rowCount: Math.max(1000, s.formattedRows.length + 200),
      columnCount: 26,
    });
    metaBySpreadsheet.set(s.spreadsheetId, existing);
  };

  registerSheet({
    spreadsheetId: params.masterId,
    sheetId: params.masterGid,
    title: '目录',
    formattedRows: params.masterRows.map((r) => [...r]),
    formulaRows: params.masterRows.map((r) => [...r]),
  });

  for (const sub of params.subSheets) {
    registerSheet({
      spreadsheetId: sub.spreadsheetId,
      sheetId: sub.sheetId,
      title: sub.title,
      formattedRows: sub.formattedRows.map((r) => [...r]),
      formulaRows: (sub.formulaRows ?? sub.formattedRows).map((r) => [...r]),
    });
  }

  const faults: MockSheetsFaults = params.faults ?? {};
  const writeLog: Array<{
    readonly op: 'batchUpdateCells' | 'appendRows' | 'createSheetTab';
    readonly spreadsheetId: string;
    readonly sheetName: string;
    readonly valueInputOption?: string;
    readonly count: number;
  }> = [];
  const emittedEvents: string[] = [];

  const getSheet = (spreadsheetId: string, sheetName: string): MockSheetData => {
    const clean = sheetName.replace(/^'|'$/g, '').replace(/''/g, "'");
    const hit = sheetsByKey.get(`${spreadsheetId}:${clean}`);
    if (!hit) throw Error(`UNKNOWN_SHEET:${spreadsheetId}:${clean}`);
    return hit;
  };

  const ac = new AbortController();
  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: params.dataDir,
    signal: ac.signal,
    storage: { openSqlite: () => wrapMemorySqlite() },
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
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'sandbox-tester@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (spreadsheetId: string) => {
        const meta = metaBySpreadsheet.get(spreadsheetId);
        if (!meta) throw Error(`UNKNOWN_SPREADSHEET:${spreadsheetId}`);
        return meta;
      },
      readSheetValues: async (spreadsheetId: string, sheetName: string) => {
        const s = getSheet(spreadsheetId, sheetName);
        return {
          formattedRows: s.formattedRows.map((r) => [...r]),
          formulaRows: s.formulaRows.map((r) => [...r]),
        };
      },
      readHeaderRow: async (spreadsheetId: string, sheetName: string) => {
        const s = getSheet(spreadsheetId, sheetName);
        return [...(s.formattedRows[0] ?? [])];
      },
      readRanges: async (spreadsheetId, ranges, opts) => {
        const major = opts?.majorDimension ?? 'ROWS';
        const isFormula = opts?.renderOption === 'FORMULA';
        return ranges.map((range) => {
          const bang = range.indexOf('!');
          const sheetPart = bang >= 0 ? range.slice(0, bang) : '贴文库';
          const s = getSheet(spreadsheetId, sheetPart);
          const matrix = isFormula ? s.formulaRows : s.formattedRows;
          return sliceSheetMatrix(matrix, range, major);
        });
      },
      batchUpdateCells: async (spreadsheetId, sheetName, updates, options) => {
        writeLog.push({
          op: 'batchUpdateCells',
          spreadsheetId,
          sheetName,
          ...(options?.valueInputOption ? { valueInputOption: options.valueInputOption } : {}),
          count: updates.length,
        });
        if (spreadsheetId === params.masterId && faults.failMasterWritesWith) {
          throw Error(faults.failMasterWritesWith);
        }
        const s = getSheet(spreadsheetId, sheetName);
        for (const u of updates) {
          while (s.formattedRows.length < u.rowNumber) {
            s.formattedRows.push([]);
            s.formulaRows.push([]);
          }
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
      appendRows: async (spreadsheetId, sheetName, rows, options) => {
        writeLog.push({
          op: 'appendRows',
          spreadsheetId,
          sheetName,
          ...(options?.valueInputOption ? { valueInputOption: options.valueInputOption } : {}),
          count: rows.length,
        });
        const s = getSheet(spreadsheetId, sheetName);
        for (const row of rows) {
          s.formattedRows.push([...row]);
          s.formulaRows.push([...row]);
        }
        if (faults.dropAppendResponseAfterWriting) {
          throw Error('ECONNRESET: socket hang up after remote append succeeded');
        }
      },
      createSheetTab: async (spreadsheetId, sheetTitle) => {
        writeLog.push({ op: 'createSheetTab', spreadsheetId, sheetName: sheetTitle, count: 1 });
        return { sheetId: 777, title: sheetTitle };
      },
      driveListFolderSpreadsheets: async () => [],
      driveCopySpreadsheet: async () => ({
        spreadsheetId: 'never',
        name: 'never',
        webViewLink: '',
      }),
    },
    http: { registerRoute: () => {} },
    capabilities: { register: () => {}, invoke: async () => null },
    events: {
      emit: (name: string) => {
        emittedEvents.push(name);
      },
    },
    log: () => {},
  };

  return {
    host,
    sheetsByKey,
    metaBySpreadsheet,
    writeLog,
    emittedEvents,
    faults,
    getSubSheetWrites: (subId: string) => writeLog.filter((w) => w.spreadsheetId === subId).length,
    getMasterWrites: () => writeLog.filter((w) => w.spreadsheetId === params.masterId).length,
    getTotalWrites: () => writeLog.length,
  };
}

function writeSandboxConfig(
  dataDir: string,
  cfg: {
    readonly enabled: boolean;
    readonly accountScope: string;
    readonly masterSpreadsheetId: string;
    readonly masterSheetGid: number;
    readonly allowedSubSheets: ReadonlyArray<{
      readonly spreadsheetId: string;
      readonly sheetGid: number;
      readonly label?: string;
    }>;
  },
): void {
  writeFileSync(
    path.join(dataDir, STAGE2A_SANDBOX_CONFIG_FILENAME),
    JSON.stringify(
      {
        version: 1,
        enabled: cfg.enabled,
        label: '测试副本',
        allowedAccountScope: cfg.accountScope,
        masterSpreadsheetId: cfg.masterSpreadsheetId,
        masterSheetGid: cfg.masterSheetGid,
        allowedSubSheets: cfg.allowedSubSheets,
      },
      null,
      2,
    ),
    'utf8',
  );
}

function makeUnifiedPost(overrides: Partial<UnifiedPostRecord>): UnifiedPostRecord {
  const publishedAtIso = overrides.publishedAtIso ?? '2026-12-12T10:00:00Z';
  const parsed = UnifiedPostRecordSchema.parse({
    platform: overrides.platform ?? 'youtube',
    postId: overrides.postId === '' ? '#EMPTY_SENTINEL' : (overrides.postId ?? '#YT_DEFAULT'),
    postUrl: overrides.postUrl ?? 'https://www.youtube.com/watch?v=default01',
    publishedAtIso,
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : publishedAtIso
          ? Date.parse(publishedAtIso)
          : null,
    postType: overrides.postType ?? '视频',
    originType: overrides.originType ?? '原创贴',
    editedStatus: overrides.editedStatus ?? '未改贴',
    authorId: overrides.authorId ?? '',
    authorName: overrides.authorName ?? 'Test Page',
    sourceType: overrides.sourceType ?? 'profile',
    sourceUrl: overrides.sourceUrl ?? 'https://www.youtube.com/@testpage',
    rawPacketSource: overrides.rawPacketSource ?? 'test',
    capturedAtMs: overrides.capturedAtMs ?? Date.parse('2026-12-13T08:00:00Z'),
    contentText: overrides.contentText ?? 'original text',
    contentTextTranslated: overrides.contentTextTranslated ?? '中文文案',
    imageUrls: overrides.imageUrls ?? [],
    hostedImageUrl: overrides.hostedImageUrl ?? null,
    ocrText: overrides.ocrText ?? '',
    ocrTextTranslated: overrides.ocrTextTranslated ?? '',
    audioText: overrides.audioText ?? '',
    audioTextTranslated: overrides.audioTextTranslated ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 100,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 10,
    sharesCount: overrides.sharesCount !== undefined ? overrides.sharesCount : 0,
    viewsCount: overrides.viewsCount !== undefined ? overrides.viewsCount : 1000,
  });
  return overrides.postId === '' ? { ...parsed, postId: '' } : parsed;
}

async function setupFullSandboxFixture(options?: {
  readonly subRows?: string[][];
  readonly subFormulaRows?: string[][];
  readonly subGid?: number;
  readonly masterGid?: number;
  readonly enableSandbox?: boolean;
  readonly faults?: MockSheetsFaults;
  readonly extraMasterRows?: string[][];
  readonly nowMs?: number;
  readonly todayYmd?: string;
}) {
  const dataDir = makeTempDir();
  const db = wrapMemorySqlite();
  const accountScope = computeAccountScopeHash('sandbox-tester@example.com');
  const masterId = 'TEST_MASTER_001';
  const masterGid = options?.masterGid ?? 0;
  const subId = 'TEST_SUB_001';
  const subGid = options?.subGid ?? 0;

  const masterRows: string[][] = [
    ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
    [
      'https://www.youtube.com/@sandbox_page_1',
      '沙盒测试专页 A',
      `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=${subGid}`,
      '2026-09-10',
      '2',
    ],
    ...(options?.extraMasterRows ?? []),
  ];

  const defaultSubRows: string[][] = [
    SUBSHEET_HEADERS,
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
      'old audio raw 1',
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
      'old audio raw 2',
    ],
  ];

  const subRows = options?.subRows ?? defaultSubRows;
  const rig = createInMemorySheetsRig({
    dataDir,
    masterId,
    masterGid,
    masterRows,
    subSheets: [
      {
        spreadsheetId: subId,
        sheetId: subGid,
        title: '贴文库',
        formattedRows: subRows,
        ...(options?.subFormulaRows ? { formulaRows: options.subFormulaRows } : {}),
      },
    ],
    ...(options?.faults ? { faults: options.faults } : {}),
  });

  if (options?.enableSandbox !== false) {
    writeSandboxConfig(dataDir, {
      enabled: true,
      accountScope,
      masterSpreadsheetId: masterId,
      masterSheetGid: masterGid,
      allowedSubSheets: [{ spreadsheetId: subId, sheetGid: subGid, label: '沙盒测试子表 A' }],
    });
  }

  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(rig.host, libraryStore, metrics);
  const sandbox = new Stage2ASandboxGuard(dataDir);
  let currentNow = options?.nowMs ?? Date.parse('2026-12-13T08:00:00Z');
  const writeService = new PostLibraryWriteService(
    rig.host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    {
      nowProvider: () => currentNow,
      todayYmdProvider: () => options?.todayYmd ?? '2026-12-13',
    },
  );

  const connected = await syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=${masterGid}`,
    name: '测试副本母表',
    syncNow: true,
  });
  const pages = libraryStore.listPages({ accountScope, directoryId: connected.id });
  const page = pages[0];
  if (!page) throw Error('FIXTURE_PAGE_MISSING');
  await syncService.syncPageSubSheet(accountScope, page.id);

  return {
    dataDir,
    db,
    accountScope,
    masterId,
    masterGid,
    subId,
    subGid,
    rig,
    libraryStore,
    writeStore,
    metrics,
    syncService,
    sandbox,
    writeService,
    directory: connected,
    page: libraryStore.getPage(accountScope, page.id) ?? page,
    setNow: (ms: number) => {
      currentNow = ms;
    },
  };
}

describe('Stage 2A-1: 严格测试沙盒隔离与零越权写表', () => {
  it('默认禁用写入：未配置本地沙盒时拒绝预览与写入且远端零写入', async () => {
    const fx = await setupFullSandboxFixture({ enableSandbox: false });
    expect(fx.sandbox.inspectDirectory(fx.accountScope, fx.directory).activeDirectoryWritable).toBe(
      false,
    );

    await expect(
      fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
      }),
    ).rejects.toThrow(SandboxWriteDeniedError);

    await expect(
      fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        candidatePosts: [makeUnifiedPost({ postId: '#NEW_DENIED' })],
        skipEnrich: true,
      }),
    ).rejects.toThrow(SandboxWriteDeniedError);

    expect(fx.rig.getTotalWrites()).toBe(0);
  });

  it('故意把测试母表某行指向生产/未授权子表或错误 gid：入口与写前双拦截、零写入且巡检标红', async () => {
    const prodSubId = 'PROD_FORBIDDEN_SUB_999';
    const fx = await setupFullSandboxFixture({
      extraMasterRows: [
        [
          'https://www.youtube.com/@prod_page_danger',
          '误指生产专页',
          `https://docs.google.com/spreadsheets/d/${prodSubId}/edit#gid=12345`,
          '2026-12-01',
          '99',
        ],
      ],
    });
    const pages = fx.libraryStore.listPages({
      accountScope: fx.accountScope,
      directoryId: fx.directory.id,
    });
    const prodTargetPage = pages.find((p) => p.subSheetSpreadsheetId === prodSubId);
    expect(prodTargetPage).toBeDefined();

    // Link audit catches the unapproved production link!
    const audit = fx.sandbox.auditDirectoryLinks(fx.accountScope, fx.directory, pages);
    expect(audit.rejectedPages).toBe(1);
    expect(audit.rejectedEntries.some((p) => p.subSpreadsheetId === prodSubId)).toBe(true);

    // Direct execution against that row is rejected with 0 remote writes
    await expect(
      fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: prodTargetPage?.id ?? '',
        confirmSandboxTarget: true,
        candidatePosts: [makeUnifiedPost({ postId: '#SHOULD_NEVER_WRITE' })],
        skipEnrich: true,
      }),
    ).rejects.toThrow(SandboxWriteDeniedError);

    // Also prove gid=0 is allowed cleanly while wrong gid (e.g. 999) is strictly blocked!
    expect(fx.sandbox.inspectDirectory(fx.accountScope, fx.directory).activeDirectoryWritable).toBe(
      true,
    );
    expect(() =>
      fx.sandbox.assertWriteTargetAllowed({
        accountScope: fx.accountScope,
        masterSpreadsheetId: fx.masterId,
        masterSheetGid: 0,
        targetKind: 'subsheet',
        targetSpreadsheetId: fx.subId,
        targetSheetGid: 999,
      }),
    ).toThrow(SandboxWriteDeniedError);

    // Guarded facade blocks auto-creating tabs and mismatched targets right before API call
    const facade = fx.sandbox.createGuardedSheetsFacade({
      rawSheets: fx.rig.host.googleSheets,
      accountScope: fx.accountScope,
      masterSpreadsheetId: fx.masterId,
      masterSheetGid: 0,
      expectedTargetKind: 'subsheet',
      expectedSpreadsheetId: fx.subId,
      expectedSheetGid: 0,
      expectedSheetTitle: '贴文库',
      metrics: fx.metrics,
    });
    await expect(facade.ensureSheetTab?.(fx.subId, '贴文库')).rejects.toThrow(
      SandboxWriteDeniedError,
    );
    await expect(facade.createSpreadsheet?.('禁止自动建表')).rejects.toThrow(
      SandboxWriteDeniedError,
    );
    await expect(
      facade.batchUpdateCells(prodSubId, '贴文库', [{ rowNumber: 2, colIndex: 0, value: 'x' }]),
    ).rejects.toThrow(SandboxWriteDeniedError);

    expect(fx.rig.getTotalWrites()).toBe(0);
  });

  it('切换账号、子表改绑、删除原 gid 重建同名页签与同表并发写入均被严格拒绝且零越权写入', async () => {
    const fx = await setupFullSandboxFixture({ subGid: 0 });
    const otherScope = computeAccountScopeHash('other-user@example.com');

    // Account mismatch blocked
    expect(() =>
      fx.sandbox.assertWriteTargetAllowed({
        accountScope: otherScope,
        masterSpreadsheetId: fx.masterId,
        masterSheetGid: 0,
        targetKind: 'subsheet',
        targetSpreadsheetId: fx.subId,
        targetSheetGid: 0,
      }),
    ).toThrow(/ACCOUNT_MISMATCH|账号/);

    // Same-sheet / duplicate click lock blocks second concurrent submission
    const lock1 = fx.sandbox.tryAcquireLocks([`page:${fx.page.id}`, `sheet:${fx.subId}:0`], 'b1');
    expect(lock1.ok).toBe(true);
    const lock2 = fx.sandbox.tryAcquireLocks([`page:${fx.page.id}`], 'b2');
    expect(lock2.ok).toBe(false);
    expect(lock2.holderBatchId).toBe('b1');
    fx.sandbox.releaseLocksForBatch('b1');

    // Recreate same-named tab with different gid (gid=0 deleted, new '贴文库' has gid=888):
    // strictGid MUST reject instead of falling back to same-name tab or first tab!
    const subMeta = fx.rig.metaBySpreadsheet.get(fx.subId);
    if (subMeta) {
      subMeta.sheets = [{ sheetId: 888, title: '贴文库', rowCount: 500, columnCount: 20 }];
    }
    await expect(
      fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
      }),
    ).rejects.toThrow(/gid=0|不存在|严格/);

    expect(fx.rig.getTotalWrites()).toBe(0);
  });
});

describe('Stage 2A-2: GoogleSheetsRestClient RAW/USER_ENTERED 线级行为与精确身份规则', () => {
  it('宿主 GoogleSheetsRestClient 支持显式 RAW 原样写入特殊值，且默认 USER_ENTERED 对其他插件完全不变', async () => {
    const capturedCalls: Array<{ readonly url: string; readonly body: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      capturedCalls.push({
        url: String(input),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new GoogleSheetsRestClient(
      { getValidAccessToken: async () => 'test-token' },
      fetchMock as unknown as typeof fetch,
    );

    const specialLiterals = ['=1+1', '00123', '#001Ab', 'မြန်မာဘာသာ စမ်းသပ်ချက်', 'emoji 🙏✨🔥'];

    // 1. Explicit RAW batchUpdateCells -> exact literal values with NO apostrophe injection
    await client.batchUpdateCells(
      'SPREAD_RAW_1',
      '贴文库',
      specialLiterals.map((val, idx) => ({ rowNumber: 2, colIndex: idx, value: val })),
      { valueInputOption: 'RAW' },
    );
    const rawBatchBody = JSON.parse(capturedCalls[0]?.body ?? '{}') as {
      valueInputOption?: string;
      data?: Array<{ values?: string[][] }>;
    };
    expect(rawBatchBody.valueInputOption).toBe('RAW');
    expect(rawBatchBody.data?.map((d) => d.values?.[0]?.[0])).toEqual(specialLiterals);

    // 2. Explicit RAW appendRows -> ?valueInputOption=RAW with exact literals
    await client.appendRows('SPREAD_RAW_1', '贴文库', [specialLiterals], {
      startRow: 12,
      valueInputOption: 'RAW',
    });
    expect(capturedCalls[1]?.url).toContain('valueInputOption=RAW');
    expect(JSON.parse(capturedCalls[1]?.body ?? '{}')).toEqual({
      majorDimension: 'ROWS',
      values: [specialLiterals],
    });

    // 3. Default caller (no valueInputOption) -> preserves USER_ENTERED untouched for existing plugins!
    await client.batchUpdateCells('SPREAD_LEGACY', '记录', [
      { rowNumber: 2, colIndex: 0, value: '=1+1' },
      { rowNumber: 2, colIndex: 1, value: '=IMAGE("https://example.com/a.jpg")' },
    ]);
    const defaultBody = JSON.parse(capturedCalls[2]?.body ?? '{}') as {
      valueInputOption?: string;
      data?: Array<{ values?: string[][] }>;
    };
    expect(defaultBody.valueInputOption).toBe('USER_ENTERED');
    expect(defaultBody.data?.[0]?.values?.[0]?.[0]).toBe('=1+1');
    expect(defaultBody.data?.[1]?.values?.[0]?.[0]).toBe('=IMAGE("https://example.com/a.jpg")');
  });

  it('精确贴文身份：保留大小写、前导零与 #，重复 ID 与仅 URL 候选均转冲突，绝不自动覆盖或盲目追加', async () => {
    expect(exactPostIdentityKey('facebook', '#001Ab')).not.toBe(
      exactPostIdentityKey('facebook', '001Ab'),
    );
    expect(exactPostIdentityKey('facebook', '#001Ab')).not.toBe(
      exactPostIdentityKey('facebook', '#001aB'),
    );

    const fx = await setupFullSandboxFixture({
      subRows: [
        SUBSHEET_HEADERS,
        [
          '#001Ab',
          'https://www.youtube.com/watch?v=sameUrl01',
          '2026-10-01',
          '视频',
          '10',
          '1',
          '100',
          'a',
          '甲',
          '',
          '',
        ],
        [
          '001Ab',
          'https://www.youtube.com/watch?v=diffUrl02',
          '2026-10-02',
          '视频',
          '20',
          '2',
          '200',
          'b',
          '乙',
          '',
          '',
        ],
        [
          '#DUP_ID',
          'https://www.youtube.com/watch?v=dup1',
          '2026-10-03',
          '视频',
          '30',
          '3',
          '300',
          'c',
          '丙',
          '',
          '',
        ],
        [
          '#DUP_ID',
          'https://www.youtube.com/watch?v=dup2',
          '2026-10-04',
          '视频',
          '40',
          '4',
          '400',
          'd',
          '丁',
          '',
          '',
        ],
        [
          '',
          'https://www.youtube.com/watch?v=missingIdRow',
          '2026-10-05',
          '视频',
          '50',
          '5',
          '500',
          'e',
          '戊',
          '',
          '',
        ],
      ],
    });

    const snap = await loadStrictSubSheetFullSnapshot({
      host: fx.rig.host,
      spreadsheetId: fx.subId,
      sheetGid: fx.subGid,
      platform: 'youtube',
    });

    const plan = planSinglePageSubSheetWrite({
      snapshot: snap,
      incomingPosts: [
        // Case difference '#001aB' != '#001Ab' AND same URL -> URL candidate conflict, NOT overwrite, NOT append!
        makeUnifiedPost({
          postId: '#001aB',
          postUrl: 'https://www.youtube.com/watch?v=sameUrl01',
          likesCount: 999,
        }),
        // Missing postId on incoming post -> UNRELIABLE_POST_IDENTITY conflict, NOT overwrite, NOT append!
        makeUnifiedPost({
          postId: '',
          postUrl: 'https://www.youtube.com/watch?v=missingIdRow',
          likesCount: 777,
        }),
        // Duplicate ID in sheet -> DUPLICATE_SHEET_ID conflict, NOT overwrite, NOT append!
        makeUnifiedPost({
          postId: '#DUP_ID',
          postUrl: 'https://www.youtube.com/watch?v=dup1',
          likesCount: 888,
        }),
        // Exact match on '001Ab' (no '#'!) updates ONLY row 3!
        makeUnifiedPost({
          postId: '001Ab',
          postUrl: 'https://www.youtube.com/watch?v=diffUrl02',
          likesCount: 222,
        }),
      ],
      duplicatePolicy: 'update_metrics',
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      subBindingSignature: fx.page.subBindingSignature,
    });

    expect(plan.conflicts.some((c) => c.kind === 'UNRELIABLE_POST_IDENTITY')).toBe(true);
    expect(
      plan.conflicts.some((c) => c.kind === 'DUPLICATE_SHEET_ID' && c.postId === '#DUP_ID'),
    ).toBe(true);
    expect(
      plan.conflicts.some((c) => c.kind === 'URL_CANDIDATE_REVIEW' && c.postId === '#001aB'),
    ).toBe(true);
    expect(plan.plannedAppends).toHaveLength(0);
    expect(plan.updatedRowNumbers).toEqual([3]);
    expect(plan.plannedUpdates.length).toBeGreaterThanOrEqual(1);
    expect(plan.plannedUpdates.every((u) => u.sheetRowNumber === 3 && u.postId === '001Ab')).toBe(
      true,
    );
  });
});

describe('Stage 2A 安全验收 8 项（施工单第三节全覆盖）', () => {
  it('验收 1：第 50、56 行预检后插行或排序强阻断并要求重新预览；正常提交仅改动指定两行目标格', async () => {
    const rows60: string[][] = [SUBSHEET_HEADERS];
    for (let r = 2; r <= 61; r += 1) {
      const id = `#ROW_${String(r).padStart(3, '0')}`;
      rows60.push([
        id,
        `https://www.youtube.com/watch?v=row${r}`,
        '2026-10-01 10:00',
        '视频',
        String(r * 10),
        String(r),
        String(r * 100),
        `raw ${r}`,
        `旧文案 ${r}`,
        `旧音频 ${r}`,
        `raw audio ${r}`,
      ]);
    }
    const fx = await setupFullSandboxFixture({ subRows: rows60 });
    const sheet = fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`);
    if (!sheet) throw Error('SHEET_MISSING');

    const previewSnap = await loadStrictSubSheetFullSnapshot({
      host: fx.rig.host,
      spreadsheetId: fx.subId,
      sheetGid: fx.subGid,
      platform: 'youtube',
    });
    const targets = [
      {
        sheetRowNumber: 50,
        expectedPostId: '#ROW_050',
        columnKey: 'contentTextTranslated' as const,
        nextValue: '新精修中文 50',
      },
      {
        sheetRowNumber: 56,
        expectedPostId: '#ROW_056',
        columnKey: 'contentTextTranslated' as const,
        nextValue: '新精修中文 56',
      },
    ];

    // 1a. Insert a row at row 10 after preview -> MUST refuse and require re-preview (0 writes!)
    const insertedRow = [
      '#INS_001',
      'https://www.youtube.com/watch?v=ins1',
      '2026-12-01',
      '视频',
      '1',
      '0',
      '10',
      'ins',
      '插行',
      '',
      '',
    ];
    sheet.formattedRows.splice(9, 0, [...insertedRow]);
    sheet.formulaRows.splice(9, 0, [...insertedRow]);

    const afterInsert = await fx.writeService.executeTargetedCellsTestWrite({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      targets,
      previewSnapshot: previewSnap,
    });
    expect(afterInsert.committed).toBe(false);
    expect(afterInsert.requiresRePreview).toBe(true);
    expect(afterInsert.conflicts.some((c) => c.kind === 'ROW_IDENTITY_CHANGED')).toBe(true);
    expect(fx.rig.getTotalWrites()).toBe(0);

    // 1b. Revert insert, simulate sort swapping rows 50 & 56 -> MUST refuse and require re-preview!
    sheet.formattedRows.splice(9, 1);
    sheet.formulaRows.splice(9, 1);
    const tmpF = sheet.formattedRows[49] ?? [];
    sheet.formattedRows[49] = sheet.formattedRows[55] ?? [];
    sheet.formattedRows[55] = tmpF;
    const tmpForm = sheet.formulaRows[49] ?? [];
    sheet.formulaRows[49] = sheet.formulaRows[55] ?? [];
    sheet.formulaRows[55] = tmpForm;

    const afterSort = await fx.writeService.executeTargetedCellsTestWrite({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      targets,
      previewSnapshot: previewSnap,
    });
    expect(afterSort.committed).toBe(false);
    expect(afterSort.requiresRePreview).toBe(true);
    expect(fx.rig.getTotalWrites()).toBe(0);

    // 1c. Restore original order & execute cleanly -> ONLY rows 50 & 56 column 8 change!
    const tmpF2 = sheet.formattedRows[49] ?? [];
    sheet.formattedRows[49] = sheet.formattedRows[55] ?? [];
    sheet.formattedRows[55] = tmpF2;
    const tmpForm2 = sheet.formulaRows[49] ?? [];
    sheet.formulaRows[49] = sheet.formulaRows[55] ?? [];
    sheet.formulaRows[55] = tmpForm2;
    const beforeSnapshotMatrix = sheet.formattedRows.map((r) => [...r]);

    const cleanRes = await fx.writeService.executeTargetedCellsTestWrite({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      targets,
    });
    expect(cleanRes.committed).toBe(true);
    expect(cleanRes.requiresRePreview).toBe(false);
    expect(cleanRes.updatedCellsCount).toBe(2);

    // Byte-for-byte check across ALL 61 rows x 11 cols!
    for (let r = 0; r < beforeSnapshotMatrix.length; r += 1) {
      const beforeRow = beforeSnapshotMatrix[r] ?? [];
      const afterRow = sheet.formattedRows[r] ?? [];
      for (let c = 0; c < beforeRow.length; c += 1) {
        if ((r === 49 || r === 55) && c === 8) {
          expect(afterRow[c]).toBe(r === 49 ? '新精修中文 50' : '新精修中文 56');
        } else {
          expect(afterRow[c]).toBe(beforeRow[c]);
        }
      }
    }
  });

  it('验收 2：人工改单元格与“结果为 "" 的公式单元格”均保留原值并标记冲突，不覆盖', async () => {
    const formattedRows = [
      SUBSHEET_HEADERS,
      [
        '#R_HUMAN',
        'https://www.youtube.com/watch?v=h1',
        '2026-10-01',
        '视频',
        '10',
        '1',
        '100',
        'r1',
        '预览时原文',
        '',
        '',
      ],
      [
        '#R_EMPTY_FORMULA',
        'https://www.youtube.com/watch?v=f1',
        '2026-10-02',
        '视频',
        '20',
        '2',
        '200',
        'r2',
        '',
        '',
        '',
      ],
      [
        '#R_SAFE',
        'https://www.youtube.com/watch?v=s1',
        '2026-10-03',
        '视频',
        '30',
        '3',
        '300',
        'r3',
        '可更新旧值',
        '',
        '',
      ],
    ];
    const formulaRows = [
      SUBSHEET_HEADERS,
      [
        '#R_HUMAN',
        'https://www.youtube.com/watch?v=h1',
        '2026-10-01',
        '视频',
        '10',
        '1',
        '100',
        'r1',
        '预览时原文',
        '',
        '',
      ],
      // Formatted display value is "" (empty string!), but formula starts with "=" -> MUST be protected!
      [
        '#R_EMPTY_FORMULA',
        'https://www.youtube.com/watch?v=f1',
        '2026-10-02',
        '视频',
        '20',
        '2',
        '200',
        'r2',
        '=IF(A3="","","")',
        '',
        '',
      ],
      [
        '#R_SAFE',
        'https://www.youtube.com/watch?v=s1',
        '2026-10-03',
        '视频',
        '30',
        '3',
        '300',
        'r3',
        '可更新旧值',
        '',
        '',
      ],
    ];

    const fx = await setupFullSandboxFixture({
      subRows: formattedRows,
      subFormulaRows: formulaRows,
    });
    const sheet = fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`);
    if (!sheet) throw Error('SHEET_MISSING');

    const previewSnap = await loadStrictSubSheetFullSnapshot({
      host: fx.rig.host,
      spreadsheetId: fx.subId,
      sheetGid: fx.subGid,
      platform: 'youtube',
    });

    // Simulate human editing Row 2's contentTextTranslated after preview!
    if (sheet.formattedRows[1]) sheet.formattedRows[1][8] = '人工刚刚手改过的文案';
    if (sheet.formulaRows[1]) sheet.formulaRows[1][8] = '人工刚刚手改过的文案';

    const res = await fx.writeService.executeTargetedCellsTestWrite({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      previewSnapshot: previewSnap,
      targets: [
        {
          sheetRowNumber: 2,
          expectedPostId: '#R_HUMAN',
          columnKey: 'contentTextTranslated',
          nextValue: '程序覆盖值1',
        },
        {
          sheetRowNumber: 3,
          expectedPostId: '#R_EMPTY_FORMULA',
          columnKey: 'contentTextTranslated',
          nextValue: '程序覆盖值2',
        },
        {
          sheetRowNumber: 4,
          expectedPostId: '#R_SAFE',
          columnKey: 'contentTextTranslated',
          nextValue: '安全更新值3',
        },
      ],
    });

    expect(res.committed).toBe(true);
    expect(res.updatedCellsCount).toBe(1);
    expect(
      res.conflicts.some((c) => c.kind === 'CELL_CHANGED_CONFLICT' && c.postId === '#R_HUMAN'),
    ).toBe(true);
    expect(
      res.conflicts.some(
        (c) => c.kind === 'FORMULA_CELL_PROTECTED' && c.postId === '#R_EMPTY_FORMULA',
      ),
    ).toBe(true);
    // Verify human edit and empty-string formula are BOTH untouched!
    expect(sheet.formattedRows[1]?.[8]).toBe('人工刚刚手改过的文案');
    expect(sheet.formulaRows[2]?.[8]).toBe('=IF(A3="","","")');
    expect(sheet.formattedRows[3]?.[8]).toBe('安全更新值3');
  });

  it('验收 3：追加远端已成功但响应丢失 + 崩溃重启 + 回读恢复：零重复追加且目标贴文仅存在 1 条', async () => {
    const fx = await setupFullSandboxFixture({
      faults: { dropAppendResponseAfterWriting: true },
    });

    const interrupted = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({
          postId: '#NEW_CRASH_01',
          postUrl: 'https://www.youtube.com/watch?v=crash01',
          publishedAtIso: '2026-12-13T06:00:00Z',
          contentTextTranslated: '崩溃前已写到远端的贴文',
        }),
      ],
    });

    expect(interrupted.status).toBe('pending_review');
    expect(interrupted.subsheetStatus).toBe('pending_review');
    expect(fx.rig.getMasterWrites()).toBe(0);
    const appendCountBeforeRecovery = fx.rig.writeLog.filter((w) => w.op === 'appendRows').length;
    expect(appendCountBeforeRecovery).toBe(1);

    // Simulate process restart & recovery scan
    fx.rig.faults.dropAppendResponseAfterWriting = false;
    const restartedWriteStore = new PostLibraryWriteStore(fx.db);
    restartedWriteStore.recoverInterruptedBatches();
    const restartedService = new PostLibraryWriteService(
      fx.rig.host,
      fx.libraryStore,
      restartedWriteStore,
      fx.sandbox,
      fx.syncService,
      fx.metrics,
      undefined,
      { todayYmdProvider: () => '2026-12-13' },
    );

    const reconciled = await restartedService.reconcileBatch(fx.accountScope, interrupted.id);
    expect(reconciled.remainingPendingCount).toBe(0);
    // Strictly read-only reconcile: confirms sub-sheet & leaves master for explicit action (0 remote writes!)
    expect(reconciled.batch.status).toBe('partial');
    expect(reconciled.batch.subsheetStatus).toBe('confirmed');
    expect(reconciled.batch.masterStatus).toBe('pending');
    expect(reconciled.batch.newlyAddedPostIds).toEqual(['#NEW_CRASH_01']);
    expect(fx.rig.getMasterWrites()).toBe(0);

    // Explicit separate master writeback settles master & completes batch with 0 extra sub-sheet writes!
    const completed = await restartedService.retryMasterOnly(fx.accountScope, interrupted.id);
    expect(completed.status).toBe('completed');
    expect(completed.subsheetStatus).toBe('confirmed');
    expect(completed.masterStatus).toBe('confirmed');
    expect(fx.rig.getMasterWrites()).toBe(1);

    // ZERO duplicate append calls!
    const appendCountAfterRecovery = fx.rig.writeLog.filter((w) => w.op === 'appendRows').length;
    expect(appendCountAfterRecovery).toBe(1);

    // Target post exists EXACTLY ONCE in remote sub-sheet!
    const subSheet = fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`);
    const matches = (subSheet?.formattedRows ?? []).filter((r) => r[0] === '#NEW_CRASH_01');
    expect(matches).toHaveLength(1);
  });

  it('验收 4：子表成功核对但母表失败 -> 仅重试母表时子表零写入、内容不变且去重贴文数准确不累加', async () => {
    const fx = await setupFullSandboxFixture({
      faults: { failMasterWritesWith: '503 Service Unavailable (simulated master failure)' },
    });

    const partial = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({ postId: '#NEW_M4_A', postUrl: 'https://www.youtube.com/watch?v=m4a' }),
        makeUnifiedPost({ postId: '#NEW_M4_B', postUrl: 'https://www.youtube.com/watch?v=m4b' }),
      ],
    });

    expect(partial.status).toBe('pending_review');
    expect(partial.subsheetStatus).toBe('confirmed');
    expect(partial.masterStatus).toBe('pending_review');

    const subWritesBeforeRetry = fx.rig.getSubSheetWrites(fx.subId);
    const subMatrixBeforeRetry = (
      fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`)?.formattedRows ?? []
    ).map((r) => [...r]);

    // Fix master fault and retry ONLY master!
    fx.rig.faults.failMasterWritesWith = null;
    const retried = await fx.writeService.retryMasterOnly(fx.accountScope, partial.id);

    expect(retried.status).toBe('completed');
    expect(retried.subsheetStatus).toBe('confirmed');
    expect(retried.masterStatus).toBe('confirmed');
    // ZERO additional writes to sub-sheet!
    expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(subWritesBeforeRetry);
    expect(fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`)?.formattedRows).toEqual(
      subMatrixBeforeRetry,
    );

    // Master row now has exact deduplicated total = 4 (2 original + 2 newly appended, NEVER double-counted!)
    const masterSheet = fx.rig.sheetsByKey.get(`${fx.masterId}:目录`);
    expect(masterSheet?.formattedRows[1]?.[3]).toBe('2026-12-13');
    expect(masterSheet?.formattedRows[1]?.[4]).toBe('4');
  });

  it('验收 5：超长字段（>49,500 且含 Emoji 代理对）隔离落盘、邻列不错位，且确认截断回写后仍永久保留本地全文', async () => {
    const fx = await setupFullSandboxFixture();
    // Construct > 51,000 chars with emoji surrogate pairs spanning the truncation boundary!
    const oversizeAudioZh = `${'中'.repeat(49_400)}${'🙏✨🎉🔥'.repeat(500)}`;
    expect(oversizeAudioZh.length).toBeGreaterThan(MAX_SAFE_CELL_CHARS);

    const batch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({
          postId: '#OVERSIZE_POST_1',
          postUrl: 'https://www.youtube.com/watch?v=ov1',
          contentTextTranslated: '超长贴文正常中文',
          audioTextTranslated: oversizeAudioZh,
          audioText: 'ADJACENT_COL_MUST_NOT_SHIFT',
        }),
        makeUnifiedPost({
          postId: '#NORMAL_POST_2',
          postUrl: 'https://www.youtube.com/watch?v=norm2',
          contentTextTranslated: '同批次正常贴文',
          audioTextTranslated: '正常音频中文',
          audioText: 'normal raw audio',
        }),
      ],
    });

    expect(batch.status).toBe('partial');
    expect(batch.subsheetStatus).toBe('confirmed');
    expect(batch.masterStatus).toBe('confirmed');

    // Verify normal post AND adjacent column of oversize post are written in exact columns (no shift!)
    const subSheet = fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`);
    const ovRow = subSheet?.formattedRows.find((r) => r[0] === '#OVERSIZE_POST_1');
    const normRow = subSheet?.formattedRows.find((r) => r[0] === '#NORMAL_POST_2');
    expect(ovRow?.[8]).toBe('超长贴文正常中文');
    expect(ovRow?.[9]).toBe(''); // Reserved empty slot for quarantined oversize column!
    expect(ovRow?.[10]).toBe('ADJACENT_COL_MUST_NOT_SHIFT'); // Adjacent column did NOT shift!
    expect(normRow?.[8]).toBe('同批次正常贴文');
    expect(normRow?.[9]).toBe('正常音频中文');

    // Verify full text persisted & recoverable in SQLite quarantine
    const quarantines = fx.writeStore.listQuarantine(fx.accountScope, { batchId: batch.id });
    expect(quarantines).toHaveLength(1);
    const qRec = quarantines[0];
    if (!qRec) throw Error('QUARANTINE_MISSING');
    expect(qRec.fullValue).toBe(oversizeAudioZh);
    expect(qRec.charLength).toBe(oversizeAudioZh.length);
    expect(qRec.sheetRowNumber).toBe(4);

    // Must require explicit confirmation!
    await expect(
      fx.writeService.executeTruncatedQuarantineWrite({
        accountScope: fx.accountScope,
        quarantineId: qRec.id,
        confirmed: false,
      }),
    ).rejects.toThrow(/TRUNCATE_CONFIRMATION_REQUIRED/);

    // Insert a row BEFORE row 4 to prove truncated writeback re-locates exact row by postId!
    const shiftedInsert = [
      '#SHIFT_BEFORE_OV',
      'https://www.youtube.com/watch?v=sh1',
      '2026-11-01',
      '视频',
      '1',
      '0',
      '5',
      's',
      '插在前面',
      '',
      '',
    ];
    subSheet?.formattedRows.splice(2, 0, [...shiftedInsert]);
    subSheet?.formulaRows.splice(2, 0, [...shiftedInsert]);

    const truncRes = await fx.writeService.executeTruncatedQuarantineWrite({
      accountScope: fx.accountScope,
      quarantineId: qRec.id,
      confirmed: true,
    });
    expect(truncRes.resolvedRowNumber).toBe(5); // Relocated from 4 -> 5!
    expect(truncRes.writtenValue.length).toBeLessThanOrEqual(MAX_SAFE_CELL_CHARS);
    expect(truncRes.writtenValue).toContain('完整保留于本地');
    // Verify ZERO broken UTF-16 lone surrogates in truncated output!
    expect(truncRes.writtenValue.isWellFormed()).toBe(true);
    expect(truncateCellSafelyWithNotice(oversizeAudioZh).truncatedValue.isWellFormed()).toBe(true);

    // Local SQLite STILL holds complete original 51k+ text!
    const persistedAfter = fx.writeStore.getQuarantine(fx.accountScope, qRec.id);
    expect(persistedAfter?.status).toBe('written_truncated');
    expect(persistedAfter?.fullValue).toBe(oversizeAudioZh);
  });

  it('验收 6：今天检查无新贴文时库存最新发布时间仍保持三个月前，仅更新最近成功采集时间，且过滤条件与仅更新指标不误计新增', async () => {
    const fx = await setupFullSandboxFixture({
      nowMs: Date.parse('2026-12-13T09:00:00Z'),
      todayYmd: '2026-12-13',
    });

    const pageBefore = fx.libraryStore.getPage(fx.accountScope, fx.page.id);
    expect(pageBefore?.latestPostPublishedAtIso?.startsWith('2026-09-10')).toBe(true);

    // Run today's check with ONLY a metrics update on existing post #P001 and restricted filter (recentDays=7, minLikes=50)
    const batch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      options: {
        recentDays: 7,
        maxCount: 20,
        minLikes: 50,
        duplicatePolicy: 'update_metrics',
      },
      candidatePosts: [
        makeUnifiedPost({
          postId: '#P001',
          postUrl: 'https://www.youtube.com/watch?v=vid001',
          publishedAtIso: '2026-09-10T08:00:00Z',
          likesCount: 555,
          commentsCount: 14,
          viewsCount: 3000,
        }),
      ],
    });

    expect(batch.status).toBe('completed');
    expect(fx.rig.sheetsByKey.get(`${fx.subId}:贴文库`)?.formattedRows[1]?.slice(4, 7)).toEqual([
      '555',
      '14',
      '3000',
    ]);
    // Partial filter scope is explicitly recorded (does not pretend full completion!)
    expect(batch.filterScope.isPartialScope).toBe(true);
    expect(batch.filterScope.recentDays).toBe(7);
    expect(batch.filterScope.minLikes).toBe(50);
    // Metrics-only update MUST NOT count as newly added!
    expect(batch.newlyAddedPostIds).toEqual([]);

    const pageAfter = fx.libraryStore.getPage(fx.accountScope, fx.page.id);
    // Inventory newest publish time stays 3 months ago (2026-09-10), while lastCrawlSucceededAtMs updates to today!
    expect(pageAfter?.latestPostPublishedAtIso?.startsWith('2026-09-10')).toBe(true);
    expect(pageAfter?.lastCrawlSucceededAtMs).toBe(Date.parse('2026-12-13T09:00:00Z'));
    expect(pageAfter?.masterLastExportDate).toBe('2026-12-13');
  });

  it('验收 7：崩溃中断 + 清理任务摘要 + 重启后，贴文库存、收藏、超长完整原文与未决意图全部完好', async () => {
    const fx = await setupFullSandboxFixture();

    // Bookmark an existing post
    const postsBefore = fx.libraryStore.queryPosts({
      accountScope: fx.accountScope,
      directoryId: fx.directory.id,
      pageId: fx.page.id,
      limit: 50,
    }).posts;
    const firstPost = postsBefore[0];
    if (!firstPost) throw Error('POST_MISSING');
    fx.libraryStore.setBookmark({
      accountScope: fx.accountScope,
      directoryId: fx.directory.id,
      postRowId: firstPost.id,
      bookmarked: true,
    });

    // 1. Run a completed batch (cleanable summary)
    const completedBatch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({
          postId: '#DONE_BATCH_1',
          postUrl: 'https://www.youtube.com/watch?v=done1',
        }),
      ],
    });
    expect(completedBatch.status).toBe('completed');

    // 2. Run a batch that creates an oversize quarantine record
    const oversizeText = '长'.repeat(50_200);
    const ovBatch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({
          postId: '#OV_KEEP_1',
          postUrl: 'https://www.youtube.com/watch?v=ovkeep1',
          audioTextTranslated: oversizeText,
        }),
      ],
    });
    expect(ovBatch.status).toBe('partial');

    // 3. Create an interrupted pending_review batch with unsettled intent
    fx.rig.faults.dropAppendResponseAfterWriting = true;
    const crashedBatch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: [
        makeUnifiedPost({
          postId: '#CRASH_KEEP_1',
          postUrl: 'https://www.youtube.com/watch?v=ck1',
        }),
      ],
    });
    expect(crashedBatch.status).toBe('pending_review');

    // Dismiss completed summaries + simulate restart!
    const dismissedCount = fx.writeStore.dismissCompletedSummaries(
      fx.accountScope,
      fx.directory.id,
    );
    expect(dismissedCount).toBe(1);

    const restartedWriteStore = new PostLibraryWriteStore(fx.db);
    restartedWriteStore.recoverInterruptedBatches();
    const restartedLibraryStore = new PostLibraryStore(fx.db);

    // Completed summary dismissed, while unsettled batch + intents + quarantine + posts + bookmarks are 100% intact!
    const visibleBatches = restartedWriteStore.listBatches(fx.accountScope, fx.directory.id);
    expect(visibleBatches.some((b) => b.id === completedBatch.id)).toBe(false);
    expect(visibleBatches.some((b) => b.id === crashedBatch.id)).toBe(true);
    expect(
      restartedWriteStore.listUnsettledIntents(fx.accountScope, fx.directory.id).length,
    ).toBeGreaterThan(0);

    const quarantineAfter = restartedWriteStore.listQuarantine(fx.accountScope, {
      directoryId: fx.directory.id,
    });
    expect(quarantineAfter).toHaveLength(1);
    expect(quarantineAfter[0]?.fullValue).toBe(oversizeText);

    const postsAfter = restartedLibraryStore.queryPosts({
      accountScope: fx.accountScope,
      directoryId: fx.directory.id,
      pageId: fx.page.id,
      limit: 50,
    }).posts;
    expect(postsAfter.length).toBeGreaterThanOrEqual(4);
    expect(postsAfter.find((p) => p.id === firstPost.id)?.bookmarked).toBe(true);
  });

  it('验收 8：后台任务完成不抢画廊焦点/勾选/滚动、查看本次新增精确命中、软暂停完成在途后停止领取新块', async () => {
    // 8a. SSE event classification: write update returns 'tasks' ONLY (NEVER refreshes active gallery/posts!)
    expect(
      classifyPluginSseEvent(
        { reason: 'plugin:post-exporter:post-exporter-write-updated', topics: ['plugins'] },
        'post-exporter',
      ),
    ).toBe('tasks');
    // View key distinguishes newlyAdded batch filter cleanly from normal gallery browsing
    const normalKey = buildPostsViewKey({
      accountScopePrefix: 'acc1',
      directoryId: 'dir1',
      route: 'all',
      pageId: null,
      platform: '',
      filter: 'all',
      search: '',
      sort: 'likes_desc',
      offset: 0,
    });
    const newlyAddedKey = buildPostsViewKey({
      accountScopePrefix: 'acc1',
      directoryId: 'dir1',
      route: 'all',
      pageId: null,
      platform: '',
      filter: 'all',
      search: '',
      sort: 'likes_desc',
      offset: 0,
      batchId: 'wb_123',
    });
    expect(newlyAddedKey).not.toBe(normalKey);

    // 8b. Exact newlyAdded filter + soft pause stopping after in-flight chunk 0 completes
    const fx = await setupFullSandboxFixture();
    // Create 105 new posts -> appendChunks splits into 2 chunks (DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS = 100 -> 100 + 5)!
    const manyNewPosts = Array.from({ length: 105 }, (_, i) =>
      makeUnifiedPost({
        postId: `#BULK_${String(i + 1).padStart(3, '0')}`,
        postUrl: `https://www.youtube.com/watch?v=bulk${i + 1}`,
        publishedAtIso: '2026-12-13T05:00:00Z',
        contentTextTranslated: `批量贴文 ${i + 1}`,
      }),
    );

    const pausedBatch = await fx.writeService.executeSinglePageUpdate({
      accountScope: fx.accountScope,
      pageId: fx.page.id,
      confirmSandboxTarget: true,
      skipEnrich: true,
      candidatePosts: manyNewPosts,
      onAfterChunkSubmitted: (chunkIndex) => {
        if (chunkIndex === 0) {
          // Request soft pause immediately after chunk 0 finishes!
          const running = fx.writeStore
            .listBatches(fx.accountScope, fx.directory.id)
            .find((b) => b.status === 'running');
          if (running) {
            fx.writeService.pauseBatch(fx.accountScope, running.id);
          }
        }
      },
    });

    expect(pausedBatch.status).toBe('paused');
    const intents = fx.writeStore.listBatchIntents(fx.accountScope, pausedBatch.id);
    expect(intents).toHaveLength(3);
    // In-flight chunk 0 (50 rows) finished & was readback-verified confirmed; chunks 1 & 2 were NOT claimed!
    expect(intents[0]?.status).toBe('confirmed');
    expect(intents[1]?.status).toBe('planned');
    expect(intents[2]?.status).toBe('planned');
    expect(pausedBatch.newlyAddedPostIds).toHaveLength(50);

    // "查看本次新增" queries ONLY the exact confirmed newly added postIds!
    const newlyAddedQuery = fx.libraryStore.queryPosts({
      accountScope: fx.accountScope,
      directoryId: fx.directory.id,
      pageId: fx.page.id,
      postIds: pausedBatch.newlyAddedPostIds,
      limit: 200,
    });
    expect(newlyAddedQuery.total).toBe(50);
    expect(newlyAddedQuery.posts.every((p) => p.postId.startsWith('#BULK_'))).toBe(true);
    expect(newlyAddedQuery.posts.some((p) => p.postId === '#P001')).toBe(false);
  });
});
