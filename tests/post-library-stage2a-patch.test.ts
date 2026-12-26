import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  UnifiedPostRecordSchema,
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
      for (let r = r1; r <= r2; r += 1) {
        colVals.push(matrix[r - 1]?.[c] ?? '');
      }
      cols.push(colVals);
    }
    return cols;
  }
  const rows: string[][] = [];
  for (let r = r1; r <= r2; r += 1) {
    const rowVals: string[] = [];
    for (let c = c1; c <= c2; c += 1) {
      rowVals.push(matrix[r - 1]?.[c] ?? '');
    }
    rows.push(rowVals);
  }
  return rows;
}

interface SheetState {
  readonly spreadsheetId: string;
  sheetId: number;
  title: string;
  formattedRows: string[][];
  formulaRows: string[][];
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

function createRig(params: {
  readonly masterId: string;
  readonly masterGid: number;
  readonly masterRows: readonly (readonly string[])[];
  readonly subSheets: readonly {
    readonly spreadsheetId: string;
    readonly sheetId: number;
    readonly title: string;
    readonly formattedRows: readonly (readonly string[])[];
    readonly formulaRows?: readonly (readonly string[])[];
  }[];
  readonly faults?: {
    dropAppendResponseAfterWriting?: boolean;
    dropMasterResponseAfterWriting?: boolean;
    failMasterWritesWith?: string | null;
  };
  readonly initialEmail?: string;
}) {
  const sheetsByKey = new Map<string, SheetState>();
  const metaBySpreadsheet = new Map<
    string,
    {
      spreadsheetId: string;
      title: string;
      sheets: { sheetId: number; title: string; rowCount: number; columnCount: number }[];
    }
  >();

  const registerSheet = (s: SheetState) => {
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

  let currentAuth: {
    authorized: boolean;
    authorizedEmail: string | null;
    lastError: string | null;
  } = {
    authorized: true,
    authorizedEmail: params.initialEmail ?? 'sandbox-tester@example.com',
    lastError: null,
  };

  const faults = params.faults ?? {};
  const writeLog: {
    op: 'batchUpdateCells' | 'appendRows' | 'createSheetTab';
    spreadsheetId: string;
    sheetName: string;
    count: number;
  }[] = [];

  const getSheet = (spreadsheetId: string, sheetName: string): SheetState => {
    const clean = sheetName.replace(/^'|'$/g, '').replace(/''/g, "'");
    const hit = sheetsByKey.get(`${spreadsheetId}:${clean}`);
    if (!hit) throw Error(`UNKNOWN_SHEET:${spreadsheetId}:${clean}`);
    return hit;
  };

  const ac = new AbortController();
  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: 'memory-patch-test',
    signal: ac.signal,
    storage: { openSqlite: () => wrapSqlite(new DatabaseSync(':memory:')) },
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
      status: async () => ({ ...currentAuth }),
      parseSpreadsheetId: (raw) => {
        const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (spreadsheetId) => {
        const meta = metaBySpreadsheet.get(spreadsheetId);
        if (!meta) throw Error(`UNKNOWN_SPREADSHEET:${spreadsheetId}`);
        return meta;
      },
      readSheetValues: async (spreadsheetId, sheetName) => {
        const s = getSheet(spreadsheetId, sheetName);
        return {
          formattedRows: s.formattedRows.map((r) => [...r]),
          formulaRows: s.formulaRows.map((r) => [...r]),
        };
      },
      readHeaderRow: async (spreadsheetId, sheetName) => {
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
      batchUpdateCells: async (spreadsheetId, sheetName, updates) => {
        writeLog.push({ op: 'batchUpdateCells', spreadsheetId, sheetName, count: updates.length });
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
        if (spreadsheetId === params.masterId && faults.dropMasterResponseAfterWriting) {
          faults.dropMasterResponseAfterWriting = false;
          throw Error('ECONNRESET: socket hang up after master commit');
        }
      },
      appendRows: async (spreadsheetId, sheetName, rows) => {
        writeLog.push({ op: 'appendRows', spreadsheetId, sheetName, count: rows.length });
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
    events: { emit: () => {} },
    log: () => {},
  };

  return {
    host,
    sheetsByKey,
    metaBySpreadsheet,
    writeLog,
    faults,
    setAuth: (next: {
      authorized: boolean;
      authorizedEmail: string | null;
      lastError?: string | null;
    }) => {
      currentAuth = {
        authorized: next.authorized,
        authorizedEmail: next.authorizedEmail,
        lastError: next.lastError ?? null,
      };
    },
    getSubSheetWrites: (subId: string) => writeLog.filter((w) => w.spreadsheetId === subId).length,
    getMasterWrites: () => writeLog.filter((w) => w.spreadsheetId === params.masterId).length,
    getTotalWrites: () => writeLog.length,
  };
}

function makePost(i = 0, overrides: Partial<UnifiedPostRecord> = {}): UnifiedPostRecord {
  const publishedAtIso = overrides.publishedAtIso ?? '2026-12-12T10:00:00Z';
  return UnifiedPostRecordSchema.parse({
    platform: overrides.platform ?? 'youtube',
    postId: overrides.postId ?? `#NEW${i}`,
    postUrl: overrides.postUrl ?? `https://example.org/post/${i}`,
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
    sourceUrl: overrides.sourceUrl ?? 'https://www.youtube.com/@sandbox_page_1',
    rawPacketSource: overrides.rawPacketSource ?? 'test',
    capturedAtMs: overrides.capturedAtMs ?? Date.parse('2026-12-13T08:00:00Z'),
    contentText: overrides.contentText ?? `raw ${i}`,
    contentTextTranslated: overrides.contentTextTranslated ?? `NEW_TEXT_${i}`,
    imageUrls: overrides.imageUrls ?? [],
    hostedImageUrl: overrides.hostedImageUrl ?? null,
    ocrText: overrides.ocrText ?? '',
    ocrTextTranslated: overrides.ocrTextTranslated ?? '',
    audioText: overrides.audioText ?? '',
    audioTextTranslated: overrides.audioTextTranslated ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 100 + i,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 10,
    sharesCount: overrides.sharesCount !== undefined ? overrides.sharesCount : 0,
    viewsCount: overrides.viewsCount !== undefined ? overrides.viewsCount : 1000,
  });
}

function mutateBoth(sheet: SheetState, fn: (m: string[][]) => void): void {
  fn(sheet.formattedRows);
  fn(sheet.formulaRows);
}

async function setupPatchFixture(options?: {
  readonly subRows?: readonly (readonly string[])[];
  readonly extraSubSheets?: readonly {
    readonly spreadsheetId: string;
    readonly sheetId: number;
    readonly title: string;
    readonly formattedRows: readonly (readonly string[])[];
  }[];
  readonly faults?: {
    dropAppendResponseAfterWriting?: boolean;
    dropMasterResponseAfterWriting?: boolean;
    failMasterWritesWith?: string | null;
  };
  readonly hooks?: {
    readonly fetchCandidates?: Stage2ACandidateFetchHook;
    readonly enrichPosts?: Stage2AEnrichHook;
  };
  readonly sqlitePath?: string;
}) {
  const rawDb = new DatabaseSync(options?.sqlitePath ?? ':memory:');
  const db = wrapSqlite(rawDb);
  const accountScope = computeAccountScopeHash('sandbox-tester@example.com');
  const masterId = 'TEST_MASTER_001';
  const masterGid = 0;
  const subId = 'TEST_SUB_001';
  const subGid = 0;

  const masterRows = [
    ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
    [
      'https://www.youtube.com/@sandbox_page_1',
      '沙盒测试专页 A',
      `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=${subGid}`,
      '2026-09-10',
      '2',
    ],
  ];

  const defaultSubRows = [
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

  const rig = createRig({
    masterId,
    masterGid,
    masterRows,
    subSheets: [
      {
        spreadsheetId: subId,
        sheetId: subGid,
        title: '贴文库',
        formattedRows: options?.subRows ?? defaultSubRows,
      },
      ...(options?.extraSubSheets ?? []),
    ],
    ...(options?.faults ? { faults: options.faults } : {}),
  });

  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(rig.host, libraryStore, metrics);
  const allowedSubSheets = [
    { spreadsheetId: subId, sheetGid: subGid },
    ...(options?.extraSubSheets ?? []).map((s) => ({
      spreadsheetId: s.spreadsheetId,
      sheetGid: s.sheetId,
    })),
  ];
  const sandbox = new Stage2ASandboxGuard('memory-patch-test', {
    version: 1,
    enabled: true,
    label: 'test',
    allowedAccountScope: accountScope,
    masterSpreadsheetId: masterId,
    masterSheetGid: masterGid,
    allowedSubSheets,
  });

  let currentNow = Date.parse('2026-12-13T08:00:00Z');
  let currentYmd = '2026-12-13';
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
      todayYmdProvider: () => currentYmd,
      ...(options?.hooks?.fetchCandidates
        ? { fetchCandidates: options.hooks.fetchCandidates }
        : {}),
      ...(options?.hooks?.enrichPosts ? { enrichPosts: options.hooks.enrichPosts } : {}),
    },
  );

  const directory = await syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=${masterGid}`,
    name: '测试副本母表',
    syncNow: true,
  });
  const page = libraryStore.listPages({ accountScope, directoryId: directory.id })[0];
  if (!page) throw Error('FIXTURE_PAGE_MISSING');
  await syncService.syncPageSubSheet(accountScope, page.id);

  const master = rig.sheetsByKey.get(`${masterId}:目录`);
  const sub = rig.sheetsByKey.get(`${subId}:贴文库`);
  if (!master || !sub) throw Error('FIXTURE_SHEET_MISSING');

  return {
    rawDb,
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
    directory,
    page: libraryStore.getPage(accountScope, page.id) ?? page,
    master,
    sub,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    setTodayYmd: (ymd: string) => {
      currentYmd = ymd;
    },
  };
}

describe('Stage 2A Independent Re-Acceptance Patch — Groups A / B / C & Crash Recovery', () => {
  it('对照：单条正常追加，逐字段核对内容和母表统计准确写入', async () => {
    const fx = await setupPatchFixture();
    try {
      const batch = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
      });
      expect(batch.status).toBe('completed');
      expect(batch.subsheetStatus).toBe('confirmed');
      expect(batch.masterStatus).toBe('confirmed');
      expect(fx.sub.formattedRows.at(-1)?.[8]).toBe('NEW_TEXT_0');
      expect(fx.master.formattedRows[1]?.slice(3)).toEqual(['2026-12-13', '3']);
      expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(1);
      expect(fx.rig.getMasterWrites()).toBe(1);
    } finally {
      fx.db.close();
    }
  });

  it('A1：子表刚提交时母表原行前插行，绝不覆盖另一专页统计且不标完成', async () => {
    const fx = await setupPatchFixture();
    try {
      const batch = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
        onAfterChunkSubmitted: () => {
          mutateBoth(fx.master, (m) =>
            m.splice(1, 0, [
              'https://example.org/other',
              'other',
              'https://docs.google.com/spreadsheets/d/OTHER/edit#gid=0',
              '2000-01-01',
              '777',
            ]),
          );
        },
      });
      expect(batch.status).toBe('partial');
      expect(batch.subsheetStatus).toBe('confirmed');
      expect(batch.masterStatus).toBe('pending_review');
      expect(fx.master.formattedRows[1]?.slice(3)).toEqual(['2000-01-01', '777']);
      expect(fx.rig.getMasterWrites()).toBe(0);
    } finally {
      fx.db.close();
    }
  });

  it('A2：超长隔离后交换两列（两格均空），截断写回拒绝错列写入并保留完整原文', async () => {
    const fx = await setupPatchFixture();
    try {
      const fullText = '中'.repeat(51_000);
      const batch = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0, { audioTextTranslated: fullText, audioText: '' })],
      });
      const q = fx.writeStore.listQuarantine(fx.accountScope, { batchId: batch.id })[0];
      expect(q).toBeDefined();
      mutateBoth(fx.sub, (m) => {
        for (const row of m) {
          const a = row[9] ?? '';
          const b = row[10] ?? '';
          row[9] = b;
          row[10] = a;
        }
      });
      const beforeWrites = fx.rig.getTotalWrites();
      await expect(
        fx.writeService.executeTruncatedQuarantineWrite({
          accountScope: fx.accountScope,
          quarantineId: q?.id ?? '',
          confirmed: true,
        }),
      ).rejects.toThrow(/HEADER_DRIFT|COLUMN_DRIFT|QUARANTINE/);
      expect(fx.sub.formattedRows.at(-1)?.[9]).toBe('');
      expect(fx.rig.getTotalWrites()).toBe(beforeWrites);
      expect(fx.writeStore.getQuarantine(fx.accountScope, q?.id ?? '')?.fullValue).toBe(fullText);
    } finally {
      fx.db.close();
    }
  });

  it('A3：首个分片提交后授权账号切换，后续分片与母表立即中止，切回原账号后可只读核对', async () => {
    const fx = await setupPatchFixture();
    try {
      const posts = Array.from({ length: 105 }, (_, i) => makePost(i));
      const batch = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            fx.rig.setAuth({ authorized: true, authorizedEmail: 'other@example.com' });
          }
        },
      });
      expect(batch.status).toBe('pending_review');
      expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(1);
      expect(fx.rig.getMasterWrites()).toBe(0);

      // Reconcile while still switched must reject
      await expect(fx.writeService.reconcileBatch(fx.accountScope, batch.id)).rejects.toThrow(
        /授权账号已切换/,
      );

      // Switch back to original account -> read-only reconcile verifies 50 confirmed, 55 planned, 0 writes!
      fx.rig.setAuth({ authorized: true, authorizedEmail: 'sandbox-tester@example.com' });
      const rec = await fx.writeService.reconcileBatch(fx.accountScope, batch.id);
      expect(rec.batch.status).not.toBe('completed');
      expect(rec.unsubmittedChunks).toBe(2);
      expect(rec.unsubmittedRows).toBe(55);
      expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(1);
      expect(fx.rig.getMasterWrites()).toBe(0);
    } finally {
      fx.db.close();
    }
  });

  it('A4：分片间同名页签替换（gid 变化）与目标列移动，均在提交前阻断后续分片', async () => {
    // Case 1: Same-name tab replaced (gid 0 -> 999) after chunk 0
    const fx1 = await setupPatchFixture();
    try {
      const posts = Array.from({ length: 105 }, (_, i) => makePost(i));
      const b1 = await fx1.writeService.executeSinglePageUpdate({
        accountScope: fx1.accountScope,
        pageId: fx1.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const meta = fx1.rig.metaBySpreadsheet.get(fx1.subId);
            if (meta?.sheets[0]) meta.sheets[0].sheetId = 999;
          }
        },
      });
      expect(b1.status).toBe('pending_review');
      expect(fx1.rig.getSubSheetWrites(fx1.subId)).toBe(1);
      expect(fx1.rig.getMasterWrites()).toBe(0);
    } finally {
      fx1.db.close();
    }

    // Case 2: Target column swapped after chunk 0
    const fx2 = await setupPatchFixture();
    try {
      const posts = Array.from({ length: 105 }, (_, i) => makePost(i));
      const b2 = await fx2.writeService.executeSinglePageUpdate({
        accountScope: fx2.accountScope,
        pageId: fx2.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            mutateBoth(fx2.sub, (m) => {
              for (const row of m) {
                const a = row[7] ?? '';
                const b = row[8] ?? '';
                row[7] = b;
                row[8] = a;
              }
            });
          }
        },
      });
      expect(b2.status).toBe('pending_review');
      expect(fx2.rig.getSubSheetWrites(fx2.subId)).toBe(1);
      expect(fx2.rig.getMasterWrites()).toBe(0);
    } finally {
      fx2.db.close();
    }
  });

  it('A5：更新多片时下片目标行在第 0 片后被人工编辑，第 1 片拦截并保留人工编辑', async () => {
    // 100 existing rows x 3 updated metric columns (likes/comments/views) = 300 cells -> 2 chunks (200 + 100)
    const rows: string[][] = [SUBSHEET_HEADERS];
    for (let i = 0; i < 100; i += 1) {
      rows.push([
        `#U${i}`,
        `https://example.org/u/${i}`,
        '2026-12-01 08:00',
        '视频',
        '10',
        '1',
        '100',
        `raw ${i}`,
        `zh ${i}`,
        '',
        '',
      ]);
    }
    const fx = await setupPatchFixture({ subRows: rows });
    try {
      const incoming = Array.from({ length: 100 }, (_, i) =>
        makePost(i, {
          postId: `#U${i}`,
          postUrl: `https://example.org/u/${i}`,
          likesCount: 500 + i,
          commentsCount: 50 + i,
          viewsCount: 5000 + i,
        }),
      );
      const batch = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        options: { duplicatePolicy: 'update_metrics' },
        candidatePosts: incoming,
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            // Mutate row 50 (m[49], inside chunk 1!) likes cell manually before chunk 1 executes!
            mutateBoth(fx.sub, (m) => {
              const targetRow = m[49];
              if (targetRow) targetRow[4] = '999999';
            });
          }
        },
      });
      expect(batch.status).toBe('pending_review');
      expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(1);
      expect(fx.rig.getMasterWrites()).toBe(0);
      expect(fx.sub.formattedRows[1]?.slice(4, 7)).toEqual(['500', '50', '5000']);
      expect(fx.sub.formattedRows[49]?.[4]).toBe('999999');
    } finally {
      fx.db.close();
    }
  });

  it('A6：绑定 A → B → A（代次递增）后，旧预览、旧核对、旧母表重试与旧隔离截断均被拒绝且零写入', async () => {
    const subBId = 'TEST_SUB_B';
    const fx = await setupPatchFixture({
      extraSubSheets: [
        {
          spreadsheetId: subBId,
          sheetId: 0,
          title: '贴文库',
          formattedRows: [SUBSHEET_HEADERS],
        },
      ],
    });
    try {
      // Create a preview AND an oversize quarantine under generation 1 (binding A)
      const { batch: previewBatch } = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        candidatePosts: [makePost(1)],
      });
      const batchWithQ = await fx.writeService.executeSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(2, { audioTextTranslated: '中'.repeat(51_000) })],
      });
      const q = fx.writeStore.listQuarantine(fx.accountScope, { batchId: batchWithQ.id })[0];
      expect(q).toBeDefined();

      // Rebind A -> B, sync directory, then B -> A, sync directory (bindingGeneration incremented twice!)
      mutateBoth(fx.master, (m) => {
        if (m[1]) m[1][2] = `https://docs.google.com/spreadsheets/d/${subBId}/edit#gid=0`;
      });
      await fx.syncService.syncDirectory(fx.accountScope, fx.directory.id);
      mutateBoth(fx.master, (m) => {
        if (m[1]) m[1][2] = `https://docs.google.com/spreadsheets/d/${fx.subId}/edit#gid=0`;
      });
      await fx.syncService.syncDirectory(fx.accountScope, fx.directory.id);

      const writesBefore = fx.rig.getTotalWrites();
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: previewBatch.id,
        }),
      ).rejects.toThrow(/BINDING_STALE_REBOUND/);

      await expect(
        fx.writeService.executeTruncatedQuarantineWrite({
          accountScope: fx.accountScope,
          quarantineId: q?.id ?? '',
          confirmed: true,
        }),
      ).rejects.toThrow(/SUBSHEET_BINDING_CHANGED/);

      expect(fx.rig.getTotalWrites()).toBe(writesBefore);
    } finally {
      fx.db.close();
    }
  });

  it('B1 & B2：软暂停与首片丢响应重启 -> 仅核对只读不推进且区分 50 已确认 / 55 未提交，显式续跑补齐零重复', async () => {
    // B1: Soft pause at chunk 0 -> reconcile stays paused, 0 master writes
    const fxPause = await setupPatchFixture();
    try {
      const posts = Array.from({ length: 105 }, (_, i) => makePost(i));
      const paused = await fxPause.writeService.executeSinglePageUpdate({
        accountScope: fxPause.accountScope,
        pageId: fxPause.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const running = fxPause.writeStore
              .listBatches(fxPause.accountScope, fxPause.directory.id)
              .find((b) => b.status === 'running');
            if (running) fxPause.writeService.pauseBatch(fxPause.accountScope, running.id);
          }
        },
      });
      expect(paused.status).toBe('paused');
      const rec = await fxPause.writeService.reconcileBatch(fxPause.accountScope, paused.id);
      const intents = fxPause.writeStore
        .listBatchIntents(fxPause.accountScope, paused.id)
        .map((i) => i.status);
      expect(intents).toEqual(['confirmed', 'planned', 'planned']);
      expect(rec.batch.status).toBe('paused');
      expect(rec.unsubmittedChunks).toBe(2);
      expect(rec.unsubmittedRows).toBe(55);
      expect(fxPause.rig.getMasterWrites()).toBe(0);
    } finally {
      fxPause.db.close();
    }

    // B2: Drop response on chunk 0 -> restart -> read-only reconcile -> explicit resume -> 105 exact rows!
    const fxDrop = await setupPatchFixture({ faults: { dropAppendResponseAfterWriting: true } });
    try {
      const posts = Array.from({ length: 105 }, (_, i) => makePost(i));
      const interrupted = await fxDrop.writeService.executeSinglePageUpdate({
        accountScope: fxDrop.accountScope,
        pageId: fxDrop.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
      });
      expect(interrupted.status).toBe('pending_review');
      fxDrop.rig.faults.dropAppendResponseAfterWriting = false;

      const store2 = new PostLibraryWriteStore(fxDrop.db);
      store2.recoverInterruptedBatches();
      const svc2 = new PostLibraryWriteService(
        fxDrop.rig.host,
        fxDrop.libraryStore,
        store2,
        fxDrop.sandbox,
        fxDrop.syncService,
        fxDrop.metrics,
        undefined,
        { todayYmdProvider: () => '2026-12-13' },
      );

      const rec = await svc2.reconcileBatch(fxDrop.accountScope, interrupted.id);
      expect(rec.batch.status).not.toBe('completed');
      expect(rec.remainingPendingCount).toBe(2);
      expect(rec.unsubmittedRows).toBe(55);
      expect(fxDrop.rig.getMasterWrites()).toBe(0);
      expect(fxDrop.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW'))).toHaveLength(50);

      // Explicit user-confirmed resume submits ONLY remaining 55 rows (2 chunks) + 1 master write!
      const resumed = await svc2.resumeRemainingChunks({
        accountScope: fxDrop.accountScope,
        batchId: interrupted.id,
        confirmResume: true,
      });
      expect(resumed.status).toBe('completed');
      expect(resumed.subsheetStatus).toBe('confirmed');
      expect(resumed.masterStatus).toBe('confirmed');
      expect(fxDrop.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW'))).toHaveLength(105);
      expect(fxDrop.master.formattedRows[1]?.slice(3)).toEqual(['2026-12-13', '107']);
      expect(fxDrop.rig.getMasterWrites()).toBe(1);
    } finally {
      fxDrop.db.close();
    }
  });

  it('B3 & B4：仅预览/已终止核对被拒、并发核对被拒、母表丢响应零重发、跨天重试保留原业务日期且保护人工改写', async () => {
    // Preview-only reconcile rejected with 0 writes
    const fx = await setupPatchFixture();
    try {
      const { batch: previewOnly } = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
      });
      await expect(fx.writeService.reconcileBatch(fx.accountScope, previewOnly.id)).rejects.toThrow(
        /RECONCILE_NOT_ALLOWED_FOR_STATE/,
      );
      expect(fx.rig.getTotalWrites()).toBe(0);
    } finally {
      fx.db.close();
    }

    // Master lost ACK: BOTH reconcileBatch AND retryMasterOnly settle with 0 duplicate writes!
    const fxLostAck = await setupPatchFixture({ faults: { dropMasterResponseAfterWriting: true } });
    try {
      const b = await fxLostAck.writeService.executeSinglePageUpdate({
        accountScope: fxLostAck.accountScope,
        pageId: fxLostAck.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
      });
      expect(b.masterStatus).toBe('pending_review');
      expect(fxLostAck.master.formattedRows[1]?.[4]).toBe('3');
      expect(fxLostAck.rig.getMasterWrites()).toBe(1);

      const retried = await fxLostAck.writeService.retryMasterOnly(fxLostAck.accountScope, b.id);
      expect(retried.status).toBe('completed');
      expect(retried.masterStatus).toBe('confirmed');
      expect(fxLostAck.rig.getMasterWrites()).toBe(1);
    } finally {
      fxLostAck.db.close();
    }

    // Cross-day retry preserves original businessDateYmd ('2026-12-13'), AND manual edit blocks overwrite!
    const fxCrossDay = await setupPatchFixture({
      faults: { failMasterWritesWith: '503 before master write' },
    });
    try {
      const b = await fxCrossDay.writeService.executeSinglePageUpdate({
        accountScope: fxCrossDay.accountScope,
        pageId: fxCrossDay.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
      });
      expect(b.masterStatus).toBe('pending_review');
      fxCrossDay.rig.faults.failMasterWritesWith = null;
      // Advance wall clock to NEXT DAY!
      fxCrossDay.setTodayYmd('2026-12-14');

      // First test manual edit protection on master row -> conflict, 0 new master writes!
      mutateBoth(fxCrossDay.master, (m) => {
        if (m[1]) m[1][4] = '888';
      });
      const writesBeforeManualConflict = fxCrossDay.rig.getMasterWrites();
      const conflicted = await fxCrossDay.writeService.retryMasterOnly(
        fxCrossDay.accountScope,
        b.id,
      );
      expect(conflicted.masterStatus).toBe('pending_review');
      expect(fxCrossDay.rig.getMasterWrites()).toBe(writesBeforeManualConflict);
      expect(fxCrossDay.master.formattedRows[1]?.[4]).toBe('888');

      // Restore master row to baseline '2', retry on 2026-12-14 -> writes original '2026-12-13'!
      mutateBoth(fxCrossDay.master, (m) => {
        if (m[1]) m[1][4] = '2';
      });
      const completed = await fxCrossDay.writeService.retryMasterOnly(
        fxCrossDay.accountScope,
        b.id,
      );
      expect(completed.status).toBe('completed');
      expect(fxCrossDay.master.formattedRows[1]?.slice(3)).toEqual(['2026-12-13', '3']);
    } finally {
      fxCrossDay.db.close();
    }

    // Concurrent reconcile/retry rejected while batch is running
    const fxConc = await setupPatchFixture();
    try {
      let concurrentErr = '';
      await fxConc.writeService.executeSinglePageUpdate({
        accountScope: fxConc.accountScope,
        pageId: fxConc.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
        onAfterChunkSubmitted: async () => {
          const running = fxConc.writeStore
            .listBatches(fxConc.accountScope, fxConc.directory.id)
            .find((b) => b.status === 'running');
          if (running) {
            try {
              await fxConc.writeService.reconcileBatch(fxConc.accountScope, running.id);
            } catch (err) {
              concurrentErr = err instanceof Error ? err.message : String(err);
            }
          }
        },
      });
      expect(concurrentErr).toMatch(/RECONCILE_CONCURRENT_RUNNING/);
    } finally {
      fxConc.db.close();
    }
  });

  it('C1 & C2：预览绑定校验（缺失/不存在/过期/重放/改参数/确认后改表）与逐字段回读防误确认', async () => {
    let fetchCalls = 0;
    const fx = await setupPatchFixture({
      hooks: {
        fetchCandidates: async () => {
          fetchCalls += 1;
          return [makePost(0)];
        },
        enrichPosts: async ({ posts }) => posts,
      },
    });
    try {
      // Missing & nonexistent previewBatchId -> rejected, 0 writes
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
        }),
      ).rejects.toThrow(/PREVIEW_REQUIRED/);
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: 'missing-preview-id',
        }),
      ).rejects.toThrow(/PREVIEW_NOT_FOUND/);

      // Option-changed preview -> rejected, 0 writes
      const { batch: pOpt } = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        options: { duplicatePolicy: 'update_metrics', maxCount: 50 },
      });
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: pOpt.id,
          options: { duplicatePolicy: 'skip', maxCount: 50 },
        }),
      ).rejects.toThrow(/PREVIEW_OPTIONS_CHANGED/);

      // Expired preview (> 30 min) -> rejected, 0 writes
      const { batch: pExp } = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
      });
      fx.setNow(Date.parse('2026-12-13T08:40:00Z'));
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: pExp.id,
        }),
      ).rejects.toThrow(/PREVIEW_EXPIRED/);
      expect(fx.rig.getTotalWrites()).toBe(0);

      // Real staged plan (preparePlan: true) -> sheet modified after confirm -> stops with 0 writes!
      const { batch: pDrift, preview: driftSummary } =
        await fx.writeService.previewSinglePageUpdate({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          preparePlan: true,
        });
      expect(driftSummary.hasCandidatePayload).toBe(true);
      expect(driftSummary.newAppendCount).toBe(1);
      expect(fetchCalls).toBe(1);
      mutateBoth(fx.sub, (m) => {
        if (m[1]) m[1][4] = '999';
      });
      const driftRun = await fx.writeService.startSinglePageUpdateAsync({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        previewBatchId: pDrift.id,
      });
      for (let i = 0; i < 200 && fx.writeService.hasActiveExecution(); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const driftDone = fx.writeStore.getBatch(fx.accountScope, driftRun.id);
      expect(driftDone?.status).toBe('failed');
      expect(driftDone?.lastError).toMatch(/SHEET_CHANGED_AFTER_PREVIEW/);
      expect(fx.rig.getTotalWrites()).toBe(0);

      // Replay same consumed previewBatchId -> rejected!
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: pDrift.id,
        }),
      ).rejects.toThrow(/PREVIEW_ALREADY_CONSUMED/);

      // Unchanged sheet with preparePlan: true -> executes staged plan WITHOUT re-fetching!
      const { batch: pOk } = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        preparePlan: true,
      });
      expect(fetchCalls).toBe(2);
      const okRun = await fx.writeService.startSinglePageUpdateAsync({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        previewBatchId: pOk.id,
      });
      for (let i = 0; i < 200 && fx.writeService.hasActiveExecution(); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(fetchCalls).toBe(2); // Did NOT re-crawl after staged plan!
      const okDone = fx.writeStore.getBatch(fx.accountScope, okRun.id);
      expect(okDone?.status).toBe('completed');
      expect(fx.rig.getTotalWrites()).toBe(2);
    } finally {
      fx.db.close();
    }

    // C2: Post-append field mismatch before readback -> NOT confirmed, NOT in newlyAddedPostIds, 0 master writes
    const fxField = await setupPatchFixture();
    try {
      const b = await fxField.writeService.executeSinglePageUpdate({
        accountScope: fxField.accountScope,
        pageId: fxField.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
        onAfterChunkSubmitted: () => {
          mutateBoth(fxField.sub, (m) => {
            const last = m.at(-1);
            if (last) last[8] = 'OTHER_TEXT';
          });
        },
      });
      expect(b.status).toBe('pending_review');
      expect(b.subsheetStatus).toBe('pending_review');
      expect(b.newlyAddedPostIds).not.toContain('#NEW0');
      expect(fxField.rig.getMasterWrites()).toBe(0);
    } finally {
      fxField.db.close();
    }
  });

  it('真实临时文件 SQLite 关闭并重开数据库崩溃恢复测试：收藏、全文隔离与未决分片零丢失、续跑零重复', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'post-library-stage2a-sqlite-'));
    const sqlitePath = join(tempDir, 'plugin.sqlite');
    let rawDb2: DatabaseSync | null = null;
    try {
      const fx1 = await setupPatchFixture({
        sqlitePath,
        faults: { dropAppendResponseAfterWriting: true },
      });
      // Bookmark an existing post + record an oversize quarantine on an earlier batch
      const existingPosts = fx1.libraryStore.queryPosts({
        accountScope: fx1.accountScope,
        directoryId: fx1.directory.id,
        pageId: fx1.page.id,
      }).posts;
      const firstPost = existingPosts[0];
      expect(firstPost).toBeDefined();
      const bmRes = fx1.libraryStore.setBookmarkDetailed({
        accountScope: fx1.accountScope,
        directoryId: fx1.directory.id,
        postRowId: firstPost?.id ?? '',
        bookmarked: true,
      });
      expect(bmRes.ok).toBe(true);

      // Run 105-post append where chunk 0 commits remotely then drops ACK!
      const posts = Array.from({ length: 105 }, (_, i) =>
        i === 0 ? makePost(i, { audioTextTranslated: '长'.repeat(50_200) }) : makePost(i),
      );
      const interrupted = await fx1.writeService.executeSinglePageUpdate({
        accountScope: fx1.accountScope,
        pageId: fx1.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: posts,
      });
      expect(interrupted.status).toBe('pending_review');
      expect(fx1.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW'))).toHaveLength(50);

      // REAL DATABASE CLOSE on disk (simulates full process exit / restart!)
      fx1.db.close();

      // Reopen a brand-new DatabaseSync handle against the same on-disk sqlite file!
      fx1.rig.faults.dropAppendResponseAfterWriting = false;
      rawDb2 = new DatabaseSync(sqlitePath);
      const quickCheck = rawDb2.prepare('PRAGMA quick_check').get() as { quick_check?: string };
      const fkCheck = rawDb2.prepare('PRAGMA foreign_key_check').all();
      expect(quickCheck.quick_check).toBe('ok');
      expect(fkCheck).toHaveLength(0);

      const db2 = wrapSqlite(rawDb2);
      const libStore2 = new PostLibraryStore(db2);
      const writeStore2 = new PostLibraryWriteStore(db2);
      const recovered = writeStore2.recoverInterruptedBatches();
      expect(recovered.batchesRecovered).toBeGreaterThanOrEqual(0);

      // Verify bookmark & full oversize text survived real DB close/reopen intact!
      const postsAfterReopen = libStore2.queryPosts({
        accountScope: fx1.accountScope,
        directoryId: fx1.directory.id,
        pageId: fx1.page.id,
        filter: 'bookmarked',
      }).posts;
      expect(postsAfterReopen.map((p) => p.id)).toContain(firstPost?.id);
      const qAfterReopen = writeStore2.listQuarantine(fx1.accountScope, {
        batchId: interrupted.id,
      })[0];
      expect(qAfterReopen?.fullValue.length).toBe(50_200);

      // Reconstruct services on reopened DB, run read-only reconcile -> 50 confirmed, 55 planned, 0 writes
      const syncService2 = new PostLibrarySyncService(fx1.rig.host, libStore2, fx1.metrics);
      const svc2 = new PostLibraryWriteService(
        fx1.rig.host,
        libStore2,
        writeStore2,
        fx1.sandbox,
        syncService2,
        fx1.metrics,
        undefined,
        { todayYmdProvider: () => '2026-12-13' },
      );

      const writesBeforeReconcile = fx1.rig.getTotalWrites();
      const rec = await svc2.reconcileBatch(fx1.accountScope, interrupted.id);
      expect(fx1.rig.getTotalWrites()).toBe(writesBeforeReconcile);
      expect(rec.unsubmittedChunks).toBe(2);
      expect(rec.unsubmittedRows).toBe(55);
      expect(rec.batch.status).not.toBe('completed');

      // Explicit user-confirmed resume -> submits remaining 55 rows only, 0 duplicates, updates master!
      const resumed = await svc2.resumeRemainingChunks({
        accountScope: fx1.accountScope,
        batchId: interrupted.id,
        confirmResume: true,
      });
      // Resumed completion with SDK numeric & null verification
      expect(resumed.subsheetStatus).toBe('confirmed');
      expect(resumed.masterStatus).toBe('confirmed');
      expect(fx1.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW'))).toHaveLength(105);
      expect(fx1.master.formattedRows[1]?.slice(3)).toEqual(['2026-12-13', '107']);
      expect(fx1.rig.getMasterWrites()).toBe(1);
    } finally {
      try {
        rawDb2?.close();
      } catch {
        // ignore close error
      }
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {
        // Windows SQLite WAL handle release tolerance
      }
    }
  });

  it('D1：同批次互斥——双窗口并发续跑、续跑与核对并发、母表重试双并发均仅允许单执行者', async () => {
    // 1) Parallel double resumeRemainingChunks on 105-post paused batch -> strictly 105 rows, 105 unique IDs, 3 sub writes, 1 master write!
    const fx1 = await setupPatchFixture();
    try {
      const paused = await fx1.writeService.executeSinglePageUpdate({
        accountScope: fx1.accountScope,
        pageId: fx1.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: Array.from({ length: 105 }, (_, i) => makePost(i)),
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const cur = fx1.writeStore
              .listBatches(fx1.accountScope, fx1.directory.id)
              .find((b) => b.status === 'running');
            if (cur) fx1.writeService.pauseBatch(fx1.accountScope, cur.id);
          }
        },
      });
      expect(paused.status).toBe('paused');
      const [r1, r2] = await Promise.allSettled([
        fx1.writeService.resumeRemainingChunks({
          accountScope: fx1.accountScope,
          batchId: paused.id,
          confirmResume: true,
        }),
        fx1.writeService.resumeRemainingChunks({
          accountScope: fx1.accountScope,
          batchId: paused.id,
          confirmResume: true,
        }),
      ]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual(['fulfilled', 'rejected']);
      const added = fx1.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW')).map((r) => r[0]);
      expect(added).toHaveLength(105);
      expect(new Set(added).size).toBe(105);
      expect(fx1.rig.getSubSheetWrites(fx1.subId)).toBe(3);
      expect(fx1.rig.getMasterWrites()).toBe(1);
    } finally {
      fx1.db.close();
    }

    // 2) Concurrent resume + reconcile arriving simultaneously -> mutually exclusive
    const fx2 = await setupPatchFixture();
    try {
      const paused = await fx2.writeService.executeSinglePageUpdate({
        accountScope: fx2.accountScope,
        pageId: fx2.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: Array.from({ length: 105 }, (_, i) => makePost(i)),
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const cur = fx2.writeStore
              .listBatches(fx2.accountScope, fx2.directory.id)
              .find((b) => b.status === 'running');
            if (cur) fx2.writeService.pauseBatch(fx2.accountScope, cur.id);
          }
        },
      });
      const [resResume, resReconcile] = await Promise.allSettled([
        fx2.writeService.resumeRemainingChunks({
          accountScope: fx2.accountScope,
          batchId: paused.id,
          confirmResume: true,
        }),
        fx2.writeService.reconcileBatch(fx2.accountScope, paused.id),
      ]);
      expect(resResume.status).toBe('fulfilled');
      expect(resReconcile.status).toBe('rejected');
      expect(fx2.rig.getMasterWrites()).toBe(1);
    } finally {
      fx2.db.close();
    }

    // 3) Concurrent retryMasterOnly + retryMasterOnly arriving simultaneously -> at most 1 master write!
    const fx3 = await setupPatchFixture({ faults: { failMasterWritesWith: '503 temp error' } });
    try {
      const partial = await fx3.writeService.executeSinglePageUpdate({
        accountScope: fx3.accountScope,
        pageId: fx3.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost(0)],
      });
      expect(partial.masterStatus).toBe('pending_review');
      fx3.rig.faults.failMasterWritesWith = null;
      const beforeMaster = fx3.rig.getMasterWrites();
      const [m1, m2] = await Promise.allSettled([
        fx3.writeService.retryMasterOnly(fx3.accountScope, partial.id),
        fx3.writeService.retryMasterOnly(fx3.accountScope, partial.id),
      ]);
      expect([m1.status, m2.status].sort()).toEqual(['fulfilled', 'rejected']);
      expect(fx3.rig.getMasterWrites()).toBe(beforeMaster + 1);
    } finally {
      fx3.db.close();
    }
  });

  it('D2：首次提交与续跑共享分片保护——片间外部加同 ID、人工编辑、插行、返回空公式、仅大小写不同 ID、非首片丢响应', async () => {
    // 1) External #NEW102 inserted between chunks on BOTH initial submit AND resume -> strictly 1 copy, 0 master writes
    for (const mode of ['initial', 'resume'] as const) {
      const fx = await setupPatchFixture();
      try {
        let batchId = '';
        if (mode === 'resume') {
          const paused = await fx.writeService.executeSinglePageUpdate({
            accountScope: fx.accountScope,
            pageId: fx.page.id,
            confirmSandboxTarget: true,
            skipEnrich: true,
            candidatePosts: Array.from({ length: 105 }, (_, i) => makePost(i)),
            onAfterChunkSubmitted: (i) => {
              if (i === 0) {
                const cur = fx.writeStore
                  .listBatches(fx.accountScope, fx.directory.id)
                  .find((b) => b.status === 'running');
                if (cur) fx.writeService.pauseBatch(fx.accountScope, cur.id);
              }
            },
          });
          batchId = paused.id;
        }
        const origAppend = fx.rig.host.googleSheets.appendRows;
        let injected = false;
        fx.rig.host.googleSheets.appendRows = async (...args) => {
          await origAppend(...args);
          if (!injected) {
            injected = true;
            mutateBoth(fx.sub, (m) =>
              m.push([
                '#NEW102',
                'https://example.org/post/102',
                '',
                '视频',
                '',
                '',
                '',
                'manual',
                'manual',
                '',
                '',
              ]),
            );
          }
        };
        const res =
          mode === 'initial'
            ? await fx.writeService.executeSinglePageUpdate({
                accountScope: fx.accountScope,
                pageId: fx.page.id,
                confirmSandboxTarget: true,
                skipEnrich: true,
                candidatePosts: Array.from({ length: 105 }, (_, i) => makePost(i)),
              })
            : await fx.writeService.resumeRemainingChunks({
                accountScope: fx.accountScope,
                batchId,
                confirmResume: true,
              });
        expect(injected).toBe(true);
        expect(res.status).toBe('pending_review');
        expect(fx.sub.formattedRows.filter((r) => r[0] === '#NEW102')).toHaveLength(1);
        expect(res.newlyAddedPostIds).not.toContain('#NEW102');
        expect(fx.rig.getMasterWrites()).toBe(0);
      } finally {
        fx.db.close();
      }
    }

    // 2) Resume between-chunk manual edit on row 101 col 6 + formula returning "" + row insert + case-sensitive ID
    const make100Rows = () => [
      SUBSHEET_HEADERS,
      ...Array.from({ length: 100 }, (_, i) => [
        `#U${i}`,
        `https://example.org/u/${i}`,
        '2026-12-01 08:00',
        '视频',
        '10',
        '1',
        '100',
        `raw ${i}`,
        `zh ${i}`,
        '',
        '',
      ]),
    ];
    const make100Updates = () =>
      Array.from({ length: 100 }, (_, i) =>
        makePost(i, {
          postId: `#U${i}`,
          postUrl: `https://example.org/u/${i}`,
          likesCount: 500 + i,
          commentsCount: 50 + i,
          viewsCount: 5000 + i,
        }),
      );

    // 2a) Manual edit row 101 col 6 = '999999' between resumed chunks
    const fxEdit = await setupPatchFixture({ subRows: make100Rows() });
    try {
      const paused = await fxEdit.writeService.executeSinglePageUpdate({
        accountScope: fxEdit.accountScope,
        pageId: fxEdit.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        options: { duplicatePolicy: 'update_metrics' },
        candidatePosts: make100Updates(),
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const cur = fxEdit.writeStore
              .listBatches(fxEdit.accountScope, fxEdit.directory.id)
              .find((b) => b.status === 'running');
            if (cur) fxEdit.writeService.pauseBatch(fxEdit.accountScope, cur.id);
          }
        },
      });
      const planned = fxEdit.writeStore
        .listBatchIntents(fxEdit.accountScope, paused.id)
        .filter((z) => z.status === 'planned');
      const targetCell = (
        JSON.parse(planned.at(-1)?.payloadJson ?? '{}') as {
          cells: { sheetRowNumber: number; colIndex: number }[];
        }
      ).cells.at(-1);
      expect(targetCell).toBeDefined();
      const origUpd = fxEdit.rig.host.googleSheets.batchUpdateCells;
      let injected = false;
      fxEdit.rig.host.googleSheets.batchUpdateCells = async (...args) => {
        await origUpd(...args);
        if (!injected && args[0] === fxEdit.subId && targetCell) {
          injected = true;
          mutateBoth(fxEdit.sub, (m) => {
            const row = m[targetCell.sheetRowNumber - 1];
            if (row) row[targetCell.colIndex] = '999999';
          });
        }
      };
      const res = await fxEdit.writeService.resumeRemainingChunks({
        accountScope: fxEdit.accountScope,
        batchId: paused.id,
        confirmResume: true,
      });
      expect(res.status).toBe('pending_review');
      expect(
        fxEdit.sub.formattedRows[(targetCell?.sheetRowNumber ?? 1) - 1]?.[
          targetCell?.colIndex ?? 0
        ],
      ).toBe('999999');
      expect(fxEdit.rig.getMasterWrites()).toBe(0);
    } finally {
      fxEdit.db.close();
    }

    // 2b) Formula returning "" (=IF(A101="","","")) injected before resume -> preserved!
    const fxFormula = await setupPatchFixture({ subRows: make100Rows() });
    try {
      const paused = await fxFormula.writeService.executeSinglePageUpdate({
        accountScope: fxFormula.accountScope,
        pageId: fxFormula.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        options: { duplicatePolicy: 'update_metrics' },
        candidatePosts: make100Updates(),
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const cur = fxFormula.writeStore
              .listBatches(fxFormula.accountScope, fxFormula.directory.id)
              .find((b) => b.status === 'running');
            if (cur) fxFormula.writeService.pauseBatch(fxFormula.accountScope, cur.id);
          }
        },
      });
      // Inject formula returning "" on row 50 col 4 (inside chunk 1!)
      const fRow = fxFormula.sub.formattedRows[49];
      const formRow = fxFormula.sub.formulaRows[49];
      if (fRow && formRow) {
        fRow[4] = '';
        formRow[4] = '=IF(A50="","","")';
      }
      const res = await fxFormula.writeService.resumeRemainingChunks({
        accountScope: fxFormula.accountScope,
        batchId: paused.id,
        confirmResume: true,
      });
      expect(res.status).toBe('pending_review');
      expect(fxFormula.sub.formulaRows[49]?.[4]).toBe('=IF(A50="","","")');
      expect(fxFormula.rig.getMasterWrites()).toBe(0);
    } finally {
      fxFormula.db.close();
    }

    // 2c) Row inserted before resume shifts row identity -> blocked cleanly!
    const fxShift = await setupPatchFixture({ subRows: make100Rows() });
    try {
      const paused = await fxShift.writeService.executeSinglePageUpdate({
        accountScope: fxShift.accountScope,
        pageId: fxShift.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        options: { duplicatePolicy: 'update_metrics' },
        candidatePosts: make100Updates(),
        onAfterChunkSubmitted: (i) => {
          if (i === 0) {
            const cur = fxShift.writeStore
              .listBatches(fxShift.accountScope, fxShift.directory.id)
              .find((b) => b.status === 'running');
            if (cur) fxShift.writeService.pauseBatch(fxShift.accountScope, cur.id);
          }
        },
      });
      mutateBoth(fxShift.sub, (m) =>
        m.splice(40, 0, [
          '#INSERTED',
          'https://example.org/ins',
          '',
          '视频',
          '1',
          '1',
          '1',
          '',
          '',
          '',
          '',
        ]),
      );
      const writesBefore = fxShift.rig.getSubSheetWrites(fxShift.subId);
      const res = await fxShift.writeService.resumeRemainingChunks({
        accountScope: fxShift.accountScope,
        batchId: paused.id,
        confirmResume: true,
      });
      expect(res.status).toBe('pending_review');
      expect(fxShift.rig.getSubSheetWrites(fxShift.subId)).toBe(writesBefore);
      expect(fxShift.rig.getMasterWrites()).toBe(0);
    } finally {
      fxShift.db.close();
    }

    // 2d) Case-only ID difference (#caseA vs #CASEA) stays distinct & never collides
    const fxCase = await setupPatchFixture();
    try {
      const b = await fxCase.writeService.executeSinglePageUpdate({
        accountScope: fxCase.accountScope,
        pageId: fxCase.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [
          makePost(1, { postId: '#caseA', postUrl: 'https://example.org/ca1' }),
          makePost(2, { postId: '#CASEA', postUrl: 'https://example.org/ca2' }),
        ],
      });
      expect(b.status).toBe('completed');
      const ids = fxCase.sub.formattedRows.map((r) => r[0]);
      expect(ids).toContain('#caseA');
      expect(ids).toContain('#CASEA');
    } finally {
      fxCase.db.close();
    }

    // 2e) Non-first chunk (chunk 1) drops ACK after committing -> reconcile confirms 100 (0 writes) + resume adds only 5!
    const fxChunk1Drop = await setupPatchFixture();
    try {
      const origAppend = fxChunk1Drop.rig.host.googleSheets.appendRows;
      let appendSeq = 0;
      fxChunk1Drop.rig.host.googleSheets.appendRows = async (...args) => {
        appendSeq += 1;
        await origAppend(...args);
        if (appendSeq === 2) {
          throw Error('ECONNRESET after chunk 1 committed');
        }
      };
      const inter = await fxChunk1Drop.writeService.executeSinglePageUpdate({
        accountScope: fxChunk1Drop.accountScope,
        pageId: fxChunk1Drop.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: Array.from({ length: 105 }, (_, i) => makePost(i)),
      });
      expect(inter.status).toBe('pending_review');
      expect(fxChunk1Drop.sub.formattedRows.filter((r) => r[0]?.startsWith('#NEW'))).toHaveLength(
        100,
      );
      const writesBeforeRec = fxChunk1Drop.rig.getTotalWrites();
      const rec = await fxChunk1Drop.writeService.reconcileBatch(
        fxChunk1Drop.accountScope,
        inter.id,
      );
      expect(fxChunk1Drop.rig.getTotalWrites()).toBe(writesBeforeRec);
      expect(rec.unsubmittedChunks).toBe(1);
      expect(rec.unsubmittedRows).toBe(5);

      const done = await fxChunk1Drop.writeService.resumeRemainingChunks({
        accountScope: fxChunk1Drop.accountScope,
        batchId: inter.id,
        confirmResume: true,
      });
      expect(done.status).toBe('completed');
      const newIds = fxChunk1Drop.sub.formattedRows
        .filter((r) => r[0]?.startsWith('#NEW'))
        .map((r) => r[0]);
      expect(newIds).toHaveLength(105);
      expect(new Set(newIds).size).toBe(105);
      expect(fxChunk1Drop.master.formattedRows[1]?.slice(3)).toEqual(['2026-12-13', '107']);
    } finally {
      fxChunk1Drop.db.close();
    }
  });

  it('D3 & D4：服务端真实计划强约束（目标检查/损坏计划/真实空计划/已消费）+ 生成计划期间实时进度 + 数值/空值零 undefined 写入', async () => {
    let fetchCalls = 0;
    let enrichCalls = 0;
    let releaseFetch: (() => void) | null = null;
    let releaseEnrich: (() => void) | null = null;
    let mode: 'normal' | 'empty' = 'normal';

    const fx = await setupPatchFixture({
      hooks: {
        fetchCandidates: async ({ reportProgress }) => {
          fetchCalls += 1;
          if (mode === 'empty') return [];
          reportProgress(2, '2026-12-12T10:00:00Z');
          if (releaseFetch) {
            await new Promise<void>((resolve) => {
              const prev = releaseFetch;
              releaseFetch = () => {
                prev?.();
                resolve();
              };
            });
          }
          return [
            makePost(0, {
              postId: '#NUM_OK',
              postUrl: 'https://example.org/num-ok',
              likesCount: 4321,
              commentsCount: 89,
              viewsCount: 98765,
            }),
            makePost(1, {
              postId: '#NULL_OK',
              postUrl: 'https://example.org/null-ok',
              likesCount: null,
              commentsCount: null,
              sharesCount: null,
              viewsCount: null,
            }),
          ];
        },
        enrichPosts: async ({ posts, reportEnrich }) => {
          enrichCalls += 1;
          reportEnrich({
            audioDone: 1,
            audioTotal: 2,
            waitingService: 'NotebookLM',
            waitingSinceMs: Date.parse('2026-12-13T08:00:05Z'),
          });
          if (releaseEnrich) {
            await new Promise<void>((resolve) => {
              const prev = releaseEnrich;
              releaseEnrich = () => {
                prev?.();
                resolve();
              };
            });
          }
          return posts;
        },
      },
    });
    try {
      // 1) Target-check-only preview (preparePlan: false) -> server MUST reject with 0 crawls & 0 writes!
      const targetOnly = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        preparePlan: false,
      });
      expect(targetOnly.preview.hasCandidatePayload).toBe(false);
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: targetOnly.batch.id,
        }),
      ).rejects.toThrow(/PREVIEW_PLAN_REQUIRED/);
      expect(fetchCalls).toBe(0);
      expect(fx.rig.getTotalWrites()).toBe(0);

      // 2) Corrupted staged_plan_json -> server MUST reject with PREVIEW_PLAN_CORRUPTED, 0 crawls, 0 writes!
      const corruptPreview = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        preparePlan: true,
      });
      fx.db
        .prepare('UPDATE library_write_batches SET staged_plan_json = ? WHERE id = ?')
        .run('{invalid-json', corruptPreview.batch.id);
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: corruptPreview.batch.id,
        }),
      ).rejects.toThrow(/PREVIEW_PLAN_CORRUPTED/);
      expect(fx.rig.getTotalWrites()).toBe(0);

      // 3) Real empty plan (preparePlan: true, 0 candidates) -> ACCEPTED, 0 sub writes, 1 master write, completed!
      mode = 'empty';
      const emptyPlan = await fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        preparePlan: true,
      });
      expect(emptyPlan.preview.hasCandidatePayload).toBe(true);
      expect(emptyPlan.preview.incomingCount).toBe(0);
      const emptyRun = await fx.writeService.startSinglePageUpdateAsync({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        previewBatchId: emptyPlan.batch.id,
      });
      for (let i = 0; i < 200 && fx.writeService.hasActiveExecution(); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(fx.writeStore.getBatch(fx.accountScope, emptyRun.id)?.status).toBe('completed');
      expect(fx.rig.getSubSheetWrites(fx.subId)).toBe(0);
      expect(fx.rig.getMasterWrites()).toBe(1);

      // 4) Controllable delayed preparePlan -> live progress persisted mid-flight (foundPostsCount + waitingService),
      //    then confirm & execute reuses staged result (no re-fetch/re-enrich) AND writes exact numbers + '' (NEVER 'undefined')!
      mode = 'normal';
      const fetchCallsBefore = fetchCalls;
      const enrichCallsBefore = enrichCalls;
      const priorBatchIds = new Set(
        fx.writeStore.listBatches(fx.accountScope, fx.directory.id).map((b) => b.id),
      );
      let fetchGateResolve: (() => void) | null = null;
      let enrichGateResolve: (() => void) | null = null;
      releaseFetch = () => {
        fetchGateResolve?.();
      };
      releaseEnrich = () => {
        enrichGateResolve?.();
      };

      const enrichPlanOptions = {
        enrich: {
          translateText: true,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: true,
          rehostImages: false,
          targetLang: 'zh-CN',
        },
      };
      const previewPromise = fx.writeService.previewSinglePageUpdate({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        preparePlan: true,
        options: enrichPlanOptions,
      });

      // Wait for Stage 2 progress on the NEWLY created preview batch mid-flight!
      let midStage2Batch = null;
      for (let i = 0; i < 80; i += 1) {
        const list = fx.writeStore.listBatches(fx.accountScope, fx.directory.id);
        midStage2Batch = list.find(
          (b) =>
            !priorBatchIds.has(b.id) &&
            b.status === 'previewed' &&
            b.telemetry.foundPostsCount === 2,
        );
        if (midStage2Batch) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(midStage2Batch).toBeTruthy();
      expect(midStage2Batch?.currentStage).toBe('read_posts');
      // Starting mid-preparation before stagedPlanJson is persisted MUST be rejected!
      await expect(
        fx.writeService.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: midStage2Batch?.id ?? '',
          options: enrichPlanOptions,
        }),
      ).rejects.toThrow(/PREVIEW_PLAN_REQUIRED/);

      // Unblock fetch -> enters enrich wait with waitingService='NotebookLM'
      releaseFetch?.();
      let midStage3Batch = null;
      for (let i = 0; i < 80; i += 1) {
        const cur = fx.writeStore.getBatch(fx.accountScope, midStage2Batch?.id ?? '');
        if (cur?.telemetry.enrich.waitingService === 'NotebookLM') {
          midStage3Batch = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(midStage3Batch?.telemetry.enrich.waitingService).toBe('NotebookLM');
      expect(midStage3Batch?.telemetry.enrich.waitingSinceMs).toBeGreaterThan(0);

      // Unblock enrich -> real plan ready!
      releaseEnrich?.();
      const readyPlan = await previewPromise;
      expect(readyPlan.preview.hasCandidatePayload).toBe(true);
      expect(readyPlan.preview.newAppendCount).toBe(2);

      // Confirm and execute -> MUST NOT re-fetch or re-enrich, Stage 2 & 3 say "已在预览完成"!
      const runBatch = await fx.writeService.startSinglePageUpdateAsync({
        accountScope: fx.accountScope,
        pageId: fx.page.id,
        confirmSandboxTarget: true,
        previewBatchId: readyPlan.batch.id,
        options: enrichPlanOptions,
      });
      for (let i = 0; i < 200 && fx.writeService.hasActiveExecution(); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const done = fx.writeStore.getBatch(fx.accountScope, runBatch.id);
      expect(done?.status).toBe('completed');
      expect(fetchCalls).toBe(fetchCallsBefore + 1);
      expect(enrichCalls).toBe(enrichCallsBefore + 1);
      expect(done?.telemetry.stages.find((s) => s.stage === 'read_posts')?.detail).toContain(
        '已在预览完成',
      );
      expect(done?.telemetry.stages.find((s) => s.stage === 'enrich')?.detail).toContain(
        '已在预览完成',
      );

      // Verify exact written numeric strings & null -> '' (NEVER string 'undefined'!)
      const numRow = fx.sub.formattedRows.find((r) => r[0] === '#NUM_OK');
      const nullRow = fx.sub.formattedRows.find((r) => r[0] === '#NULL_OK');
      expect(numRow?.slice(4, 7)).toEqual(['4321', '89', '98765']);
      expect(nullRow?.slice(4, 7)).toEqual(['', '', '']);
      for (const row of [numRow ?? [], nullRow ?? []]) {
        expect(row.every((cell) => cell !== 'undefined' && cell !== 'NaN')).toBe(true);
      }
    } finally {
      fx.db.close();
    }
  });
});
