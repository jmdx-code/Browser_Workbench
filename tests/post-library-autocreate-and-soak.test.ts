import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  computeStagedAutoCreatePlanDigest,
  executeAutoCreateSubSheetForPage,
  previewAutoCreateMemberForQuickImport,
  reconcileAutoCreateMemberReadOnly,
  runAutoCreateMemberInQuickImport,
  verifyFrozenAutoCreatePlan,
} from '../plugins/post-exporter/server/library-auto-create-subsheet.js';
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';
import {
  evaluateCrawlCoverageSummary,
  type CrawlStopReason,
} from '../plugins/post-exporter/server/adapters/adapter.js';
import { createProgressAwareTimeoutController } from '../plugins/post-exporter/server/tab-worker-session-loop.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import { PostLibraryGroupsStore } from '../plugins/post-exporter/server/library-groups-store.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import { PostLibraryGroupImportService } from '../plugins/post-exporter/server/library-group-import-service.js';
import {
  PostLibrarySyncService,
  LibraryRequestMetricsTracker,
} from '../plugins/post-exporter/server/library-sync.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
import {
  loadStrictSubSheetFullSnapshot,
  planSinglePageSubSheetWrite,
} from '../plugins/post-exporter/server/library-write-planner.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import { MAX_SAFE_CELL_CHARS } from '../plugins/post-exporter/server/library-write-schema.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import { buildQuickImportUpdateOptions } from '../plugins/post-exporter/shared/library-quick-import-shared.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openSqlite(filePath: string): { db: PluginSqliteDatabase; close: () => void } {
  const raw = new DatabaseSync(filePath);
  const db: PluginSqliteDatabase = {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const r = stmt.run(...(params as Parameters<typeof stmt.run>));
          return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
        },
        get: (...params: unknown[]) =>
          stmt.get(...(params as Parameters<typeof stmt.get>)) as
            Record<string, unknown> | undefined,
        all: (...params: unknown[]) =>
          stmt.all(...(params as Parameters<typeof stmt.all>)) as Record<string, unknown>[],
      };
    },
  };
  return { db, close: () => raw.close() };
}

function makePost(overrides: Partial<UnifiedPostRecord> = {}): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: overrides.postId ?? '1885649242620321',
    postUrl: overrides.postUrl ?? 'https://www.facebook.com/100044572473209/posts/1885649242620321',
    sourceUrl: 'https://www.facebook.com/profile.php?id=100044572473209',
    authorName: 'Susanna Min',
    authorId: overrides.authorId ?? '100044572473209',
    publishedAtIso: '2026-12-20T10:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-20T10:00:00.000Z'),
    contentText: overrides.contentText ?? 'Original body text',
    contentTextTranslated: overrides.contentTextTranslated ?? '中文译文内容',
    imageUrls: [],
    hostedImageUrl: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '未改贴',
    likesCount: 42,
    commentsCount: 5,
    sharesCount: 2,
    viewsCount: null,
    capturedAtMs: Date.parse('2026-12-21T00:00:00.000Z'),
    ...overrides,
  };
}

const SUB_HEADERS = [
  '贴文ID',
  '贴文链接',
  '发布时间',
  '缩略图',
  '点赞',
  '留言',
  '分享',
  '观看',
  '贴文信息',
  '贴文信息翻译',
  '图片文字',
  '图片翻译',
  '音频转写',
  '音频翻译',
  '类型',
  '来源',
  '作者ID',
];

function createMockSheetsEnv(
  opts: {
    readonly masterId?: string;
    readonly firstSheetId?: number;
    readonly firstSheetName?: string;
  } = {},
) {
  const masterId = opts.masterId ?? 'MASTER_A';
  const firstSheetId = opts.firstSheetId ?? 0;
  const firstSheetName = opts.firstSheetName ?? '贴文库';
  const masterCells = new Map<string, { formatted: string; formula: string }>();
  const subSheets = new Map<
    string,
    { gid: number; title: string; rows: string[][]; formulas: Map<string, string> }
  >();
  let createCalls = 0;
  let appendCalls = 0;
  let masterWriteCalls = 0;
  let nextMasterFault:
    'none' | 'drop_count' | 'wrong_gid' | 'lost_ack' | 'http_429_once' | 'http_401' = 'none';
  let onBeforeMasterWrite: (() => void) | null = null;

  const colToIdx = (col: string): number => {
    let idx = 0;
    for (const ch of col) idx = idx * 26 + (ch.charCodeAt(0) - 64);
    return idx - 1;
  };

  const facade: PluginGoogleSheetsFacade = {
    status: async () => ({
      authorized: true,
      authorizedEmail: 'tester@example.com',
      lastError: null,
    }),
    parseSpreadsheetId: (raw) => {
      const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
      return m?.[1] ?? raw;
    },
    getSpreadsheetMeta: async (id) => {
      if (id === masterId) {
        return {
          spreadsheetId: masterId,
          title: '测试母表',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 200, columnCount: 20 }],
        };
      }
      const sub = subSheets.get(id);
      return {
        spreadsheetId: id,
        title: sub?.title ?? '子表',
        sheets: [
          {
            sheetId: sub?.gid ?? firstSheetId,
            title: sub?.title ?? firstSheetName,
            rowCount: 500,
            columnCount: 20,
          },
        ],
      };
    },
    readHeaderRow: async (id) =>
      id === masterId ? ['专页链接', '子表链接', '贴文数'] : SUB_HEADERS,
    readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
    readRanges: async (id, ranges, readOpts) => {
      const isFormula = readOpts?.renderOption === 'FORMULA';
      const isRows = readOpts?.majorDimension !== 'COLUMNS';
      return ranges.map((r) => {
        if (/!(?:[A-Z]+)?1:(?:[A-Z]+)?2$/.test(r) || (isRows && /!1:2$/.test(r))) {
          return [id === masterId ? ['专页链接', '子表链接', '贴文数'] : SUB_HEADERS];
        }
        const m = /!([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(r);
        const colStart = m?.[1] ? colToIdx(m[1]) : 0;
        const colEnd = m?.[3] ? colToIdx(m[3]) : colStart;
        const rStart = Number(m?.[2] ?? 1);
        if (id === masterId) {
          const rEnd = m?.[4] ? Number(m[4]) : 120;
          const cols: string[][] = [];
          for (let c = colStart; c <= colEnd; c += 1) {
            const colVals: string[] = [];
            for (let row = rStart; row <= rEnd; row += 1) {
              const cell = masterCells.get(`${row}:${c}`);
              colVals.push(
                isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
              );
            }
            cols.push(colVals);
          }
          return cols;
        }
        const sub = subSheets.get(id);
        const rows = sub?.rows ?? [];
        const rEnd = m?.[4] ? Number(m[4]) : Math.max(rStart, rows.length + 1);
        const cols: string[][] = [];
        for (let c = colStart; c <= colEnd; c += 1) {
          const colVals: string[] = [];
          for (let row = rStart; row <= rEnd; row += 1) {
            const formula = sub?.formulas.get(`${row}:${c}`) ?? '';
            const formatted = rows[row - 2]?.[c] ?? '';
            colVals.push(isFormula ? formula || formatted : formatted);
          }
          cols.push(colVals);
        }
        return cols;
      });
    },
    ensureSheetTab: async () => ({ sheetId: firstSheetId, created: false }),
    createSpreadsheet: async (input) => {
      createCalls += 1;
      const newId = `SUB_${createCalls}_${randomUUID().slice(0, 4)}`;
      subSheets.set(newId, {
        gid: firstSheetId,
        title: firstSheetName,
        rows: [],
        formulas: new Map(),
      });
      return {
        spreadsheetId: newId,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${newId}/edit#gid=${firstSheetId}`,
        title: input.title,
        firstSheetId,
        firstSheetName,
        copiedFromTemplate: Boolean(input.templateSpreadsheetId),
      };
    },
    appendRows: async (id, _sheet, rows) => {
      appendCalls += 1;
      const sub = subSheets.get(id);
      if (!sub) throw Error(`SUB_NOT_FOUND:${id}`);
      for (const r of rows) sub.rows.push(r.map((cell) => cell ?? ''));
    },
    batchUpdateCells: async (id, _sheet, updates) => {
      if (id === masterId) {
        masterWriteCalls += 1;
        onBeforeMasterWrite?.();
        if (nextMasterFault === 'http_401') {
          const err = Object.assign(Error('UNAUTHORIZED'), { status: 401 });
          throw err;
        }
        if (nextMasterFault === 'http_429_once') {
          nextMasterFault = 'none';
          const err = Object.assign(Error('RATE_LIMITED retry-after=0s'), { status: 429 });
          throw err;
        }
        if (nextMasterFault === 'lost_ack') {
          throw Error('SOCKET_HANGUP_MASTER');
        }
        for (const u of updates) {
          if (nextMasterFault === 'drop_count' && u.colIndex === 2) continue;
          if (nextMasterFault === 'wrong_gid' && u.colIndex === 1) {
            masterCells.set(`${u.rowNumber}:${u.colIndex}`, {
              formatted: u.value.replace(/gid=\d+/, 'gid=999'),
              formula: '',
            });
            continue;
          }
          masterCells.set(`${u.rowNumber}:${u.colIndex}`, { formatted: u.value, formula: '' });
        }
      }
    },
  };

  return {
    masterId,
    masterCells,
    subSheets,
    facade,
    rawHost: { googleSheets: facade } as unknown as PluginHostSdk,
    getCounts: () => ({ createCalls, appendCalls, masterWriteCalls }),
    setMasterFault: (f: typeof nextMasterFault) => {
      nextMasterFault = f;
    },
    setOnBeforeMasterWrite: (fn: (() => void) | null) => {
      onBeforeMasterWrite = fn;
    },
  };
}

describe('Module A: Auto-Create Readback, Non-Zero GID, Bare/# ID Parity, Oversize Quarantine & Frozen Plans', () => {
  it('A1: non-zero gid (4242) + non-sequential bindingGeneration + immediate & post-restart 本次新增 lookup + bare numeric ID -> #ID zero-duplicate rerun', async () => {
    const dir = makeTempDir('wb-modA-gid-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('tester@example.com');
    const s = openSqlite(dbPath);
    let s2: ReturnType<typeof openSqlite> | null = null;
    try {
      const libStore = new PostLibraryStore(s.db, { dataDir: dir });
      const writeStore = new PostLibraryWriteStore(s.db);
      const qiStore = new PostLibraryGroupImportStore(s.db);
      const groupsStore = new PostLibraryGroupsStore(s.db);
      const metrics = new LibraryRequestMetricsTracker();
      const env = createMockSheetsEnv({ firstSheetId: 4242, firstSheetName: '贴文库' });

      const directory = libStore.upsertDirectory({
        accountScope: scope,
        name: '母表A',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_A/edit#gid=0',
        spreadsheetId: 'MASTER_A',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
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
          lastExportDateHeader: '最后导出日期',
          postCountHeader: '贴文数',
          reviewNotesHeader: '',
        },
      });

      // Advance global bindingGeneration sequence via an unrelated page so Row 56 gets non-sequential generation!
      for (let i = 0; i < 5; i += 1) {
        libStore.replaceDirectoryPages({
          accountScope: scope,
          directoryId: directory.id,
          spreadsheetId: 'MASTER_A',
          sheetGid: 0,
          sheetName: '专页汇总',
          columnMapping: directory.columnMapping,
          pages: [
            {
              sheetRowNumber: 56,
              platform: 'facebook',
              pageName: 'Susanna Min',
              pageNameZh: '',
              pageUrl: 'https://www.facebook.com/profile.php?id=100044572473209',
              canonicalPageKey: 'facebook:facebook.com/profile.php?id=100044572473209',
              avatarUrl: '',
              followersRaw: '',
              followersCount: null,
              faction: '',
              pageType: '',
              subSheetUrl: '',
              subSheetSpreadsheetId: '',
              subSheetGid: null,
              subSheetTitle: '',
              subBindingSignature: '',
              rating: '',
              notes: '',
              collector: '',
              masterLastExportDate: '',
              masterPostCount: null,
              masterPostCountRaw: '',
              reviewNotes: '',
            },
            {
              sheetRowNumber: 57,
              platform: 'facebook',
              pageName: 'Dummy',
              pageNameZh: '',
              pageUrl: 'https://www.facebook.com/profile.php?id=999',
              canonicalPageKey: 'facebook:facebook.com/profile.php?id=999',
              avatarUrl: '',
              followersRaw: '',
              followersCount: null,
              faction: '',
              pageType: '',
              subSheetUrl: `https://docs.google.com/spreadsheets/d/DUMMY_${i}/edit#gid=0`,
              subSheetSpreadsheetId: `DUMMY_${i}`,
              subSheetGid: 0,
              subSheetTitle: '贴文库',
              subBindingSignature: `DUMMY_${i}:gid=0`,
              rating: '',
              notes: '',
              collector: '',
              masterLastExportDate: '',
              masterPostCount: 0,
              masterPostCountRaw: '0',
              reviewNotes: '',
            },
          ],
          syncedAtMs: 1_000 + i,
        });
      }

      env.masterCells.set('56:0', {
        formatted: 'https://www.facebook.com/profile.php?id=100044572473209',
        formula: '',
      });
      env.masterCells.set('56:1', { formatted: '', formula: '' });
      env.masterCells.set('56:2', { formatted: '', formula: '' });

      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 't***@example.com',
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        allowedSubSheets: [],
        allowAutoCreateSubSheet: true,
        subSheetFolderId: 'FOLDER_A',
        label: 'A测试',
      });

      const page56 = libStore
        .listPages({ accountScope: scope, directoryId: directory.id })
        .find((p) => p.sheetRowNumber === 56)!;
      const origGen = page56.bindingGeneration;

      const options = buildQuickImportUpdateOptions(180, 50);
      const job = qiStore.createJob({
        accountScope: scope,
        directoryId: directory.id,
        directoryName: directory.name,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        mode: 'single_page',
        status: 'previewing',
        groupId: null,
        groupNameSnapshot: null,
        recentDays: 180,
        maxCount: 50,
        autoCreateUnlinked: true,
        optionsFingerprint: 'fp_a1',
        waitingReason: null,
        nowMs: 2_000,
        members: [
          {
            pageId: page56.id,
            pageName: page56.pageName,
            platform: 'facebook',
            sortOrder: 0,
            subSpreadsheetId: '',
            subSheetGid: null,
            subBindingSignature: '',
            bindingGeneration: origGen,
            status: 'previewing',
            subsheetPlanKind: 'create_new',
            plannedSubSheetTitle: 'Susanna Min · Facebook',
            blockCode: null,
            blockReason: null,
          },
        ],
      });
      const member = job.members[0]!;

      // Bare numeric postId (real FB crawl format!)
      const rawScrapedPost = makePost({ postId: '1885649242620321', authorId: '100044572473209' });
      await previewAutoCreateMemberForQuickImport({
        rawHost: env.rawHost,
        libraryStore: libStore,
        writeStore,
        groupImportStore: qiStore,
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        job,
        member,
        options,
        fetchCandidates: async () => ({
          posts: [rawScrapedPost],
          resolvedTargetOwnerId: '100044572473209',
        }),
        enrichPosts: async ({ posts }) => posts,
        signal: new AbortController().signal,
        now: () => 2_100,
      });

      // Zero files created during preview!
      expect(env.getCounts().createCalls).toBe(0);

      const previewedJob = qiStore.getJob(scope, job.id)!;
      const previewedMember = previewedJob.members[0]!;
      expect(previewedMember.status).toBe('previewed');

      // Execute confirmed auto-create
      await runAutoCreateMemberInQuickImport({
        rawHost: env.rawHost,
        libraryStore: libStore,
        writeStore,
        groupImportStore: qiStore,
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        job: previewedJob,
        member: previewedMember,
        page: page56,
        now: () => 2_200,
      });

      const liveBound = libStore.getPage(scope, page56.id)!;
      expect(liveBound.subSheetGid).toBe(4242);
      expect(liveBound.subBindingSignature).toBe(`${liveBound.subSheetSpreadsheetId}:gid=4242`);
      expect(liveBound.bindingGeneration).toBeGreaterThan(origGen + 1); // Non-sequential global gen!
      expect(env.masterCells.get('56:1')?.formatted).toContain('#gid=4242');
      expect(env.masterCells.get('56:2')?.formatted).toBe('1');

      // Check history recorded ACTUAL bindingGeneration & non-zero gid signature (NEVER hardcoded gid=0 or +1!)
      const hist = groupsStore.getPageCheckHistory(scope, directory.id, page56.id);
      expect(hist?.subBindingSignature).toBe(liveBound.subBindingSignature);
      expect(hist?.bindingGeneration).toBe(liveBound.bindingGeneration);

      // Standard 17-col sheet stored `#1885649242620321` (preventing float corruption!)
      const createdSub = env.subSheets.get(liveBound.subSheetSpreadsheetId)!;
      expect(createdSub.rows[0]?.[0]).toBe('#1885649242620321');

      // Immediate "查看本次新增" lookup finds the newly created post in library_posts!
      const newResults1 = libStore.queryPosts({
        accountScope: scope,
        directoryId: directory.id,
        groupJobId: job.id,
      });
      expect(newResults1.posts.length).toBe(1);
      expect(newResults1.posts[0]?.postId).toBe('#1885649242620321');
      expect((newResults1.unmatchedGroupResults ?? []).length).toBe(0);

      // Reopen SQLite (process restart) -> "查看本次新增" STILL works!
      s.close();
      s2 = openSqlite(dbPath);
      const libStore2 = new PostLibraryStore(s2.db, { dataDir: dir });
      const newResultsAfterRestart = libStore2.queryPosts({
        accountScope: scope,
        directoryId: directory.id,
        groupJobId: job.id,
      });
      expect(newResultsAfterRestart.posts.length).toBe(1);
      expect(newResultsAfterRestart.posts[0]?.postId).toBe('#1885649242620321');

      // Rerun with bare numeric scraped ID `1885649242620321` against the `#`-prefixed subsheet -> 0 duplicate appends!
      const snap = await loadStrictSubSheetFullSnapshot({
        host: env.rawHost,
        spreadsheetId: liveBound.subSheetSpreadsheetId,
        sheetGid: 4242,
        platform: 'facebook',
      });
      const rerunPlan = planSinglePageSubSheetWrite({
        snapshot: snap,
        incomingPosts: [
          makePost({ postId: '1885649242620321', authorId: '100044572473209' }),
          makePost({
            postId: '1885649242620999',
            postUrl: 'https://www.facebook.com/100044572473209/posts/1885649242620999',
            authorId: '100044572473209',
          }),
        ],
        duplicatePolicy: 'skip',
        accountScope: scope,
        pageId: page56.id,
        subBindingSignature: liveBound.subBindingSignature,
        targetPageUrl: page56.pageUrl,
      });
      expect(rerunPlan.skippedUnchangedCount).toBe(1);
      expect(rerunPlan.plannedAppends.map((a) => a.postId)).toEqual(['#1885649242620999']);
      expect(rerunPlan.conflicts).toEqual([]);
    } finally {
      try {
        s.close();
      } catch {}
      try {
        s2?.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A2: count-dropped read-only reconcile -> resume patches ONLY missing count (0 extra creates), oversize cell quarantined (not silently dropped), and frozen plan blocks same-count ID swap / folder drift / A->B->A before page 1', async () => {
    const dir = makeTempDir('wb-modA-rec-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('tester@example.com');
    const s = openSqlite(dbPath);
    try {
      const libStore = new PostLibraryStore(s.db, { dataDir: dir });
      const writeStore = new PostLibraryWriteStore(s.db);
      const qiStore = new PostLibraryGroupImportStore(s.db);
      const metrics = new LibraryRequestMetricsTracker();
      const env = createMockSheetsEnv({ firstSheetId: 0, firstSheetName: '贴文库' });
      const directory = libStore.upsertDirectory({
        accountScope: scope,
        name: '母表A2',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_A/edit#gid=0',
        spreadsheetId: 'MASTER_A',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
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
          lastExportDateHeader: '最后导出日期',
          postCountHeader: '贴文数',
          reviewNotesHeader: '',
        },
      });
      libStore.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_A',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          {
            sheetRowNumber: 54,
            platform: 'facebook',
            pageName: 'Aung & Charity Foundation',
            pageNameZh: '',
            pageUrl: 'https://www.facebook.com/profile.php?id=100064196094573',
            canonicalPageKey: 'facebook:facebook.com/profile.php?id=100064196094573',
            avatarUrl: '',
            followersRaw: '',
            followersCount: null,
            faction: '',
            pageType: '',
            subSheetUrl: '',
            subSheetSpreadsheetId: '',
            subSheetGid: null,
            subSheetTitle: '',
            subBindingSignature: '',
            rating: '',
            notes: '',
            collector: '',
            masterLastExportDate: '',
            masterPostCount: null,
            masterPostCountRaw: '',
            reviewNotes: '',
          },
        ],
        syncedAtMs: 1_000,
      });
      env.masterCells.set('54:0', {
        formatted: 'https://www.facebook.com/profile.php?id=100064196094573',
        formula: '',
      });
      env.masterCells.set('54:1', { formatted: '', formula: '' });
      env.masterCells.set('54:2', { formatted: '', formula: '' });

      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 't***@example.com',
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        allowedSubSheets: [],
        allowAutoCreateSubSheet: true,
        subSheetFolderId: 'FOLDER_A',
        label: 'A2测试',
      });
      const page54 = libStore.listPages({ accountScope: scope, directoryId: directory.id })[0]!;

      // 1. Frozen plan integrity checks (same-count ID swap, folder drift, bindingGen A->B->A)
      const p1 = makePost({ postId: '#p1', authorId: '100064196094573' });
      const p2 = makePost({ postId: '#p2', authorId: '100064196094573' });
      const digest = computeStagedAutoCreatePlanDigest({
        accountScope: scope,
        directoryId: directory.id,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        masterRowNumber: 54,
        masterSubColIndex: 1,
        masterPostCountColIndex: 2,
        bindingGeneration: page54.bindingGeneration,
        folderId: 'FOLDER_A',
        templateId: null,
        plannedTitle: page54.pageName,
        planKind: 'create_new',
        candidatePosts: [p1],
        resolvedTargetOwnerId: '100064196094573',
      });
      const baseStaged = {
        kind: 'auto_create_plan' as const,
        planVersion: 1 as const,
        plannedTitle: page54.pageName,
        planKind: 'create_new' as const,
        bindCellA1: 'B54',
        candidatePosts: [p1],
        resolvedTargetOwnerId: '100064196094573',
        accountScope: scope,
        directoryId: directory.id,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        masterRowNumber: 54,
        masterSubColIndex: 1,
        masterPostCountColIndex: 2,
        masterCountBaseline: '',
        folderId: 'FOLDER_A',
        templateId: null,
        bindingGeneration: page54.bindingGeneration,
        planDigest: digest,
      };
      // Same-count ID swap ([p1] -> [p2]) MUST fail!
      const swapCheck = verifyFrozenAutoCreatePlan({
        staged: { ...baseStaged, candidatePosts: [p2] },
        accountScope: scope,
        directoryId: directory.id,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        page: page54,
        expectedFolderId: 'FOLDER_A',
        expectedTemplateId: null,
        expectedPlannedAppendCount: 1,
      });
      expect(swapCheck.ok).toBe(false);
      // Folder drift MUST fail!
      const folderCheck = verifyFrozenAutoCreatePlan({
        staged: baseStaged,
        accountScope: scope,
        directoryId: directory.id,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        page: page54,
        expectedFolderId: 'FOLDER_OTHER',
        expectedTemplateId: null,
        expectedPlannedAppendCount: 1,
      });
      expect(folderCheck.ok).toBe(false);
      // A->B->A bindingGeneration bump MUST fail!
      const genCheck = verifyFrozenAutoCreatePlan({
        staged: baseStaged,
        accountScope: scope,
        directoryId: directory.id,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        page: { ...page54, bindingGeneration: page54.bindingGeneration + 2 },
        expectedFolderId: 'FOLDER_A',
        expectedTemplateId: null,
        expectedPlannedAppendCount: 1,
      });
      expect(genCheck.ok).toBe(false);

      // 2. Oversize cell (> 49,500 chars) + drop_count fault -> quarantined (NOT silently dropped) + link confirmed + count pending!
      const hugeText = '长文'.repeat(Math.ceil((MAX_SAFE_CELL_CHARS + 500) / 2));
      const oversizePost = makePost({
        postId: '#p54_big',
        authorId: '100064196094573',
        contentText: hugeText,
        contentTextTranslated: '短译文',
      });
      const job = qiStore.createJob({
        accountScope: scope,
        directoryId: directory.id,
        directoryName: directory.name,
        masterSpreadsheetId: 'MASTER_A',
        masterSheetGid: 0,
        mode: 'single_page',
        status: 'running',
        groupId: null,
        groupNameSnapshot: null,
        recentDays: 180,
        maxCount: 50,
        autoCreateUnlinked: true,
        optionsFingerprint: 'fp_a2',
        waitingReason: null,
        nowMs: 3_000,
        members: [
          {
            pageId: page54.id,
            pageName: page54.pageName,
            platform: 'facebook',
            sortOrder: 0,
            subSpreadsheetId: '',
            subSheetGid: null,
            subBindingSignature: '',
            bindingGeneration: page54.bindingGeneration,
            status: 'previewed',
            subsheetPlanKind: 'create_new',
            plannedSubSheetTitle: page54.pageName,
            blockCode: null,
            blockReason: null,
          },
        ],
      });
      const mem = job.members[0]!;
      const batchRec = writeStore.createBatch({
        accountScope: scope,
        directoryId: directory.id,
        pageId: page54.id,
        pageName: page54.pageName,
        platform: 'facebook',
        mode: 'single_page_update',
        status: 'previewed',
        currentStage: 'write_subsheet',
        target: {
          directoryId: directory.id,
          directoryName: directory.name,
          masterSpreadsheetId: 'MASTER_A',
          masterSheetGid: 0,
          masterSheetName: '专页汇总',
          masterRowNumber: 54,
          pageId: page54.id,
          pageName: page54.pageName,
          platform: 'facebook',
          subSpreadsheetId: '',
          subSheetGid: 0,
          subSheetTitle: '贴文库',
          headerSignature: 'auto',
          matchedColumns: [],
        },
        bindingGuardJson: '{}',
        filterScope: {
          recentDays: 180,
          maxCount: 50,
          minLikes: 0,
          onlyReels: false,
          duplicatePolicy: 'skip',
        },
        preview: null,
        telemetry: {
          stages: [],
          totalSteps: 5,
          currentStepNumber: 1,
          foundPostsCount: 1,
          newestFoundPublishedAtIso: null,
          skippedDuplicateCount: 0,
          enrich: {
            translateDone: 0,
            translateTotal: 0,
            ocrDone: 0,
            ocrTotal: 0,
            audioDone: 0,
            audioTotal: 0,
            waitingService: null,
            waitingSinceMs: null,
          },
          plannedUpdateCells: 0,
          plannedAppendRows: 1,
          submittedChunks: 0,
          confirmedChunks: 0,
          totalChunks: 0,
          submittedRows: 0,
          confirmedRows: 0,
          unsubmittedChunks: 0,
          unsubmittedRows: 0,
          unconfirmedChunks: 0,
          conflictChunks: 0,
          failedChunks: 0,
          crawlCompleted: true,
          conflictCount: 0,
          quarantineCount: 0,
          sheetsReadCount: 0,
          sheetsWriteCount: 0,
          metricsSource: 'estimated',
          previewSheetsReadCount: 0,
          previewSheetsWriteCount: 0,
          totalOperationReadCount: 0,
          totalOperationWriteCount: 0,
          httpRetryCount: 0,
          quotaWaitCount: 0,
          quotaWaitMs: 0,
          nextRetryAtMs: null,
          cacheHitCount: 0,
          exportReadCount: 0,
          externalVerifyReadCount: 0,
          stageReadCounts: {},
          stageWriteCounts: {},
          backoffRetryCount: 0,
          waitingReason: null,
          waitingSinceMs: null,
          pauseRequested: false,
          isPartialFilterScope: false,
        },
        nowMs: 3_000,
      });

      env.setMasterFault('drop_count');
      const r1 = await executeAutoCreateSubSheetForPage({
        rawHost: env.rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        writeStore,
        writeBatchId: batchRec.id,
        sandbox,
        metrics,
        quota: new AccountSheetsQuotaScheduler(),
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: job.id,
        memberId: mem.id,
        page: page54,
        plannedTitle: page54.pageName,
        planKind: 'create_new',
        newPosts: [oversizePost],
        nowMs: () => 3_100,
      });
      expect(r1.outcome).toBe('pending_review');
      expect(r1.masterLinkStatus).toBe('confirmed');
      expect(r1.masterCountStatus).toBe('pending');
      expect(r1.oversizeCells?.length).toBe(1);
      const qItems = writeStore.listQuarantine(scope, directory.id);
      expect(qItems.length).toBe(1);
      expect(qItems[0]?.charLength).toBe(hugeText.length);
      expect(env.getCounts().createCalls).toBe(1);

      // 3. Read-only reconcile transitions member to `master_pending` (0 writes!)
      const recHandled = await reconcileAutoCreateMemberReadOnly({
        rawHost: env.rawHost,
        libraryStore: libStore,
        groupImportStore: qiStore,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        job,
        member: { ...mem, status: 'pending_review', plannedAppendCount: 1 },
        now: () => 3_200,
      });
      expect(recHandled).toBe(true);
      expect(qiStore.getJob(scope, job.id)?.members[0]?.status).toBe('master_pending');

      // 4. Resume after fault clears -> patches ONLY missing count cell (0 extra creates, link not rewritten!)
      env.setMasterFault('none');
      const r2 = await executeAutoCreateSubSheetForPage({
        rawHost: env.rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        writeStore,
        writeBatchId: batchRec.id,
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: job.id,
        memberId: mem.id,
        page: page54,
        plannedTitle: page54.pageName,
        planKind: 'create_new',
        newPosts: [oversizePost],
        nowMs: () => 3_300,
      });
      expect(r2.outcome).toBe('completed');
      expect(r2.masterLinkStatus).toBe('confirmed');
      expect(r2.masterCountStatus).toBe('confirmed');
      expect(env.getCounts().createCalls).toBe(1); // ZERO duplicate files!
      expect(env.masterCells.get('54:2')?.formatted).toBe('1');
    } finally {
      try {
        s.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B1+B2+B3: monotonic-only progress timeout, synthetic 234/171 checkpoint persistence + disk restart recovery + dedup + stopped-job non-resurrection + 7-class coverage truthfulness', () => {
    // 1. Progress-aware timeout rejects duplicate count / zero / regression and enforces independent hard ceiling
    let nowMs = 0;
    const timers: Array<{ id: number; at: number; fn: () => void; cleared: boolean }> = [];
    let nextId = 1;
    const setTimer = (fn: () => void, ms: number) => {
      const entry = { id: nextId++, at: nowMs + ms, fn, cleared: false };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (id: ReturnType<typeof setTimeout>) => {
      const num = id as unknown as number;
      const found = timers.find((t) => t.id === num);
      if (found) found.cleared = true;
    };
    const advanceTo = (target: number) => {
      nowMs = target;
      for (const t of [...timers]) {
        if (!t.cleared && t.at <= nowMs) {
          t.cleared = true;
          t.fn();
        }
      }
    };

    const ctrlDup = createProgressAwareTimeoutController({
      idleTimeoutMs: 60_000,
      maxTotalTimeoutMs: 300_000,
      setTimer,
      clearTimer,
      nowMs: () => nowMs,
    });
    expect(ctrlDup.reportProgress(171)).toBe(true);
    advanceTo(30_000);
    // Duplicate count 171, zero 0, or lower 150 MUST NOT extend idle timer!
    expect(ctrlDup.reportProgress(171)).toBe(false);
    expect(ctrlDup.reportProgress(0)).toBe(false);
    expect(ctrlDup.reportProgress(150)).toBe(false);
    expect(ctrlDup.getAcceptedProgressCount()).toBe(1);
    advanceTo(60_000);
    expect(ctrlDup.signal.aborted).toBe(true);
    expect(ctrlDup.getAbortReason()).toBe('ITEM_TIMEOUT');
    ctrlDup.dispose();

    // Continuous genuine monotonic progress (1..234) extends past 60s idle, but independent 300s ceiling aborts!
    nowMs = 0;
    timers.length = 0;
    const ctrlCeil = createProgressAwareTimeoutController({
      idleTimeoutMs: 60_000,
      maxTotalTimeoutMs: 300_000,
      setTimer,
      clearTimer,
      nowMs: () => nowMs,
    });
    for (let step = 1; step <= 6; step += 1) {
      advanceTo(step * 45_000);
      if (!ctrlCeil.signal.aborted) {
        expect(ctrlCeil.reportProgress(step * 39)).toBe(true);
      }
    }
    expect(ctrlCeil.signal.aborted).toBe(false); // 270s < 300s, extended cleanly past 60s idle!
    advanceTo(300_000);
    expect(ctrlCeil.signal.aborted).toBe(true);
    expect(ctrlCeil.getAbortReason()).toBe('ITEM_TOTAL_TIMEOUT');
    ctrlCeil.dispose();

    // 2. 7-class stop reason & coverage truthfulness (NEVER claims complete from earliest date alone!)
    const oct6Post = makePost({
      postId: '53001',
      publishedAtIso: '2026-10-06T10:31:00.000Z',
      publishedAtEpochMs: Date.parse('2026-10-06T10:31:00.000Z'),
    });
    const jun25Ms = Date.parse('2026-06-25T00:00:00.000Z');
    const completeReasons: CrawlStopReason[] = ['date_boundary', 'exhausted'];
    for (const r of completeReasons) {
      const cov = evaluateCrawlCoverageSummary({
        stopReason: r,
        posts: [oct6Post],
        requestedDateFromMs: jun25Ms,
      });
      expect(cov.coverageStatus).toBe('complete');
      expect(cov.pendingDateGapFromIso).toBeNull();
    }
    const incompleteReasons: CrawlStopReason[] = [
      'no_new_early_stop',
      'scroll_cap',
      'timeout',
      'total_timeout',
      'auth_gate',
      'stopped',
    ];
    for (const r of incompleteReasons) {
      const cov = evaluateCrawlCoverageSummary({
        stopReason: r,
        posts: [oct6Post],
        requestedDateFromMs: jun25Ms,
      });
      expect(cov.coverageStatus).toBe('incomplete');
      expect(cov.earliestFoundPublishedAtIso).toBe('2026-10-06T10:31:00.000Z');
      expect(cov.pendingDateGapFromIso).toBe('2026-06-25');
      expect(cov.pendingDateGapToIso).toBe('2026-10-06');
    }
    const truncCov = evaluateCrawlCoverageSummary({
      stopReason: 'max_count_cap',
      posts: [oct6Post],
      requestedDateFromMs: jun25Ms,
    });
    expect(truncCov.coverageStatus).toBe('truncated');

    // 3. Disk SQLite persistence across restart for synthetic 234-post & 171-post checkpoints + dedup + stopped-job isolation
    const dir = makeTempDir('wb-modB-cp-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const s1 = openSqlite(dbPath);
    let s2: ReturnType<typeof openSqlite> | null = null;
    try {
      const store1 = new PostExporterStore(s1.db);
      const posts234 = Array.from({ length: 234 }, (_, idx) =>
        makePost({
          postId: `500000${idx}`,
          postUrl: `https://www.facebook.com/100052929049029/posts/500000${idx}`,
          publishedAtIso: idx === 233 ? '2026-10-15T00:00:00.000Z' : '2026-12-20T00:00:00.000Z',
          publishedAtEpochMs:
            idx === 233
              ? Date.parse('2026-10-15T00:00:00.000Z')
              : Date.parse('2026-12-20T00:00:00.000Z'),
        }),
      );
      const posts171 = Array.from({ length: 171 }, (_, idx) =>
        makePost({
          postId: `540000${idx}`,
          postUrl: `https://www.facebook.com/100064196094573/posts/540000${idx}`,
          authorId: '100064196094573',
        }),
      );
      const cov234 = evaluateCrawlCoverageSummary({
        stopReason: 'timeout',
        posts: posts234,
        requestedDateFromMs: jun25Ms,
      });
      store1.saveItemCheckpoint({
        itemId: 'item_50_234',
        jobId: 'job_50_running',
        platform: 'facebook',
        targetUrl: 'https://www.facebook.com/profile.php?id=100052929049029',
        round: 18,
        status: 'recoverable',
        resolvedTargetOwnerId: '100052929049029',
        posts: posts234,
        attributionConflicts: [],
        stopReason: cov234.stopReason,
        earliestPublishedAtIso: cov234.earliestFoundPublishedAtIso,
        requestedDateFromIso: cov234.requestedDateFromIso,
        pendingGapFromIso: cov234.pendingDateGapFromIso,
        pendingGapToIso: cov234.pendingDateGapToIso,
      });
      // Create a manually STOPPED job with a 171-post checkpoint -> MUST NOT be resurrected!
      store1.createJob(
        {
          id: 'job_54_stopped',
          platform: 'facebook',
          mode: 'profile',
          urls: ['https://www.facebook.com/profile.php?id=100064196094573'],
          dateFrom: null,
          dateTo: null,
          maxCount: 300,
          profileIds: [],
          enrich: {
            rehostImages: false,
            translateText: false,
            ocrImages: false,
            translateOcr: false,
            transcribeAudio: false,
            targetLang: 'zh-CN',
          },
          presetId: 'standard-17',
          sheets: null,
          status: 'stopped',
          totalTargets: 1,
          completedTargets: 0,
          extractedPosts: 0,
          enrichedPosts: 0,
          warningCount: 0,
          lastError: '手动停止',
          createdAtMs: 1_000,
          updatedAtMs: 1_000,
          finishedAtMs: 1_000,
        },
        [],
      );
      store1.saveItemCheckpoint({
        itemId: 'item_54_stopped',
        jobId: 'job_54_stopped',
        platform: 'facebook',
        targetUrl: 'https://www.facebook.com/profile.php?id=100064196094573',
        round: 12,
        status: 'interrupted',
        resolvedTargetOwnerId: '100064196094573',
        posts: posts171,
        attributionConflicts: [],
        stopReason: 'stopped',
      });

      // Simulate process restart
      s1.close();
      s2 = openSqlite(dbPath);
      const store2 = new PostExporterStore(s2.db);
      const list = store2.listRecoverableCheckpoints();
      // Only item_50_234 is surfaced; stopped job's checkpoint is strictly excluded!
      expect(list.map((c) => c.itemId)).toEqual(['item_50_234']);
      expect(list[0]?.posts.length).toBe(234);
      expect(list[0]?.pendingGapFromIso).toBe('2026-06-25');
      expect(list[0]?.pendingGapToIso).toBe('2026-10-15');

      // Stopped job checkpoint MUST refuse recovery!
      const blockedRecover = store2.recoverCheckpointToLocalExportedPosts('item_54_stopped');
      expect(blockedRecover.ok).toBe(false);
      expect(blockedRecover.reason).toBe('JOB_STOPPED_IRREVERSIBLE');

      // Recover item_50_234 -> 234 inserted cleanly, 0 duplicates; second call rejects already-settled!
      const rec1 = store2.recoverCheckpointToLocalExportedPosts('item_50_234');
      expect(rec1.ok).toBe(true);
      expect(rec1.insertedCount).toBe(234);
      expect(rec1.deduplicatedCount).toBe(0);
      expect(store2.countPosts({ jobId: 'job_50_running' })).toBe(234);

      const rec2 = store2.recoverCheckpointToLocalExportedPosts('item_50_234');
      expect(rec2.ok).toBe(false);
      expect(store2.listRecoverableCheckpoints()).toEqual([]);
    } finally {
      try {
        s1.close();
      } catch {}
      try {
        s2?.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C1+C3: AI-only deduplicates texts and maps by sourceText identity (never positional guess), separates emptyContent vs missingZh vs missingAudio, and preserves 58-page cache across 3 refreshes while invalidating real rebinds', async () => {
    // 1. Deduplicated AI-only translation + out-of-order sourceText mapping + 0 Google calls
    let googleCalls = 0;
    const aiBatchSizes: number[] = [];
    const mockHost = {
      services: {
        getReadyProfileIds: async (svc: string) =>
          svc === 'google-translate' ? ['p_g'] : svc === 'ai-studio' ? ['p_ai'] : [],
      },
      capabilities: {
        list: () => [
          { id: 'chrome-ocr-translate:translate-text' },
          { id: 'ai-studio-workbench:translate-batch' },
        ],
        invoke: async (cap: string, payload: { texts?: string[] }) => {
          if (cap === 'chrome-ocr-translate:translate-text') {
            googleCalls += 1;
            return { status: 'OK', results: [] };
          }
          const texts = payload.texts ?? [];
          aiBatchSizes.push(texts.length);
          // Return OUT OF ORDER with explicit sourceText identity AND omit one item -> must NOT shift by index!
          return {
            status: 'PARTIAL',
            results: [
              { status: 'OK', sourceText: texts[1], translatedText: '译文B' },
              { status: 'OK', sourceText: texts[0], translatedText: '译文A' },
            ],
          };
        },
      },
    } as unknown as PluginHostSdk;

    const routed = await translateBatchWithRouter({
      host: mockHost,
      texts: ['原文A', '原文B', '原文A', '原文C'], // 4 texts, 3 unique!
      targetLang: 'zh-CN',
      engine: 'ai-only',
      disallowGoogleFallback: true,
      context: 'post',
      availableCaps: new Set([
        'chrome-ocr-translate:translate-text',
        'ai-studio-workbench:translate-batch',
      ]),
      shouldProbeCap: true,
      signal: new AbortController().signal,
    });
    expect(aiBatchSizes).toEqual([3]); // Deduplicated 4 -> 3 unique!
    expect(routed.translations).toEqual(['译文A', '译文B', '译文A', '']); // Mapped by exact sourceText, C left empty!
    expect(googleCalls).toBe(0);

    // 2. Separate counting of emptyContent vs missingZh vs missingAudio + 58-page 3x refresh cache preservation
    const dir = makeTempDir('wb-modC-cache-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('tester@example.com');
    const s = openSqlite(dbPath);
    try {
      const libStore = new PostLibraryStore(s.db, { dataDir: dir });
      const directory = libStore.upsertDirectory({
        accountScope: scope,
        name: '母表58',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_58/edit#gid=0',
        spreadsheetId: 'MASTER_58',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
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
          lastExportDateHeader: '',
          postCountHeader: '',
          reviewNotesHeader: '',
        },
      });

      const make58Pages = (rebindRow10ToGid999 = false) =>
        Array.from({ length: 58 }, (_, i) => {
          const rowNum = i + 2;
          const isRebound = rebindRow10ToGid999 && rowNum === 10;
          return {
            sheetRowNumber: rowNum,
            platform: 'facebook' as const,
            pageName: `Page_${rowNum}`,
            pageNameZh: '',
            pageUrl: `https://www.facebook.com/profile.php?id=${100000 + rowNum}`,
            canonicalPageKey: `facebook:facebook.com/profile.php?id=${100000 + rowNum}`,
            avatarUrl: '',
            followersRaw: '',
            followersCount: null,
            faction: '',
            pageType: '',
            // Deliberately omit `#gid=0` on normal rows to test missing-gid <-> gid=0 stability!
            subSheetUrl: isRebound
              ? `https://docs.google.com/spreadsheets/d/SUB_${rowNum}/edit#gid=999`
              : `https://docs.google.com/spreadsheets/d/SUB_${rowNum}/edit`,
            subSheetSpreadsheetId: `SUB_${rowNum}`,
            subSheetGid: isRebound ? 999 : null,
            subSheetTitle: '',
            subBindingSignature: isRebound ? `SUB_${rowNum}:gid=999` : `SUB_${rowNum}:name=`,
            rating: '',
            notes: '',
            collector: '',
            masterLastExportDate: '',
            masterPostCount: 3,
            masterPostCountRaw: '3',
            reviewNotes: '',
          };
        });

      libStore.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_58',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: make58Pages(false),
        syncedAtMs: 1_000,
      });

      const pages58 = libStore.listPages({ accountScope: scope, directoryId: directory.id });
      expect(pages58.length).toBe(58);
      for (const pg of pages58) {
        const res = libStore.replacePagePosts({
          guard: {
            accountScope: scope,
            directoryId: directory.id,
            pageId: pg.id,
            subSheetSpreadsheetId: pg.subSheetSpreadsheetId,
            subSheetGid: pg.subSheetGid,
            subBindingSignature: pg.subBindingSignature,
            bindingGeneration: pg.bindingGeneration,
          },
          subSpreadsheetId: pg.subSheetSpreadsheetId,
          subSheetGid: 0,
          subSheetTitle: '贴文库',
          posts: [
            // 1. Translated post with body
            {
              sheetRowNumber: 2,
              platform: 'facebook',
              postId: `#${pg.sheetRowNumber}_1`,
              canonicalPostKey: `pid:facebook:#${pg.sheetRowNumber}_1`,
              postUrl: `https://www.facebook.com/p/${pg.sheetRowNumber}_1`,
              publishedAtText: '2026/12/20 10:00',
              publishedAtEpochMs: Date.parse('2026-12-20T10:00:00Z'),
              imageUrl: '',
              likesCount: 100,
              commentsCount: 2,
              sharesCount: 0,
              viewsCount: null,
              contentText: 'Has text',
              contentTextZh: '已有译文',
              ocrText: '',
              ocrTextZh: '',
              audioText: '',
              audioTextZh: '',
              postType: '图文',
              originType: '原创贴',
              editedStatus: '未改贴',
              authorId: '#100',
              topicCategory: '',
              reviewNotes: '',
              audioState: 'not_applicable',
              hasZhCopy: true,
              rowFingerprint: `fp_${pg.sheetRowNumber}_1`,
            },
            // 2. Empty-content reshare -> MUST count in emptyContent, NOT in missingZh!
            {
              sheetRowNumber: 3,
              platform: 'facebook',
              postId: `#${pg.sheetRowNumber}_2`,
              canonicalPostKey: `pid:facebook:#${pg.sheetRowNumber}_2`,
              postUrl: `https://www.facebook.com/p/${pg.sheetRowNumber}_2`,
              publishedAtText: '2026/12/19 10:00',
              publishedAtEpochMs: Date.parse('2026-12-19T10:00:00Z'),
              imageUrl: '',
              likesCount: 10,
              commentsCount: 0,
              sharesCount: 0,
              viewsCount: null,
              contentText: '',
              contentTextZh: '',
              ocrText: '',
              ocrTextZh: '',
              audioText: '',
              audioTextZh: '',
              postType: '视频',
              originType: '转贴',
              editedStatus: '未改贴',
              authorId: '#100',
              topicCategory: '',
              reviewNotes: '',
              audioState: 'missing',
              hasZhCopy: false,
              rowFingerprint: `fp_${pg.sheetRowNumber}_2`,
            },
            // 3. Non-empty body missing Chinese -> counts in missingZh!
            {
              sheetRowNumber: 4,
              platform: 'facebook',
              postId: `#${pg.sheetRowNumber}_3`,
              canonicalPostKey: `pid:facebook:#${pg.sheetRowNumber}_3`,
              postUrl: `https://www.facebook.com/p/${pg.sheetRowNumber}_3`,
              publishedAtText: '2026/12/18 10:00',
              publishedAtEpochMs: Date.parse('2026-12-18T10:00:00Z'),
              imageUrl: '',
              likesCount: 20,
              commentsCount: 1,
              sharesCount: 0,
              viewsCount: null,
              contentText: 'Needs translation',
              contentTextZh: '',
              ocrText: '',
              ocrTextZh: '',
              audioText: '',
              audioTextZh: '',
              postType: '图文',
              originType: '原创贴',
              editedStatus: '未改贴',
              authorId: '#100',
              topicCategory: '',
              reviewNotes: '',
              audioState: 'not_applicable',
              hasZhCopy: false,
              rowFingerprint: `fp_${pg.sheetRowNumber}_3`,
            },
          ],
          syncedAtMs: 2_000,
        });
        expect(res.committed).toBe(true);
      }

      // Check facet separation: 58*3 = 174 total, 58 missingZh (ONLY non-empty!), 58 emptyContent, 58 missingAudio!
      const qBefore = libStore.queryPosts({ accountScope: scope, directoryId: directory.id });
      expect(qBefore.facets.totalAll).toBe(174);
      expect(qBefore.facets.missingZh).toBe(58);
      expect(qBefore.facets.emptyContent).toBe(58);
      expect(qBefore.facets.missingAudio).toBe(58);
      // And page.missingZhCount is 1 (NOT 2!)
      expect(libStore.getPage(scope, pages58[0]!.id)?.missingZhCount).toBe(1);

      // Bookmark row 2 on page 1 -> MUST survive 3 consecutive directory refreshes!
      const firstPost = qBefore.posts.find((p) => p.postId === '#2_1')!;
      libStore.setBookmark({
        accountScope: scope,
        directoryId: directory.id,
        postRowId: firstPost.id,
        bookmarked: true,
      });

      for (let r = 1; r <= 3; r += 1) {
        const refreshRes = libStore.replaceDirectoryPages({
          accountScope: scope,
          directoryId: directory.id,
          spreadsheetId: 'MASTER_58',
          sheetGid: 0,
          sheetName: '专页汇总',
          columnMapping: directory.columnMapping,
          pages: make58Pages(false),
          syncedAtMs: 3_000 + r * 1_000,
        });
        expect(refreshRes.invalidatedPageIds).toEqual([]);
      }
      const qAfter3 = libStore.queryPosts({ accountScope: scope, directoryId: directory.id });
      expect(qAfter3.facets.totalAll).toBe(174);
      expect(qAfter3.facets.bookmarked).toBe(1);

      // Real rebind on row 10 (`gid=0 -> gid=999`) -> invalidates ONLY row 10 (57 pages & 171 posts preserved!)
      const rebindRes = libStore.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_58',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: make58Pages(true),
        syncedAtMs: 9_000,
      });
      expect(rebindRes.invalidatedPageIds.length).toBe(1);
      const qAfterRebind = libStore.queryPosts({ accountScope: scope, directoryId: directory.id });
      expect(qAfterRebind.facets.totalAll).toBe(171);
      expect(qAfterRebind.facets.bookmarked).toBe(1);
    } finally {
      try {
        s.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Module E: 3-Cycle Synthetic 7-Page Soak (Watch-Group Auto-Create, 2 Disk Restarts, Cross-Day Delta & Zero-Duplicate Replay)', () => {
  it('E1: runs 3 continuous cycles on 7 pages with drop-count recovery, 2 real disk SQLite restarts, cross-day rollover, AI-only translation (0 Google calls), and persistent 本次新增', async () => {
    const dir = makeTempDir('wb-modE-3cycle-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('soak-e1@example.com');
    const MASTER_ID = 'MASTER_E1';
    const masterCells = new Map<string, { formatted: string; formula: string }>();
    const subSheets = new Map<
      string,
      { gid: number; title: string; rows: string[][]; formulas: Map<string, string> }
    >();
    const setMaster = (r: number, c: number, v: string) =>
      masterCells.set(`${r}:${c}`, { formatted: v, formula: '' });

    const pageDefs = [
      {
        row: 50,
        platform: 'facebook' as const,
        name: 'Saya E1',
        ownerId: '100050',
        url: 'https://www.facebook.com/profile.php?id=100050',
        linked: false,
        subId: '',
        gid: 0,
      },
      {
        row: 51,
        platform: 'facebook' as const,
        name: 'Page 51',
        ownerId: '100051',
        url: 'https://www.facebook.com/profile.php?id=100051',
        linked: true,
        subId: 'SUB_E1_51',
        gid: 101,
      },
      {
        row: 52,
        platform: 'facebook' as const,
        name: 'Page 52',
        ownerId: '100052',
        url: 'https://www.facebook.com/profile.php?id=100052',
        linked: true,
        subId: 'SUB_E1_52',
        gid: 102,
      },
      {
        row: 53,
        platform: 'facebook' as const,
        name: 'Page 53',
        ownerId: '100053',
        url: 'https://www.facebook.com/profile.php?id=100053',
        linked: true,
        subId: 'SUB_E1_53',
        gid: 103,
      },
      {
        row: 54,
        platform: 'facebook' as const,
        name: 'Page 54',
        ownerId: '100054',
        url: 'https://www.facebook.com/profile.php?id=100054',
        linked: true,
        subId: 'SUB_E1_54',
        gid: 104,
      },
      {
        row: 55,
        platform: 'facebook' as const,
        name: 'Susanna Min',
        ownerId: '100055',
        url: 'https://www.facebook.com/profile.php?id=100055',
        linked: true,
        subId: 'SUB_E1_55',
        gid: 105,
      },
      {
        row: 56,
        platform: 'instagram' as const,
        name: 'Susanna Min',
        ownerId: 'ig_100056',
        url: 'https://www.instagram.com/susannamin_e1/',
        linked: false,
        subId: '',
        gid: 0,
      },
    ];

    ['平台', '专页名', '专页链接', '子表链接', '最后导出贴文日期', '贴文数量'].forEach((h, i) =>
      setMaster(1, i, h),
    );
    const allowedSubSheets: Array<{ spreadsheetId: string; sheetGid: number; label: string }> = [];
    for (const p of pageDefs) {
      setMaster(p.row, 0, p.platform);
      setMaster(p.row, 1, p.name);
      setMaster(p.row, 2, p.url);
      if (p.linked) {
        setMaster(p.row, 3, `https://docs.google.com/spreadsheets/d/${p.subId}/edit#gid=${p.gid}`);
        setMaster(p.row, 4, '2026-12-20');
        setMaster(p.row, 5, '0');
        subSheets.set(p.subId, { gid: p.gid, title: '贴文库', rows: [], formulas: new Map() });
        allowedSubSheets.push({ spreadsheetId: p.subId, sheetGid: p.gid, label: p.name });
      } else {
        setMaster(p.row, 3, '');
        setMaster(p.row, 4, '');
        setMaster(p.row, 5, '');
      }
    }

    let createCalls = 0;
    let appendCalls = 0;
    let masterWriteCalls = 0;
    let aiTranslateCalls = 0;
    let googleTranslateCalls = 0;
    let dropMasterCountOnce = true;
    let virtualNowMs = Date.parse('2026-12-22T09:00:00.000Z');
    let dayBatchIndex = 1;

    const colToIdx = (col: string): number => {
      let idx = 0;
      for (const ch of col) idx = idx * 26 + (ch.charCodeAt(0) - 64);
      return idx - 1;
    };

    const facade: PluginGoogleSheetsFacade = {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'soak-e1@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw) => /\/d\/([a-zA-Z0-9_-]+)/.exec(raw)?.[1] ?? raw,
      getSpreadsheetMeta: async (id) => {
        if (id === MASTER_ID) {
          return {
            spreadsheetId: MASTER_ID,
            title: 'Master E1',
            sheets: [{ sheetId: 0, title: '目录', rowCount: 200, columnCount: 10 }],
          };
        }
        const sub = subSheets.get(id);
        if (!sub) throw Error(`SUB_NOT_FOUND:${id}`);
        return {
          spreadsheetId: id,
          title: `Sub ${id}`,
          sheets: [
            {
              sheetId: sub.gid,
              title: sub.title,
              rowCount: Math.max(200, sub.rows.length + 50),
              columnCount: SUB_HEADERS.length,
            },
          ],
        };
      },
      readRanges: async (id, ranges, opts) => {
        const majorDim = opts?.majorDimension ?? 'ROWS';
        const isFormula = opts?.renderOption === 'FORMULA';
        return ranges.map((range) => {
          const part = range.includes('!') ? (range.split('!')[1] ?? '') : range;
          if (id === MASTER_ID) {
            const rowOnly = /^(\d+):(\d+)$/.exec(part);
            if (rowOnly) {
              const r1 = Number(rowOnly[1]);
              const r2 = Number(rowOnly[2]);
              const rows: string[][] = [];
              for (let r = r1; r <= r2; r += 1) {
                const rowVals: string[] = [];
                for (let c = 0; c < 6; c += 1) {
                  const cell = masterCells.get(`${r}:${c}`);
                  rowVals.push(
                    isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                  );
                }
                rows.push(rowVals);
              }
              return rows;
            }
            const a1 = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(part);
            const c1 = colToIdx(a1?.[1] ?? 'A');
            const r1 = Number(a1?.[2] ?? '1');
            const c2 = colToIdx(a1?.[3] ?? 'F');
            const r2 = Number(a1?.[4] ?? String(r1));
            if (majorDim === 'COLUMNS') {
              const cols: string[][] = [];
              for (let c = c1; c <= c2; c += 1) {
                const colVals: string[] = [];
                for (let r = r1; r <= r2; r += 1) {
                  const cell = masterCells.get(`${r}:${c}`);
                  colVals.push(
                    isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                  );
                }
                cols.push(colVals);
              }
              return cols;
            }
            const rows: string[][] = [];
            for (let r = r1; r <= r2; r += 1) {
              const rowVals: string[] = [];
              for (let c = c1; c <= c2; c += 1) {
                const cell = masterCells.get(`${r}:${c}`);
                rowVals.push(
                  isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                );
              }
              rows.push(rowVals);
            }
            return rows;
          }
          const sub = subSheets.get(id);
          if (!sub) throw Error(`SUB_NOT_FOUND:${id}`);
          if (part === '1:2') return [SUB_HEADERS.slice(), sub.rows[0] ?? []];
          const a1 = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(part);
          const c1 = colToIdx(a1?.[1] ?? 'A');
          const r1 = Number(a1?.[2] ?? '1');
          const c2 = colToIdx(a1?.[3] ?? 'Q');
          const r2 = a1?.[4] ? Number(a1[4]) : Math.max(r1, sub.rows.length + 1);
          if (majorDim === 'COLUMNS') {
            const cols: string[][] = [];
            for (let c = c1; c <= c2; c += 1) {
              const colVals: string[] = [];
              for (let r = r1; r <= r2; r += 1) {
                if (r === 1) colVals.push(SUB_HEADERS[c] ?? '');
                else colVals.push(sub.rows[r - 2]?.[c] ?? '');
              }
              cols.push(colVals);
            }
            return cols;
          }
          const rows: string[][] = [];
          for (let r = r1; r <= r2; r += 1) {
            const rowVals: string[] = [];
            for (let c = c1; c <= c2; c += 1) {
              if (r === 1) rowVals.push(SUB_HEADERS[c] ?? '');
              else rowVals.push(sub.rows[r - 2]?.[c] ?? '');
            }
            rows.push(rowVals);
          }
          return rows;
        });
      },
      ensureSheetTab: async (id) => ({ sheetId: subSheets.get(id)?.gid ?? 0, created: false }),
      createSpreadsheet: async (input) => {
        createCalls += 1;
        const newId = `CREATED_E1_${createCalls}`;
        const newGid = 500 + createCalls;
        subSheets.set(newId, { gid: newGid, title: '贴文库', rows: [], formulas: new Map() });
        allowedSubSheets.push({ spreadsheetId: newId, sheetGid: newGid, label: input.title });
        return {
          spreadsheetId: newId,
          spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${newId}/edit#gid=${newGid}`,
          title: input.title,
          firstSheetId: newGid,
          firstSheetName: '贴文库',
          copiedFromTemplate: Boolean(input.templateSpreadsheetId),
        };
      },
      appendRows: async (id, _sheet, rows) => {
        appendCalls += 1;
        const sub = subSheets.get(id);
        if (!sub) throw Error(`SUB_NOT_FOUND:${id}`);
        for (const r of rows) sub.rows.push(r.map((c) => c ?? ''));
      },
      batchUpdateCells: async (id, _sheet, updates) => {
        if (id === MASTER_ID) {
          masterWriteCalls += 1;
          for (const u of updates) {
            if (dropMasterCountOnce && u.colIndex === 5) {
              dropMasterCountOnce = false;
              continue;
            }
            setMaster(u.rowNumber, u.colIndex, u.value);
          }
          return;
        }
        const sub = subSheets.get(id);
        if (!sub) throw Error(`SUB_NOT_FOUND:${id}`);
        for (const u of updates) {
          while (sub.rows.length < u.rowNumber - 1)
            sub.rows.push(new Array(SUB_HEADERS.length).fill(''));
          sub.rows[u.rowNumber - 2]![u.colIndex] = u.value;
        }
      },
    };

    const rawHost = {
      googleSheets: facade,
      events: { emit: () => {} },
      capabilities: {
        list: () => [{ id: 'ai-studio-workbench:translate-batch' }],
        invoke: async (capId: string, payload: Record<string, unknown>) => {
          if (capId.startsWith('chrome-ocr-translate:')) {
            googleTranslateCalls += 1;
            throw Error('FORBIDDEN_GOOGLE_TRANSLATE');
          }
          if (capId === 'ai-studio-workbench:translate-batch') {
            aiTranslateCalls += 1;
            const texts = Array.isArray(payload?.texts) ? (payload.texts as string[]) : [];
            return {
              status: 'OK',
              results: texts.map((t) => ({
                sourceText: t,
                status: 'OK',
                translatedText: `【AI译文】${t}`,
              })),
            };
          }
          throw Error(`UNEXPECTED:${capId}`);
        },
      },
      log: () => {},
    } as unknown as PluginHostSdk;

    const openStack = () => {
      const h = openSqlite(dbPath);
      const libStore = new PostLibraryStore(h.db, { dataDir: dir });
      const writeStore = new PostLibraryWriteStore(h.db);
      const groupsStore = new PostLibraryGroupsStore(h.db);
      const groupImportStore = new PostLibraryGroupImportStore(h.db);
      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 's***@example.com',
        masterSpreadsheetId: MASTER_ID,
        masterSheetGid: 0,
        allowedSubSheets: allowedSubSheets.slice(),
        allowAutoCreateSubSheet: true,
        subSheetFolderId: 'FOLDER_E1',
        label: 'E1 3-Cycle',
      });
      const metrics = new LibraryRequestMetricsTracker();
      const syncService = new PostLibrarySyncService(rawHost, libStore, metrics);
      let quotaClockMs = virtualNowMs;
      const quotaScheduler = new AccountSheetsQuotaScheduler({
        now: () => quotaClockMs,
        sleep: async (ms) => {
          quotaClockMs += ms;
        },
      });
      const writeService = new PostLibraryWriteService(
        rawHost,
        libStore,
        writeStore,
        sandbox,
        syncService,
        metrics,
        undefined,
        {
          nowProvider: () => virtualNowMs,
          quotaScheduler,
          fetchCandidates: async ({ page }) => {
            const def = pageDefs.find((d) => d.row === page.sheetRowNumber)!;
            const postNum = `${8800000 + page.sheetRowNumber * 100 + dayBatchIndex}`;
            const ownPost = makePost({
              platform: page.platform,
              postId: postNum,
              postUrl:
                page.platform === 'instagram'
                  ? `https://www.instagram.com/p/e1_${page.sheetRowNumber}_${dayBatchIndex}/`
                  : `https://www.facebook.com/${def.ownerId}/posts/${postNum}`,
              sourceUrl: page.pageUrl,
              authorName: page.pageName,
              authorId: def.ownerId,
              publishedAtIso: new Date(virtualNowMs - 3600_000).toISOString(),
              publishedAtEpochMs: virtualNowMs - 3600_000,
              contentText: `Day ${dayBatchIndex} row ${page.sheetRowNumber} copy`,
              contentTextTranslated: '',
            });
            if (page.sheetRowNumber === 51) {
              // Add 1 external attribution conflict on row 51 every cycle
              return [
                ownPost,
                makePost({
                  postId: `999900${dayBatchIndex}`,
                  postUrl: `https://www.facebook.com/7777777/posts/999900${dayBatchIndex}`,
                  sourceUrl: page.pageUrl,
                  authorId: '7777777',
                  authorName: 'External Stranger',
                  contentText: 'External post must not be written',
                }),
              ];
            }
            return [ownPost];
          },
          enrichPosts: async ({ posts, signal }) => {
            const res = await translateBatchWithRouter({
              host: rawHost,
              texts: posts.map((p) => p.contentText),
              targetLang: 'zh-CN',
              engine: 'ai-studio',
              disallowGoogleFallback: true,
              signal,
              labelPrefix: '正文',
            });
            return posts.map((p, idx) => ({
              ...p,
              contentTextTranslated: res.translations[idx] ?? '',
            }));
          },
        },
      );
      const groupService = new PostLibraryGroupImportService(
        rawHost,
        libStore,
        writeStore,
        groupsStore,
        groupImportStore,
        sandbox,
        writeService,
        {
          nowProvider: () => virtualNowMs,
          timeZoneProvider: () => 'UTC',
        },
      );
      return { h, libStore, writeStore, groupsStore, groupImportStore, writeService, groupService };
    };

    let stack = openStack();
    try {
      const columnMapping = {
        targetUrlHeader: '专页链接',
        targetNameHeader: '专页名',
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
      const directory = stack.libStore.upsertDirectory({
        accountScope: scope,
        name: 'E1目录',
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${MASTER_ID}/edit#gid=0`,
        spreadsheetId: MASTER_ID,
        sheetGid: 0,
        sheetName: '目录',
        columnMapping,
      });
      stack.libStore.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: MASTER_ID,
        sheetGid: 0,
        sheetName: '目录',
        columnMapping,
        syncedAtMs: virtualNowMs,
        pages: pageDefs.map((p) => ({
          sheetRowNumber: p.row,
          platform: p.platform,
          pageName: p.name,
          pageNameZh: '',
          pageUrl: p.url,
          canonicalPageKey: `${p.platform}:${p.url.replace(/^https?:\/\/(www\.)?/, '')}`,
          avatarUrl: '',
          followersRaw: '',
          followersCount: null,
          faction: '',
          pageType: '',
          subSheetUrl: p.linked
            ? `https://docs.google.com/spreadsheets/d/${p.subId}/edit#gid=${p.gid}`
            : '',
          subSheetSpreadsheetId: p.linked ? p.subId : '',
          subSheetGid: p.linked ? p.gid : null,
          subSheetTitle: p.linked ? '贴文库' : '',
          subBindingSignature: p.linked ? `${p.subId}:gid=${p.gid}` : '',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: p.linked ? '2026-12-20' : '',
          masterPostCount: p.linked ? 0 : null,
          masterPostCountRaw: p.linked ? '0' : '',
          reviewNotes: '',
        })),
      });
      const pages = stack.libStore.listPages({ accountScope: scope, directoryId: directory.id });
      const watchGroup = stack.groupsStore.createGroup({
        libraryStore: stack.libStore,
        accountScope: scope,
        directoryId: directory.id,
        name: '每天看',
        recentDays: 7,
        maxCount: 20,
        pageIds: pages.map((p) => p.id),
        nowMs: virtualNowMs,
      });

      // === Cycle 1: 7 pages (5 linked + 2 unlinked incl. cross-platform same-name Susanna Min) + drop-count fault + Disk Restart #1 ===
      const p1 = await stack.groupService.previewGroupImport({
        accountScope: scope,
        directoryId: directory.id,
        mode: 'group_all',
        groupId: watchGroup.id,
        recentDays: 7,
        maxCount: 20,
        translateWithAiOnly: true,
        autoCreateUnlinked: true,
      });
      expect(p1.members.length).toBe(7);
      expect(p1.members.every((m) => m.status === 'previewed')).toBe(true);
      expect(p1.members.find((m) => m.pageName === 'Saya E1')?.subsheetPlanKind).toBe('create_new');
      expect(
        p1.members.find((m) => m.platform === 'instagram' && m.pageName === 'Susanna Min')
          ?.subsheetPlanKind,
      ).toBe('same_name_disambiguated');

      const started1 = await stack.groupService.confirmGroupImport({
        accountScope: scope,
        jobId: p1.id,
        confirmSandboxTarget: true,
        optionsFingerprint: p1.optionsFingerprint,
        expectedPageIds: p1.members.map((m) => m.pageId),
      });
      const settled1 = await stack.groupService.waitForJobSettled(started1.id);
      // Row 50 had dropMasterCountOnce=true -> MUST land in pending_review (NOT completed!)
      expect(settled1?.status).toBe('pending_review');
      expect(createCalls).toBe(1);

      // Real Disk Restart #1!
      stack.h.close();
      stack = openStack();

      const reconciled1 = await stack.groupService.reconcileGroupJob(scope, started1.id);
      expect(reconciled1.members[0]?.status).toBe('master_pending');
      const resumed1 = await stack.groupService.resumeGroupJob({
        accountScope: scope,
        jobId: started1.id,
        confirmResume: true,
      });
      const done1 = await stack.groupService.waitForJobSettled(resumed1.id);
      // Page 51 had 1 external attribution conflict isolated (own post written & confirmed), so group honestly reports 'partial' while the other 6 pages are 'completed'!
      expect(done1?.status).toBe('partial');
      expect(done1?.members.find((m) => m.pageName === 'Saya E1')?.status).toBe('completed');
      expect(done1?.members.find((m) => m.pageName === 'Page 51')?.status).toBe('conflict');
      expect(done1?.members.find((m) => m.pageName === 'Page 51')?.subsheetStatus).toBe(
        'confirmed',
      );
      expect(done1?.members.filter((m) => m.status === 'completed').length).toBe(6);
      // Only 2 subsheets created total (row 50 + row 56), NEVER recreated row 50 on resume!
      expect(createCalls).toBe(2);
      expect(googleTranslateCalls).toBe(0);
      expect(aiTranslateCalls).toBeGreaterThanOrEqual(7);
      // Row 51 external post MUST NOT have been written to SUB_E1_51
      expect(subSheets.get('SUB_E1_51')?.rows.length).toBe(1);
      // Master row 50 count was cleanly patched to '1'
      expect(masterCells.get('50:5')?.formatted).toBe('1');
      // "查看本次新增" works immediately and has all 7 confirmed posts!
      const added1 = stack.libStore.queryPosts({
        accountScope: scope,
        directoryId: directory.id,
        groupJobId: started1.id,
      });
      expect(added1.total).toBe(7);

      // === Real Disk Restart #2 + Cycle 2 (same day / same candidates -> 0 creates, 0 appends, 0 writes!) ===
      stack.h.close();
      stack = openStack();
      const added1AfterRestart = stack.libStore.queryPosts({
        accountScope: scope,
        directoryId: directory.id,
        groupJobId: started1.id,
      });
      expect(added1AfterRestart.total).toBe(7);

      const createsBefore2 = createCalls;
      const appendsBefore2 = appendCalls;
      const masterWritesBefore2 = masterWriteCalls;
      virtualNowMs += 30 * 60_000;
      const p2 = await stack.groupService.previewGroupImport({
        accountScope: scope,
        directoryId: directory.id,
        mode: 'group_all',
        groupId: watchGroup.id,
        recentDays: 7,
        maxCount: 20,
        translateWithAiOnly: true,
        autoCreateUnlinked: true,
      });
      // Every page already has its Day 1 post (incl. bare numeric -> #ID match!) -> 0 planned appends
      expect(p2.members.every((m) => m.plannedAppendCount === 0)).toBe(true);
      const confirmable2 = p2.members
        .filter((m) => m.status === 'previewed' && m.previewBatchId)
        .map((m) => m.pageId);
      if (confirmable2.length > 0) {
        const s2 = await stack.groupService.confirmGroupImport({
          accountScope: scope,
          jobId: p2.id,
          confirmSandboxTarget: true,
          optionsFingerprint: p2.optionsFingerprint,
          expectedPageIds: confirmable2,
        });
        await stack.groupService.waitForJobSettled(s2.id);
      }
      expect(createCalls).toBe(createsBefore2);
      expect(appendCalls).toBe(appendsBefore2);
      expect(masterWriteCalls).toBe(masterWritesBefore2);

      // === Cycle 3: Cross-day midnight rollover (+24h) + exact 7-post delta ===
      virtualNowMs += 24 * 3600_000;
      dayBatchIndex = 2;
      const p3 = await stack.groupService.previewGroupImport({
        accountScope: scope,
        directoryId: directory.id,
        mode: 'group_unchecked',
        groupId: watchGroup.id,
        recentDays: 7,
        maxCount: 20,
        translateWithAiOnly: true,
        autoCreateUnlinked: true,
      });
      // All 7 pages became unchecked on the new calendar day!
      expect(p3.members.length).toBe(7);
      expect(p3.members.every((m) => m.plannedAppendCount === 1)).toBe(true);
      const s3 = await stack.groupService.confirmGroupImport({
        accountScope: scope,
        jobId: p3.id,
        confirmSandboxTarget: true,
        optionsFingerprint: p3.optionsFingerprint,
        expectedPageIds: p3.members.map((m) => m.pageId),
      });
      const done3 = await stack.groupService.waitForJobSettled(s3.id);
      expect(done3?.status).toBe('partial');
      expect(done3?.members.filter((m) => m.status === 'completed').length).toBe(6);
      expect(done3?.members.find((m) => m.pageName === 'Page 51')?.status).toBe('conflict');
      expect(createCalls).toBe(2); // still 2!
      expect(masterCells.get('50:5')?.formatted).toBe('2');
      expect(masterCells.get('51:5')?.formatted).toBe('2');
      expect(subSheets.get('SUB_E1_51')?.rows.length).toBe(2);
      expect(googleTranslateCalls).toBe(0);
      const added3 = stack.libStore.queryPosts({
        accountScope: scope,
        directoryId: directory.id,
        groupJobId: s3.id,
      });
      expect(added3.total).toBe(7);
    } finally {
      try {
        stack.h.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
