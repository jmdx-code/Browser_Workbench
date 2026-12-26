import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  UnifiedPostRecordSchema,
  type PluginHostSdk,
  type PluginSqliteDatabase,
  type UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  computeAccountScopeHash,
  PostLibraryStore,
} from '../plugins/post-exporter/server/library-store.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import { PostLibraryGroupsStore } from '../plugins/post-exporter/server/library-groups-store.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import { PostLibraryGroupImportService } from '../plugins/post-exporter/server/library-group-import-service.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
import {
  PostLibrarySyncService,
  LibraryRequestMetricsTracker,
} from '../plugins/post-exporter/server/library-sync.js';
import { PostLibraryBackfillStore } from '../plugins/post-exporter/server/library-backfill-store.js';
import { PostLibraryBackfillService } from '../plugins/post-exporter/server/library-backfill-service.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import { registerLibraryGroupImportRoutes } from '../plugins/post-exporter/server/library-group-import-routes.js';
import { registerLibraryWriteRoutes } from '../plugins/post-exporter/server/library-write-routes.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  buildQuickImportUpdateOptions,
  type QuickImportJobRecord,
} from '../plugins/post-exporter/shared/library-quick-import-shared.js';
import { computeUpdateOptionsFingerprint } from '../plugins/post-exporter/server/library-write-schema.js';
import { isQuickImportJobCompatibleWithModal } from '../plugins/post-exporter/ui/use-library-groups-and-import.js';

function wrapSqlite(db: DatabaseSync): PluginSqliteDatabase {
  return {
    exec: (sql: string) => {
      db.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const r = stmt.run(...(params as never[]));
          return {
            changes: Number(r.changes ?? 0),
            lastInsertRowid: Number(r.lastInsertRowid ?? 0),
          };
        },
        get: (...params: unknown[]) =>
          stmt.get(...(params as never[])) as Record<string, unknown> | undefined,
        all: (...params: unknown[]) =>
          stmt.all(...(params as never[])) as Record<string, unknown>[],
      };
    },
    close: () => {
      db.close();
    },
  };
}

const SUB_HEADERS = [
  '贴文ID',
  '贴文链接',
  '发布时间',
  '缩略图',
  '点赞',
  '评论',
  '分享',
  '播放量',
  '贴文文案',
  '贴文中文文案',
  '图上文字',
  '图上文字中文',
  '音频转录',
  '音频转录中文',
  '贴文类型',
  '原创类型',
  '作者ID',
];

const MASTER_HEADERS = ['平台', '专页名称', '专页链接', '子表链接', '最后导出贴文日期', '贴文数量'];

function createFakeSheets(initialMaster: string[][], initialSubs: Record<string, string[][]>) {
  const sheets: Record<string, { gid: number; title: string; rows: string[][] }> = {
    MASTER_SHEET: { gid: 0, title: '专页目录', rows: initialMaster.map((r) => [...r]) },
  };
  for (const [id, rows] of Object.entries(initialSubs)) {
    sheets[id] = { gid: 101, title: '贴文库', rows: rows.map((r) => [...r]) };
  }
  const writeCalls: Array<{
    kind: 'append' | 'update';
    spreadsheetId: string;
    sheetName: string;
    detail: unknown;
  }> = [];
  let dropNextAppendAck = false;

  const colLetterToIdx = (letters: string): number => {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };

  const api = {
    email: 'tester@example.com',
    setEmail(next: string) {
      this.email = next;
    },
    setDropNextAppendAck(v: boolean) {
      dropNextAppendAck = v;
    },
    writeCalls,
    sheets,
    facade: {
      status: async () => ({
        authorized: Boolean(api.email),
        authorizedEmail: api.email || null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = raw.match(/\/d\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : raw.trim();
      },
      getSpreadsheetMeta: async (id: string) => {
        const s = sheets[id];
        if (!s) throw Error(`SHEET_NOT_FOUND:${id}`);
        return {
          spreadsheetId: id,
          title: s.title,
          sheets: [
            {
              sheetId: s.gid,
              title: s.title,
              rowCount: Math.max(500, s.rows.length + 50),
              columnCount: 26,
            },
          ],
        };
      },
      readSheetValues: async (id: string) => {
        const s = sheets[id];
        if (!s) throw Error(`SHEET_NOT_FOUND:${id}`);
        return {
          formattedRows: s.rows.map((r) => [...r]),
          formulaRows: s.rows.map((r) => [...r]),
        };
      },
      readHeaderRow: async (id: string) => {
        const s = sheets[id];
        return s?.rows[0] ? [...s.rows[0]] : [];
      },
      readRanges: async (
        id: string,
        ranges: readonly string[],
        opts?: { majorDimension?: string },
      ) => {
        const s = sheets[id];
        if (!s) throw Error(`SHEET_NOT_FOUND:${id}`);
        return ranges.map((range) => {
          const clean = (range.includes('!') ? range.slice(range.indexOf('!') + 1) : range).replace(
            /^'|'$/g,
            '',
          );
          let c1 = 0;
          let r1 = 0;
          let c2 = 25;
          let r2 = s.rows.length - 1;
          const mFull = clean.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i);
          const mRow = clean.match(/^(\d+):(\d+)$/);
          const mCol = clean.match(/^([A-Z]+):([A-Z]+)$/i);
          const mColStart = clean.match(/^([A-Z]+)(\d+):([A-Z]+)$/i);
          if (mFull) {
            c1 = colLetterToIdx(mFull[1] ?? 'A');
            r1 = Number(mFull[2] ?? '1') - 1;
            c2 = colLetterToIdx(mFull[3] ?? 'Z');
            r2 = Math.min(Number(mFull[4] ?? '1') - 1, s.rows.length - 1);
          } else if (mRow) {
            r1 = Number(mRow[1] ?? '1') - 1;
            r2 = Math.min(Number(mRow[2] ?? '1') - 1, s.rows.length - 1);
          } else if (mCol) {
            c1 = colLetterToIdx(mCol[1] ?? 'A');
            c2 = colLetterToIdx(mCol[2] ?? 'Z');
          } else if (mColStart) {
            c1 = colLetterToIdx(mColStart[1] ?? 'A');
            r1 = Number(mColStart[2] ?? '1') - 1;
            c2 = colLetterToIdx(mColStart[3] ?? 'Z');
          } else {
            return [];
          }
          if (opts?.majorDimension === 'COLUMNS') {
            const cols: string[][] = [];
            for (let c = c1; c <= c2; c += 1) {
              const col: string[] = [];
              for (let r = r1; r <= r2; r += 1) col.push(s.rows[r]?.[c] ?? '');
              cols.push(col);
            }
            return cols;
          }
          const out: string[][] = [];
          for (let r = r1; r <= r2; r += 1) {
            const row: string[] = [];
            for (let c = c1; c <= c2; c += 1) row.push(s.rows[r]?.[c] ?? '');
            out.push(row);
          }
          return out;
        });
      },
      appendRows: async (id: string, sheetName: string, rows: readonly (readonly string[])[]) => {
        const s = sheets[id];
        if (!s) throw Error(`SHEET_NOT_FOUND:${id}`);
        writeCalls.push({ kind: 'append', spreadsheetId: id, sheetName, detail: rows.length });
        const startRow = s.rows.length + 1;
        for (const r of rows) s.rows.push([...r]);
        if (dropNextAppendAck) {
          dropNextAppendAck = false;
          throw Error('NETWORK_TIMEOUT_AFTER_WRITE');
        }
        return {
          updatedRows: rows.length,
          updatedRange: `${sheetName}!A${startRow}:Q${s.rows.length}`,
        };
      },
      batchUpdateCells: async (
        id: string,
        sheetName: string,
        updates: readonly { rowNumber: number; colIndex: number; value: string }[],
      ) => {
        const s = sheets[id];
        if (!s) throw Error(`SHEET_NOT_FOUND:${id}`);
        writeCalls.push({ kind: 'update', spreadsheetId: id, sheetName, detail: updates });
        for (const u of updates) {
          while (s.rows.length < u.rowNumber) s.rows.push([]);
          const row = s.rows[u.rowNumber - 1];
          if (row) {
            while (row.length <= u.colIndex) row.push('');
            row[u.colIndex] = u.value;
          }
        }
        return { updatedCells: updates.length };
      },
      ensureSheetTab: async () => {
        throw Error('FORBIDDEN');
      },
      createSpreadsheet: async () => {
        throw Error('FORBIDDEN');
      },
    },
  };
  return api;
}

function makePost(overrides: Partial<UnifiedPostRecord> & { postId: string }): UnifiedPostRecord {
  const iso = overrides.publishedAtIso ?? '2026-08-15T04:00:00.000Z';
  const epochMs =
    'publishedAtEpochMs' in overrides ? overrides.publishedAtEpochMs : Date.parse(iso);
  const ownerId = overrides.authorId ?? '100052929049029';
  const base = UnifiedPostRecordSchema.parse({
    platform: 'facebook',
    postId: overrides.postId,
    postUrl:
      overrides.postUrl ??
      `https://www.facebook.com/permalink.php?story_fbid=${overrides.postId.replace(/^#/, '')}&id=${ownerId}`,
    publishedAtIso: iso || '2026-08-15T04:00:00.000Z',
    publishedAtEpochMs: Number.isFinite(epochMs) ? epochMs : Date.parse('2026-08-15T04:00:00.000Z'),
    authorName: overrides.authorName ?? 'Saya Synthetic',
    authorId: ownerId,
    sourceType: 'profile',
    sourceUrl: `https://www.facebook.com/profile.php?id=${ownerId}`,
    editedStatus: '未改贴',
    likesCount: typeof overrides.likesCount === 'number' ? overrides.likesCount : 12,
    commentsCount: overrides.commentsCount ?? 2,
    sharesCount: overrides.sharesCount ?? 1,
    viewsCount: overrides.viewsCount ?? 100,
    contentText: overrides.contentText ?? `Body ${overrides.postId}`,
    contentTextTranslated: overrides.contentTextTranslated ?? '',
    ocrText: overrides.ocrText ?? '',
    ocrTextTranslated: overrides.ocrTextTranslated ?? '',
    audioText: overrides.audioText ?? '',
    audioTextTranslated: overrides.audioTextTranslated ?? '',
    postType: overrides.postType ?? '图文',
    originType: overrides.originType ?? '原创贴',
    capturedAtMs: Date.parse('2026-12-23T08:00:00.000Z'),
  });
  return {
    ...base,
    ...overrides,
  };
}

function setupHarness(
  tDir: string,
  fetchImpl: (pageId: string, opts: unknown) => Promise<readonly UnifiedPostRecord[]>,
) {
  const dbPath = path.join(tDir, 'plugin.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  const db = wrapSqlite(rawDb);
  const scope = computeAccountScopeHash('tester@example.com');

  const masterRows = [
    MASTER_HEADERS,
    [
      'facebook',
      'Page 50',
      'https://www.facebook.com/profile.php?id=100052929049029',
      'https://docs.google.com/spreadsheets/d/SUB_50/edit#gid=101',
      '2026-12-22',
      '1',
    ],
    [
      'facebook',
      'Page 53',
      'https://www.facebook.com/profile.php?id=100064396765123',
      'https://docs.google.com/spreadsheets/d/SUB_53/edit#gid=101',
      '2026-12-22',
      '1',
    ],
    [
      'facebook',
      'Page 54',
      'https://www.facebook.com/profile.php?id=100070000000054',
      'https://docs.google.com/spreadsheets/d/SUB_54/edit#gid=101',
      '2026-12-22',
      '1',
    ],
    [
      'facebook',
      'Page 56 Unauth',
      'https://www.facebook.com/profile.php?id=100070000000056',
      'https://docs.google.com/spreadsheets/d/SUB_56/edit#gid=101',
      '2026-12-22',
      '1',
    ],
  ];
  const subInit = (ownerId: string, existingId: string) => [
    SUB_HEADERS,
    [
      existingId,
      `https://www.facebook.com/permalink.php?story_fbid=${existingId.replace('#', '')}&id=${ownerId}`,
      '2026-10-10 10:00',
      '',
      '15',
      '1',
      '0',
      '50',
      'Old body',
      '旧译文',
      '',
      '',
      '',
      '',
      '图文',
      '原创',
      ownerId,
    ],
  ];
  const fakeSheets = createFakeSheets(masterRows, {
    SUB_50: subInit('100052929049029', '#500001'),
    SUB_53: subInit('100064396765123', '#530001'),
    SUB_54: subInit('100070000000054', '#540001'),
    SUB_56: subInit('100070000000056', '#560001'),
  });

  const routes = new Map<
    string,
    (req: {
      body: unknown;
      query: Record<string, string>;
      params: Record<string, string>;
    }) => Promise<unknown>
  >();
  const host = {
    pluginId: 'post-exporter',
    dataDir: tDir,
    googleSheets: fakeSheets.facade,
    events: { emit: () => {} },
    http: {
      registerRoute: (
        method: string,
        routePath: string,
        handler: (req: never) => Promise<unknown>,
      ) => {
        routes.set(`${method} ${routePath}`, handler as never);
      },
    },
  } as unknown as PluginHostSdk;

  const libraryStore = new PostLibraryStore(db, { dataDir: tDir });
  const writeStore = new PostLibraryWriteStore(db);
  const backfillStore = new PostLibraryBackfillStore(db);
  const groupsStore = new PostLibraryGroupsStore(db);
  const groupImportStore = new PostLibraryGroupImportStore(db);
  const sandbox = new Stage2ASandboxGuard(tDir, null); // Stage2A sandbox strictly DISABLED!
  const metrics = new LibraryRequestMetricsTracker();
  const quota = new AccountSheetsQuotaScheduler({
    readSoftLimit: 500,
    readVerifyLimit: 500,
    writeSoftLimit: 500,
    writeVerifyLimit: 500,
  });
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);

  const fetchedOptionsLog: Array<{ pageId: string; options: unknown }> = [];
  let aiEnrichCalls = 0;
  let googleTranslateCalls = 0;

  const writeService = new PostLibraryWriteService(
    host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    {
      quotaScheduler: quota,
      nowProvider: () => Date.parse('2026-12-23T08:00:00.000Z'),
      fetchCandidates: async ({ page, options }) => {
        fetchedOptionsLog.push({ pageId: page.id, options });
        return fetchImpl(page.id, options);
      },
      enrichPosts: async ({ posts, options }) => {
        if (options.enrich?.autoEnrich) {
          expect(options.enrich.disallowGoogleFallback).toBe(true);
          if (options.enrich.textTranslationEngine === 'google') googleTranslateCalls += 1;
          aiEnrichCalls += posts.length;
        }
        return posts.map((p) => ({
          ...p,
          contentTextTranslated:
            p.contentTextTranslated ||
            (options.enrich?.translateText ? `AI译:${p.contentText}` : ''),
        }));
      },
    },
  );
  const backfillService = new PostLibraryBackfillService(
    host,
    libraryStore,
    writeStore,
    backfillStore,
    sandbox,
    metrics,
    quota,
  );
  const groupImportService = new PostLibraryGroupImportService(
    host,
    libraryStore,
    writeStore,
    groupsStore,
    groupImportStore,
    sandbox,
    writeService,
    {
      nowProvider: () => Date.parse('2026-12-23T08:00:00.000Z'),
      timeZoneProvider: () => 'Asia/Shanghai',
    },
  );

  const requireAuthorizedScope = async () => {
    const email = fakeSheets.email;
    if (!email)
      return { ok: false as const, response: { status: 401, body: { code: 'UNAUTHORIZED' } } };
    return { ok: true as const, accountScope: computeAccountScopeHash(email) };
  };
  registerLibraryWriteRoutes({
    host,
    libraryStore,
    writeStore,
    sandbox,
    writeService,
    backfillService,
    metrics,
    requireAuthorizedScope,
  });
  registerLibraryGroupImportRoutes({
    host,
    libraryStore,
    groupsStore,
    groupImportStore,
    groupImportService,
    requireAuthorizedScope,
    nowProvider: () => Date.parse('2026-12-23T08:00:00.000Z'),
    timeZoneProvider: () => 'Asia/Shanghai',
  });

  const columnMapping = {
    targetUrlHeader: '专页链接',
    targetNameHeader: '专页名称',
    targetNameZhHeader: '',
    platformHeader: '平台',
    avatarHeader: '',
    followersHeader: '',
    factionHeader: '',
    pageTypeHeader: '',
    subSheetLinkHeader: '子表链接',
    ratingHeader: '',
    notesHeader: '',
    collectorHeader: '',
    lastExportDateHeader: '最后导出贴文日期',
    postCountHeader: '贴文数量',
    reviewNotesHeader: '',
  };
  const dir = libraryStore.upsertDirectory({
    accountScope: scope,
    name: 'Prod-Like Directory',
    spreadsheetId: 'MASTER_SHEET',
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_SHEET/edit#gid=0',
    sheetGid: 0,
    sheetName: '专页目录',
    columnMapping,
  });
  libraryStore.replaceDirectoryPages({
    accountScope: scope,
    directoryId: dir.id,
    sheetName: '专页目录',
    sheetGid: 0,
    columnMapping: dir.columnMapping,
    syncedAtMs: Date.parse('2026-12-23T07:00:00.000Z'),
    pages: [
      {
        sheetRowNumber: 2,
        platform: 'facebook',
        canonicalPageKey: 'facebook:100052929049029',
        pageName: 'Page 50',
        pageNameZh: '',
        pageUrl: 'https://www.facebook.com/profile.php?id=100052929049029',
        avatarUrl: '',
        followersRaw: '1K',
        followersCount: 1000,
        faction: '',
        pageType: '专页',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_50/edit#gid=101',
        subSheetSpreadsheetId: 'SUB_50',
        subSheetGid: 101,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_50:gid=101',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '2026-12-22',
        masterPostCount: 1,
        masterPostCountRaw: '1',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 3,
        platform: 'facebook',
        canonicalPageKey: 'facebook:100064396765123',
        pageName: 'Page 53',
        pageNameZh: '',
        pageUrl: 'https://www.facebook.com/profile.php?id=100064396765123',
        avatarUrl: '',
        followersRaw: '1K',
        followersCount: 1000,
        faction: '',
        pageType: '专页',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_53/edit#gid=101',
        subSheetSpreadsheetId: 'SUB_53',
        subSheetGid: 101,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_53:gid=101',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '2026-12-22',
        masterPostCount: 1,
        masterPostCountRaw: '1',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 4,
        platform: 'facebook',
        canonicalPageKey: 'facebook:100070000000054',
        pageName: 'Page 54',
        pageNameZh: '',
        pageUrl: 'https://www.facebook.com/profile.php?id=100070000000054',
        avatarUrl: '',
        followersRaw: '1K',
        followersCount: 1000,
        faction: '',
        pageType: '专页',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_54/edit#gid=101',
        subSheetSpreadsheetId: 'SUB_54',
        subSheetGid: 101,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_54:gid=101',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '2026-12-22',
        masterPostCount: 1,
        masterPostCountRaw: '1',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 5,
        platform: 'facebook',
        canonicalPageKey: 'facebook:100070000000056',
        pageName: 'Page 56 Unauth',
        pageNameZh: '',
        pageUrl: 'https://www.facebook.com/profile.php?id=100070000000056',
        avatarUrl: '',
        followersRaw: '1K',
        followersCount: 1000,
        faction: '',
        pageType: '专页',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_56/edit#gid=101',
        subSheetSpreadsheetId: 'SUB_56',
        subSheetGid: 101,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_56:gid=101',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '2026-12-22',
        masterPostCount: 1,
        masterPostCountRaw: '1',
        reviewNotes: '',
      },
    ],
  });
  const pages = libraryStore.listPages({ accountScope: scope, directoryId: dir.id });
  const p50 = pages.find((p) => p.pageName === 'Page 50')!;
  const p53 = pages.find((p) => p.pageName === 'Page 53')!;
  const p54 = pages.find((p) => p.pageName === 'Page 54')!;
  const p56 = pages.find((p) => p.pageName === 'Page 56 Unauth')!;

  const installThreePageGrant = (expiresAtMs = Date.now() + 86_400_000) =>
    sandbox.getScopedGrantStore().installGrant({
      version: 1,
      grantId: 'grant_g2_three_pages',
      enabled: true,
      label: '三页历史补采授权',
      accountScope: scope,
      directoryId: dir.id,
      masterSpreadsheetId: 'MASTER_SHEET',
      masterSheetGid: 0,
      allowedTargets: [
        {
          pageId: p50.id,
          platform: 'facebook',
          expectedProfileUrl: p50.pageUrl,
          expectedOwnerId: '100052929049029',
          subSpreadsheetId: 'SUB_50',
          subSheetGid: 101,
        },
        {
          pageId: p53.id,
          platform: 'facebook',
          expectedProfileUrl: p53.pageUrl,
          expectedOwnerId: '100064396765123',
          subSpreadsheetId: 'SUB_53',
          subSheetGid: 101,
        },
        {
          pageId: p54.id,
          platform: 'facebook',
          expectedProfileUrl: p54.pageUrl,
          expectedOwnerId: '100070000000054',
          subSpreadsheetId: 'SUB_54',
          subSheetGid: 101,
        },
      ],
      allowedActions: [
        'append_subsheet_new_rows',
        'update_master_post_count',
        'fill_newly_added_blank_enrichment_cells',
      ],
      fixedCondition: {
        dateFrom: '2026-06-25',
        dateTo: '2026-12-22',
        timeZone: 'Asia/Shanghai',
        minLikes: 2,
        aiOnly: true,
        historyBackfillOnly: true,
      },
      consumedPlanIds: [],
      allowedNewlyAddedPostIdsBySubSheet: {},
      autoWriteOnRestart: false,
      createdAtMs: Date.parse('2026-12-23T07:30:00.000Z'),
      expiresAtMs,
      revokedAtMs: null,
    });

  return {
    rawDb,
    scope,
    dir,
    p50,
    p53,
    p54,
    p56,
    routes,
    fakeSheets,
    sandbox,
    libraryStore,
    groupsStore,
    groupImportService,
    backfillService,
    fetchedOptionsLog,
    getAiEnrichCalls: () => aiEnrichCalls,
    getGoogleTranslateCalls: () => googleTranslateCalls,
    installThreePageGrant,
  };
}

describe('Phase 2 G1 + G2: Fixed History Range Entrypoint & Scoped Task Write Grant', () => {
  it('G1+G2: rejects ordinary write without grant, accepts fixed dateFrom/dateTo/minLikes through formal routes, enforces Asia/Shanghai ms edges + minLikes + external author + history-only master count (zero exportDate touch) + blocks 4th page', async () => {
    const tDir = mkdtempSync(path.join(os.tmpdir(), 'wb-phase2-g1-'));
    try {
      const h = setupHarness(tDir, async (pageId) => {
        if (pageId === h.p50.id) {
          return [
            // Exact start edge (Asia/Shanghai 2026-06-25 00:00:00.000+08:00), 2 likes -> ACCEPT
            makePost({
              postId: '#509001',
              publishedAtIso: '2026-06-24T16:00:00.000Z',
              likesCount: 2,
            }),
            // Exact end edge (Asia/Shanghai 2026-12-22 23:59:59.999+08:00), 2 likes -> ACCEPT
            makePost({
              postId: '#509002',
              publishedAtIso: '2026-12-22T15:59:59.999Z',
              likesCount: 2,
            }),
            // 1ms BEFORE start -> REJECT
            makePost({
              postId: '#509003',
              publishedAtIso: '2026-06-24T15:59:59.999Z',
              likesCount: 999,
            }),
            // 1ms AFTER end -> REJECT
            makePost({
              postId: '#509004',
              publishedAtIso: '2026-12-22T16:00:00.000Z',
              likesCount: 999,
            }),
            // 1 like -> REJECT
            makePost({
              postId: '#509005',
              publishedAtIso: '2026-08-01T08:00:00.000Z',
              likesCount: 1,
            }),
            // Unknown likes -> REJECT
            makePost({
              postId: '#509006',
              publishedAtIso: '2026-08-01T08:00:00.000Z',
              likesCount: undefined,
            }),
            // Missing date -> REJECT
            makePost({
              postId: '#509007',
              publishedAtIso: '',
              publishedAtEpochMs: Number.NaN,
              likesCount: 50,
            }),
            // Existing exact ID duplicate returned as BARE numeric ID (matching live FB adapter vs `#`-prefixed sheet!) -> SKIP without enriching!
            makePost({
              postId: '500001',
              publishedAtIso: '2026-10-10T02:00:00.000Z',
              likesCount: 50,
            }),
            // External author -> ATTRIBUTION CONFLICT (0 write)
            makePost({
              postId: '#509008',
              publishedAtIso: '2026-09-01T08:00:00.000Z',
              likesCount: 50,
              authorId: '999999999999999',
              postUrl:
                'https://www.facebook.com/permalink.php?story_fbid=509008&id=999999999999999',
            }),
          ];
        }
        if (pageId === h.p53.id) {
          // Zero new posts (only existing duplicate) -> 0 writes!
          return [
            makePost({
              postId: '#530001',
              authorId: '100064396765123',
              postUrl:
                'https://www.facebook.com/permalink.php?story_fbid=530001&id=100064396765123',
              publishedAtIso: '2026-10-10T02:00:00.000Z',
              likesCount: 20,
            }),
          ];
        }
        // Page 54: 1 valid new post
        return [
          makePost({
            postId: '#549001',
            authorId: '100070000000054',
            postUrl: 'https://www.facebook.com/permalink.php?story_fbid=549001&id=100070000000054',
            publishedAtIso: '2026-07-15T06:00:00.000Z',
            likesCount: 9,
          }),
        ];
      });

      const previewHandler = h.routes.get('POST /library/quick-import/preview')!;
      const confirmHandler = h.routes.get('POST /library/quick-import/confirm')!;
      const revokeHandler = h.routes.get('POST /library/write/scoped-grant/revoke')!;

      // 1. Without grant -> ordinary write/preview strictly rejected 403 SANDBOX_DISABLED
      const deniedRes = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id, h.p53.id, h.p54.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          minLikes: 2,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { status: number; body: { code: string } };
      expect(deniedRes.status).toBe(403);
      expect(deniedRes.body.code).toBe('SANDBOX_DISABLED');

      // 2. Install 3-page scoped grant (autoCreate strictly forbidden!)
      h.installThreePageGrant();
      expect(
        h.sandbox.isAutoCreateSubSheetAllowed({
          accountScope: h.scope,
          masterSpreadsheetId: 'MASTER_SHEET',
          masterSheetGid: 0,
        }).allowed,
      ).toBe(false);

      // 3. Scope expansion (earlier dateFrom / lower minLikes / recentDays without fixed range) MUST be rejected!
      const expandedDateRes = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id],
          dateFrom: '2026-06-01',
          dateTo: '2026-12-22',
          minLikes: 2,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { status: number };
      expect(expandedDateRes.status).toBe(403);

      const lowerLikesRes = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          minLikes: 1,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { status: number };
      expect(lowerLikesRes.status).toBe(403);

      // 4. Preview including unauthorized 4th page (p56): p56 is blocked cleanly, p50/p53/p54 succeed!
      const previewRes = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id, h.p53.id, h.p54.id, h.p56.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          timeZone: 'Asia/Shanghai',
          minLikes: 2,
          historyBackfillMode: true,
          maxCount: 200,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { ok: boolean; job: QuickImportJobRecord };
      expect(previewRes.ok).toBe(true);
      const job = previewRes.job;
      expect(job.dateFrom).toBe('2026-06-25');
      expect(job.dateTo).toBe('2026-12-22');
      expect(job.minLikes).toBe(2);
      expect(job.historyBackfillMode).toBe(true);

      // Collector received exact fixed range & minLikes=2 (NOT recentDays=180!)
      expect(job.members.find((m) => m.pageId === h.p50.id)?.lastError).toBeNull();
      expect(h.fetchedOptionsLog).toHaveLength(3);
      for (const entry of h.fetchedOptionsLog) {
        const opt = entry.options as Record<string, unknown>;
        expect(opt.recentDays).toBeNull();
        expect(opt.dateFrom).toBe('2026-06-25');
        expect(opt.dateTo).toBe('2026-12-22');
        expect(opt.minLikes).toBe(2);
        expect(opt.historyBackfillMode).toBe(true);
      }

      const m50 = job.members.find((m) => m.pageId === h.p50.id)!;
      const m53 = job.members.find((m) => m.pageId === h.p53.id)!;
      const m54 = job.members.find((m) => m.pageId === h.p54.id)!;
      const m56 = job.members.find((m) => m.pageId === h.p56.id)!;
      expect(m50.plannedAppendCount).toBe(2); // ONLY #509001 & #509002
      expect(m50.conflictCount).toBe(1); // #509008 external author isolated!
      expect(m53.plannedAppendCount).toBe(0); // zero new!
      expect(m54.plannedAppendCount).toBe(1); // #549001
      expect(m56.status).toBe('blocked');
      expect(m56.blockCode).toBe('SANDBOX_TARGET_DENIED');

      // 5. Changing minLikes invalidates old confirmation fingerprint (409, 0 writes)!
      const alteredOpts = buildQuickImportUpdateOptions(7, 200, {
        dateFrom: '2026-06-25',
        dateTo: '2026-12-22',
        timeZone: 'Asia/Shanghai',
        minLikes: 3,
        historyBackfillMode: true,
        translateWithAiOnly: true,
      });
      const wrongFpRes = (await confirmHandler({
        body: {
          jobId: job.id,
          confirmSandboxTarget: true,
          optionsFingerprint: computeUpdateOptionsFingerprint(alteredOpts),
        },
        query: {},
        params: {},
      })) as { status: number; body: { code: string } };
      expect(wrongFpRes.status).toBe(409);
      expect(h.fakeSheets.writeCalls).toHaveLength(0);

      // 6. Confirm with exact fingerprint -> executes cleanly!
      const confirmRes = (await confirmHandler({
        body: {
          jobId: job.id,
          confirmSandboxTarget: true,
          optionsFingerprint: job.optionsFingerprint,
        },
        query: {},
        params: {},
      })) as { ok: boolean; job: QuickImportJobRecord };
      expect(confirmRes.ok).toBe(true);
      const settled = await h.groupImportService.waitForJobSettled(job.id);
      // p50 had 1 external-author conflict isolated while still appending 2 valid rows -> 'conflict' with subsheetStatus='confirmed';
      // p53/p54 -> 'completed'; unauthorized p56 -> 'blocked'; overall group job -> 'partial'
      expect(settled?.status).toBe('partial');
      const s50 = settled?.members.find((m) => m.pageId === h.p50.id);
      expect(s50?.status).toBe('conflict');
      expect(s50?.subsheetStatus).toBe('confirmed');
      expect(s50?.confirmedAppendCount).toBe(2);
      expect(s50?.conflictCount).toBe(1);
      expect(settled?.members.find((m) => m.pageId === h.p53.id)?.status).toBe('completed');
      expect(settled?.members.find((m) => m.pageId === h.p54.id)?.status).toBe('completed');
      expect(settled?.members.find((m) => m.pageId === h.p56.id)?.status).toBe('blocked');
      expect(h.getGoogleTranslateCalls()).toBe(0);
      // ONLY the 3 truly net-new posts (#509001, #509002, #549001) were sent to enrichment;
      // existing duplicates (#500001, #530001) were NEVER wastefully enriched!
      expect(h.getAiEnrichCalls()).toBe(3);

      // Subsheet 50 appended exact #509001 & #509002; Subsheet 53 had 0 writes; Subsheet 54 appended #549001; Subsheet 56 had 0 writes!
      expect(h.fakeSheets.sheets.SUB_50.rows.map((r) => r[0])).toEqual([
        '贴文ID',
        '#500001',
        '#509001',
        '#509002',
      ]);
      expect(h.fakeSheets.sheets.SUB_53.rows.map((r) => r[0])).toEqual(['贴文ID', '#530001']);
      expect(h.fakeSheets.sheets.SUB_54.rows.map((r) => r[0])).toEqual([
        '贴文ID',
        '#540001',
        '#549001',
      ]);
      expect(h.fakeSheets.sheets.SUB_56.rows.map((r) => r[0])).toEqual(['贴文ID', '#560001']);

      // Master sheet: ONLY postCount column (col 5) updated for 50 (1->3) and 54 (1->2); exportDate (col 4) NEVER touched!
      const masterUpdates = h.fakeSheets.writeCalls.filter(
        (c) => c.spreadsheetId === 'MASTER_SHEET',
      );
      for (const u of masterUpdates) {
        const cells = u.detail as Array<{ colIndex: number; rowNumber: number }>;
        expect(cells.every((c) => c.colIndex === 5)).toBe(true); // NEVER col 4 (exportDate)!
        expect(cells.some((c) => c.rowNumber === 3 || c.rowNumber === 5)).toBe(false); // 53 (zero new) & 56 (blocked) untouched!
      }
      expect(h.fakeSheets.sheets.MASTER_SHEET.rows[1][4]).toBe('2026-12-22');
      expect(h.fakeSheets.sheets.MASTER_SHEET.rows[1][5]).toBe('3');
      expect(h.fakeSheets.sheets.MASTER_SHEET.rows[3][4]).toBe('2026-12-22');
      expect(h.fakeSheets.sheets.MASTER_SHEET.rows[3][5]).toBe('2');

      // History backfill did NOT mark pages as "checkedToday"
      const checkHist = h.groupsStore.listPageCheckHistory(h.scope, h.dir.id);
      expect(checkHist.size).toBe(0);

      // Even if a page was ALREADY marked checkedToday by a prior daily scan, history backfill must NOT skip it!
      h.groupsStore.recordPageCheckHistory({
        accountScope: h.scope,
        directoryId: h.dir.id,
        pageId: h.p50.id,
        subBindingSignature: h.p50.subBindingSignature,
        bindingGeneration: h.p50.bindingGeneration,
        checkedAtMs: Date.parse('2026-12-23T08:00:00.000Z'),
        checkedLocalYmd: '2026-12-23',
        timeZone: 'Asia/Shanghai',
        coverageStatus: 'complete',
        checkedRecentDays: 7,
        checkedMaxCount: 200,
        addedCount: 0,
        candidateCount: 1,
        truncated: false,
        lastGroupJobId: 'prior_daily_job',
        lastBatchId: 'prior_daily_batch',
      });
      const historyAfterCheckedToday = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          timeZone: 'Asia/Shanghai',
          minLikes: 2,
          historyBackfillMode: true,
          maxCount: 200,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { ok: boolean; job: QuickImportJobRecord };
      expect(historyAfterCheckedToday.ok).toBe(true);
      const afterCheckedMember = historyAfterCheckedToday.job.members[0];
      expect(afterCheckedMember?.status).not.toBe('blocked');
      expect(afterCheckedMember?.blockCode).toBeNull();
      // p50 now has 0 new posts + 1 external conflict (#509008), proving history backfill actually ran (not skipped by checkedToday!)
      expect(['previewed', 'conflict']).toContain(afterCheckedMember?.status);

      // Newly-added-only blank enrichment cell protection under scoped grant:
      // #509001 (newly appended) is allowed; #500001 (old historical row) is strictly blocked!
      expect(h.sandbox.isPostIdAllowedForBackfillUnderGrant('SUB_50', 101, '#509001')).toBe(true);
      expect(h.sandbox.isPostIdAllowedForBackfillUnderGrant('SUB_50', 101, '#500001')).toBe(false);

      // 7. Duplicate confirm rejected (0 new writes)
      const beforeDupWrites = h.fakeSheets.writeCalls.length;
      const dupConfirm = (await confirmHandler({
        body: { jobId: job.id, confirmSandboxTarget: true },
        query: {},
        params: {},
      })) as { status: number };
      expect(dupConfirm.status).toBe(409);
      expect(h.fakeSheets.writeCalls.length).toBe(beforeDupWrites);

      // 8. Revoke grant -> ordinary write endpoints immediately return 403 SANDBOX_DISABLED!
      const rev = (await revokeHandler({ body: {}, query: {}, params: {} })) as {
        ok: boolean;
        revoked: boolean;
        scopedGrant: { active: boolean };
      };
      expect(rev.ok).toBe(true);
      expect(rev.revoked).toBe(true);
      expect(rev.scopedGrant.active).toBe(false);

      const postRevoke = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          minLikes: 2,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { status: number; body: { code: string } };
      expect(postRevoke.status).toBe(403);
      expect(postRevoke.body.code).toBe('SANDBOX_DISABLED');

      h.rawDb.close();
    } finally {
      try {
        rmSync(tDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
      } catch {
        // Windows temp handle release grace
      }
    }
  });

  it('G1+G2: single-page failure isolation, lost-ACK read-only reconcile, swapped subsheet, wrong account, expired grant, and modal scope invalidation', async () => {
    const tDir = mkdtempSync(path.join(os.tmpdir(), 'wb-phase2-g2-'));
    try {
      const h = setupHarness(tDir, async (pageId) => {
        if (pageId === h.p53.id) {
          throw Error('TRANSIENT_FEED_ERROR');
        }
        return [
          makePost({
            postId: `#${pageId.slice(-4)}88`,
            authorId: pageId === h.p50.id ? '100052929049029' : '100070000000054',
            postUrl: `https://www.facebook.com/permalink.php?story_fbid=99988&id=${pageId === h.p50.id ? '100052929049029' : '100070000000054'}`,
            publishedAtIso: '2026-09-10T06:00:00.000Z',
            likesCount: 5,
          }),
        ];
      });
      h.installThreePageGrant();

      // 1. Preview 3 pages: p53 fails, p50 and p54 remain confirmable!
      const previewHandler = h.routes.get('POST /library/quick-import/preview')!;
      const confirmHandler = h.routes.get('POST /library/quick-import/confirm')!;
      const res = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id, h.p53.id, h.p54.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          minLikes: 2,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { ok: boolean; job: QuickImportJobRecord };
      expect(res.ok).toBe(true);
      expect(res.job.members.find((m) => m.pageId === h.p53.id)?.status).toBe('failed');
      expect(res.job.members.find((m) => m.pageId === h.p50.id)?.status).toBe('previewed');
      expect(res.job.members.find((m) => m.pageId === h.p54.id)?.status).toBe('previewed');

      // Modal compatibility invalidates if minLikes or dateFrom changes!
      expect(
        isQuickImportJobCompatibleWithModal(
          {
            directoryId: h.dir.id,
            mode: 'manual_selection',
            pageIds: [h.p50.id, h.p53.id, h.p54.id],
            recentDays: 7,
            maxCount: 30,
            rangeMode: 'history_range',
            dateFrom: '2026-06-25',
            dateTo: '2026-12-22',
            minLikes: 2,
            translateWithAiOnly: true,
          },
          res.job,
        ),
      ).toBe(true);
      expect(
        isQuickImportJobCompatibleWithModal(
          {
            directoryId: h.dir.id,
            mode: 'manual_selection',
            pageIds: [h.p50.id, h.p53.id, h.p54.id],
            recentDays: 7,
            maxCount: 30,
            rangeMode: 'history_range',
            dateFrom: '2026-06-25',
            dateTo: '2026-12-22',
            minLikes: 5,
            translateWithAiOnly: true,
          },
          res.job,
        ),
      ).toBe(false);

      // 2. Lost ACK on append -> confirm enters pending_review -> read-only reconcile confirms with 0 duplicate appends!
      h.fakeSheets.setDropNextAppendAck(true);
      const conf = (await confirmHandler({
        body: { jobId: res.job.id, confirmSandboxTarget: true },
        query: {},
        params: {},
      })) as { ok: boolean };
      expect(conf.ok).toBe(true);
      const afterConfirm = await h.groupImportService.waitForJobSettled(res.job.id);
      expect(afterConfirm?.status).toBe('pending_review');
      const appendsBeforeReconcile = h.fakeSheets.writeCalls.filter(
        (c) => c.kind === 'append',
      ).length;
      const reconciled = await h.groupImportService.reconcileGroupJob(h.scope, res.job.id);
      const appendsAfterReconcile = h.fakeSheets.writeCalls.filter(
        (c) => c.kind === 'append',
      ).length;
      expect(appendsAfterReconcile).toBe(appendsBeforeReconcile);
      expect(reconciled.members.find((m) => m.pageId === h.p50.id)?.subsheetStatus).toBe(
        'confirmed',
      );

      // 3. Swapped subsheet (p50 points to SUB_54) rejected with 0 writes!
      const swapCheck = h.sandbox.getScopedGrantStore().validateWriteTarget({
        accountScope: h.scope,
        directoryId: h.dir.id,
        masterSpreadsheetId: 'MASTER_SHEET',
        masterSheetGid: 0,
        targetKind: 'subsheet',
        targetSpreadsheetId: 'SUB_54',
        targetSheetGid: 101,
        page: { ...h.p50, subSheetSpreadsheetId: 'SUB_54', subSheetGid: 101 },
      });
      expect(swapCheck.ok).toBe(false);

      // 4. Wrong Google account rejected with 0 writes (cross-account directory isolation 404 + grant guard SANDBOX_ACCOUNT_MISMATCH)!
      const writesBeforeWrongAcct = h.fakeSheets.writeCalls.length;
      h.fakeSheets.setEmail('other-account@example.com');
      const otherScope = computeAccountScopeHash('other-account@example.com');
      const grantAccountCheck = h.sandbox.getScopedGrantStore().validateWriteTarget({
        accountScope: otherScope,
        directoryId: h.dir.id,
        masterSpreadsheetId: 'MASTER_SHEET',
        masterSheetGid: 0,
        targetKind: 'subsheet',
        targetSpreadsheetId: 'SUB_50',
        targetSheetGid: 101,
        page: h.p50,
      });
      expect(grantAccountCheck.ok).toBe(false);
      if (!grantAccountCheck.ok) {
        expect(grantAccountCheck.denial.code).toBe('SANDBOX_ACCOUNT_MISMATCH');
      }
      const wrongAcctRes = (await previewHandler({
        body: {
          directoryId: h.dir.id,
          mode: 'manual_selection',
          pageIds: [h.p50.id],
          dateFrom: '2026-06-25',
          dateTo: '2026-12-22',
          minLikes: 2,
          translateWithAiOnly: true,
        },
        query: {},
        params: {},
      })) as { status: number; body: { code: string } };
      expect([403, 404]).toContain(wrongAcctRes.status);
      expect(h.fakeSheets.writeCalls.length).toBe(writesBeforeWrongAcct);
      h.fakeSheets.setEmail('tester@example.com');

      // 5. Expired grant rejected cleanly!
      h.installThreePageGrant(Date.parse('2026-12-22T00:00:00.000Z'));
      const expiredCheck = h.sandbox
        .getScopedGrantStore()
        .getActiveGrant(Date.parse('2026-12-23T08:00:00.000Z'));
      expect(expiredCheck.grant).toBeNull();
      expect(expiredCheck.reason).toContain('过期');

      h.rawDb.close();
    } finally {
      try {
        rmSync(tDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
      } catch {
        // Windows temp handle release grace
      }
    }
  });
});
