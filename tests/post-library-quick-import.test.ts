import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UnifiedPostRecordSchema,
  type PluginHostSdk,
  type PluginHttpHandler,
  type PluginSqliteDatabase,
  type PostPlatform,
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
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import { PostLibraryGroupsStore } from '../plugins/post-exporter/server/library-groups-store.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import {
  PostLibraryGroupImportService,
  type GroupImportServiceHooks,
} from '../plugins/post-exporter/server/library-group-import-service.js';
import {
  Stage2ASandboxGuard,
  STAGE2A_SANDBOX_CONFIG_FILENAME,
} from '../plugins/post-exporter/server/library-write-sandbox.js';
import { PostLibraryWriteService } from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import {
  buildQuickImportUpdateOptions,
  formatLocalCalendarYmd,
  type QuickImportJobRecord,
  type WatchGroupRecord,
} from '../plugins/post-exporter/shared/library-quick-import-shared.js';
import { buildKnownPostIdsForIncrementalCrawl } from '../plugins/post-exporter/server/library-write-enrich-bridge.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';

interface FixturePageSpec {
  readonly key: string;
  readonly platform: 'YouTube' | 'Facebook' | 'Instagram' | 'TikTok';
  readonly name: string;
  readonly subFile: string;
  readonly gid: number;
  readonly lastSuccessfulCheck: string;
  readonly existing: readonly string[];
  readonly candidates: readonly string[];
  readonly expected: readonly string[];
}

interface FixtureSpec {
  readonly clock: string;
  readonly timeZone: string;
  readonly account: string;
  readonly directory: string;
  readonly master: { readonly file: string; readonly gid: number };
  readonly group: { readonly name: string; readonly members: readonly string[] };
  readonly pages: readonly FixturePageSpec[];
  readonly expect: {
    readonly selected: readonly string[];
    readonly candidateFetches: Readonly<Record<string, number>>;
    readonly resultPairs: ReadonlyArray<readonly [string, string]>;
    readonly unchangedContent: readonly string[];
    readonly subsheetAppends: number;
    readonly subsheetCellOverwrites: number;
    readonly automaticEnrichCalls: number;
    readonly secondManualRunNewPosts: number;
  };
}

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  'tests',
  'fixtures',
  'post-library-quick-import-sample.json',
);
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureSpec;

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-qi-'));
  tempDirs.push(dir);
  return dir;
}

function openDiskSqlite(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  openDbs.push(raw);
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

function normalizePlatform(raw: FixturePageSpec['platform']): PostPlatform {
  return raw.toLowerCase() as PostPlatform;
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
    for (let r = r1; r <= r2; r += 1) rows.push([...(matrix[r - 1] ?? [])]);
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

const MASTER_HEADERS = ['平台', '专页名称', '专页链接', '子表链接', '最后导出日期', '贴文数量'];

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

interface MockSheetTable {
  spreadsheetId: string;
  sheetId: number;
  title: string;
  formattedRows: string[][];
  formulaRows: string[][];
}

interface TestRigFaults {
  authorizedEmail: string;
  failMasterWritesWith?: string | null;
  dropAppendForSpreadsheetIds?: Set<string>;
  onAfterAppend?: (spreadsheetId: string) => void;
  beforeReadSubsheet?: (spreadsheetId: string) => Promise<void> | void;
}

function buildPostUrl(platform: PostPlatform, key: string, postId: string): string {
  const clean = postId.replace(/^#/, '');
  return `https://mock.${platform}.invalid/${key}/posts/${clean}`;
}

function makeExistingSubRow(platform: PostPlatform, key: string, postId: string): string[] {
  return [
    postId,
    buildPostUrl(platform, key, postId),
    '2026-12-13',
    'video',
    '100',
    '10',
    '1000',
    `ORIG_BODY_${key}_${postId}`,
    `ORIG_ZH_${key}_${postId}`,
    '',
    '',
  ];
}

function makeCandidatePost(
  platform: PostPlatform,
  key: string,
  postId: string,
  publishedIso: string,
  likes = 220,
): UnifiedPostRecord {
  const pubMs = Date.parse(publishedIso);
  return UnifiedPostRecordSchema.parse({
    platform,
    postId,
    postUrl: buildPostUrl(platform, key, postId),
    publishedAtIso: publishedIso,
    publishedAtEpochMs: Number.isFinite(pubMs) ? pubMs : Date.parse('2026-12-15T09:00:00+08:00'),
    postType: '视频',
    originType: '原创贴',
    editedStatus: '未改贴',
    sourceType: 'profile',
    likesCount: likes,
    commentsCount: 15,
    sharesCount: 0,
    viewsCount: 2500,
    contentText: `NEW_BODY_${key}_${postId}`,
    contentTextTranslated: `NEW_ZH_${key}_${postId}`,
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    authorName: key,
    sourceUrl: `https://mock.${platform}.invalid/${key}`,
    capturedAtMs: Date.parse('2026-12-15T10:00:00+08:00'),
  });
}

function createQuickImportHarness(opts?: {
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly enableSandbox?: boolean;
  readonly clockMs?: number;
  readonly timeZone?: string;
  readonly pageMutations?: (pages: FixturePageSpec[]) => FixturePageSpec[];
  readonly candidateOverrides?: Readonly<Record<string, readonly UnifiedPostRecord[]>>;
  readonly groupHooks?: Partial<GroupImportServiceHooks>;
  readonly quotaScheduler?: AccountSheetsQuotaScheduler;
  readonly existingSheets?: Map<string, MockSheetTable>;
  readonly existingMeta?: Map<
    string,
    {
      spreadsheetId: string;
      title: string;
      sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
    }
  >;
  readonly existingWriteLog?: Array<{
    readonly op: 'batchUpdateCells' | 'appendRows' | 'createSheetTab';
    readonly spreadsheetId: string;
    readonly sheetName: string;
    readonly count: number;
  }>;
  readonly skipInitialSync?: boolean;
}) {
  const dataDir = opts?.dataDir ?? makeTempDir();
  const dbPath = opts?.dbPath ?? path.join(dataDir, 'plugin.sqlite');
  let clockMs = opts?.clockMs ?? Date.parse(FIXTURE.clock);
  const timeZone = opts?.timeZone ?? FIXTURE.timeZone;

  const pagesSpec: FixturePageSpec[] = opts?.pageMutations
    ? opts.pageMutations(FIXTURE.pages.map((p) => ({ ...p })))
    : FIXTURE.pages.map((p) => ({ ...p }));

  const sheetsByKey = opts?.existingSheets ?? new Map<string, MockSheetTable>();
  const metaBySpreadsheet =
    opts?.existingMeta ??
    new Map<
      string,
      {
        spreadsheetId: string;
        title: string;
        sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
      }
    >();

  const registerSheet = (s: MockSheetTable): void => {
    sheetsByKey.set(`${s.spreadsheetId}:${s.title}`, s);
    const existing = metaBySpreadsheet.get(s.spreadsheetId) ?? {
      spreadsheetId: s.spreadsheetId,
      title: `Sheet ${s.spreadsheetId}`,
      sheets: [],
    };
    if (!existing.sheets.some((sh) => sh.sheetId === s.sheetId)) {
      existing.sheets.push({
        sheetId: s.sheetId,
        title: s.title,
        rowCount: 1000,
        columnCount: 26,
      });
    }
    metaBySpreadsheet.set(s.spreadsheetId, existing);
  };

  if (!opts?.existingSheets) {
    const masterRows: string[][] = [MASTER_HEADERS];
    for (const p of pagesSpec) {
      const plat = normalizePlatform(p.platform);
      const subUrl = p.subFile
        ? `https://docs.google.com/spreadsheets/d/${p.subFile}/edit#gid=${p.gid}`
        : '';
      masterRows.push([
        plat,
        p.name,
        `https://mock.${plat}.invalid/${p.key}`,
        subUrl,
        '2026-12-13',
        String(p.existing.length),
      ]);
      if (p.subFile) {
        const subRows = [
          SUBSHEET_HEADERS,
          ...p.existing.map((pid) => makeExistingSubRow(plat, p.key, pid)),
        ];
        registerSheet({
          spreadsheetId: p.subFile,
          sheetId: p.gid,
          title: '贴文库',
          formattedRows: subRows.map((r) => [...r]),
          formulaRows: subRows.map((r) => [...r]),
        });
      }
    }
    registerSheet({
      spreadsheetId: FIXTURE.master.file,
      sheetId: FIXTURE.master.gid,
      title: '目录',
      formattedRows: masterRows.map((r) => [...r]),
      formulaRows: masterRows.map((r) => [...r]),
    });
  }

  const writeLog = opts?.existingWriteLog ?? [];
  const readLog: Array<{ readonly op: string; readonly spreadsheetId: string }> = [];
  const faults: TestRigFaults = {
    authorizedEmail: FIXTURE.account,
    failMasterWritesWith: null,
    dropAppendForSpreadsheetIds: new Set<string>(),
  };

  const getSheet = (spreadsheetId: string, sheetName: string): MockSheetTable => {
    const clean = sheetName.replace(/^'|'$/g, '').replace(/''/g, "'");
    const hit = sheetsByKey.get(`${spreadsheetId}:${clean}`);
    if (!hit) throw Error(`UNKNOWN_SHEET:${spreadsheetId}:${clean}`);
    return hit;
  };

  const routes = new Map<string, PluginHttpHandler>();
  const ac = new AbortController();
  const db = openDiskSqlite(dbPath);

  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir,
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
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: faults.authorizedEmail,
        lastError: null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (spreadsheetId: string) => {
        readLog.push({ op: 'getSpreadsheetMeta', spreadsheetId });
        const meta = metaBySpreadsheet.get(spreadsheetId);
        if (!meta) throw Error(`UNKNOWN_SPREADSHEET:${spreadsheetId}`);
        return meta;
      },
      readSheetValues: async (spreadsheetId: string, sheetName: string) => {
        if (faults.beforeReadSubsheet) await faults.beforeReadSubsheet(spreadsheetId);
        readLog.push({ op: 'readSheetValues', spreadsheetId });
        const s = getSheet(spreadsheetId, sheetName);
        return {
          formattedRows: s.formattedRows.map((r) => [...r]),
          formulaRows: s.formulaRows.map((r) => [...r]),
        };
      },
      readHeaderRow: async (spreadsheetId: string, sheetName: string) => {
        readLog.push({ op: 'readHeaderRow', spreadsheetId });
        const s = getSheet(spreadsheetId, sheetName);
        return [...(s.formattedRows[0] ?? [])];
      },
      readRanges: async (spreadsheetId, ranges, rOpts) => {
        if (faults.beforeReadSubsheet) await faults.beforeReadSubsheet(spreadsheetId);
        readLog.push({ op: 'readRanges', spreadsheetId });
        const major = rOpts?.majorDimension ?? 'ROWS';
        const isFormula = rOpts?.renderOption === 'FORMULA';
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
        if (spreadsheetId === FIXTURE.master.file && faults.failMasterWritesWith) {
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
      appendRows: async (spreadsheetId, sheetName, rows) => {
        writeLog.push({ op: 'appendRows', spreadsheetId, sheetName, count: rows.length });
        const s = getSheet(spreadsheetId, sheetName);
        for (const row of rows) {
          const clean = row.map((v) => v ?? '');
          s.formattedRows.push([...clean]);
          s.formulaRows.push([...clean]);
        }
        faults.onAfterAppend?.(spreadsheetId);
        if (faults.dropAppendForSpreadsheetIds?.has(spreadsheetId)) {
          throw Error('ECONNRESET: socket hang up after remote append succeeded');
        }
      },
      ensureSheetTab: async () => ({ sheetId: 999, created: false }),
    },
    http: {
      registerRoute: (method, routePath, handler) => {
        routes.set(`${method.toUpperCase()} ${routePath}`, handler);
      },
    },
    capabilities: { register: () => {}, invoke: async () => null, list: () => [] },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    execution: { setParticipant: () => {} },
    events: { emit: () => {} },
    log: () => {},
  };

  const accountScope = computeAccountScopeHash(FIXTURE.account);
  const subAllowlist = [
    ...new Map(
      pagesSpec
        .filter((p) => p.subFile)
        .map((p) => [`${p.subFile}::${p.gid}`, { spreadsheetId: p.subFile, sheetGid: p.gid }]),
    ).values(),
  ];

  if (opts?.enableSandbox !== false) {
    writeFileSync(
      path.join(dataDir, STAGE2A_SANDBOX_CONFIG_FILENAME),
      JSON.stringify({
        version: 1,
        enabled: true,
        allowedAccountScope: accountScope,
        allowedAccountEmailMasked: 'te***@example.invalid',
        masterSpreadsheetId: FIXTURE.master.file,
        masterSheetGid: FIXTURE.master.gid,
        allowedSubSheets: subAllowlist,
        label: '离线测试副本',
      }),
    );
  }

  const legacyStore = new PostExporterStore(db);
  const libraryStore = new PostLibraryStore(db, { dataDir });
  const writeStore = new PostLibraryWriteStore(db);
  const groupsStore = new PostLibraryGroupsStore(db);
  const groupImportStore = new PostLibraryGroupImportStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
  const thumbProxy = new LibraryThumbProxy(dataDir, metrics);
  const sandbox = new Stage2ASandboxGuard(dataDir);

  const candidateFetches: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  let enrichCalls = 0;
  let fetchGate: (() => Promise<void>) | null = null;
  const pageKeyByUrl = new Map(
    pagesSpec.map((p) => [`https://mock.${normalizePlatform(p.platform)}.invalid/${p.key}`, p.key]),
  );
  const specByKey = new Map(pagesSpec.map((p) => [p.key, p]));

  const writeService = new PostLibraryWriteService(
    host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    {
      nowProvider: () => clockMs,
      todayYmdProvider: () => formatLocalCalendarYmd(clockMs, timeZone),
      quotaScheduler:
        opts?.quotaScheduler ??
        new AccountSheetsQuotaScheduler({
          windowMs: 50,
          readSoftLimit: 200,
          writeSoftLimit: 200,
        }),
      fetchCandidates: async ({ page, signal }) => {
        if (signal.aborted) throw Error('PREVIEW_ABORTED: aborted');
        if (fetchGate) await fetchGate();
        if (signal.aborted) throw Error('PREVIEW_ABORTED: aborted');
        const key = pageKeyByUrl.get(page.pageUrl) ?? page.pageName;
        candidateFetches[key] = (candidateFetches[key] ?? 0) + 1;
        const override = opts?.candidateOverrides?.[key];
        if (override) return override;
        const spec = specByKey.get(key);
        if (!spec) return [];
        const plat = normalizePlatform(spec.platform);
        return spec.candidates.map((cid, idx) =>
          makeCandidatePost(plat, key, cid, `2026-12-15T0${idx}:00:00+08:00`, 300 + idx * 50),
        );
      },
      enrichPosts: async ({ posts }) => {
        enrichCalls += 1;
        return posts;
      },
    },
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
      nowProvider: () => clockMs,
      timeZoneProvider: () => timeZone,
      ...opts?.groupHooks,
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
    groupsStore,
    groupImportStore,
    groupImportService,
    nowProvider: () => clockMs,
    timeZoneProvider: () => timeZone,
  });

  const callRoute = async (
    method: 'GET' | 'POST',
    routePath: string,
    optsCall?: { readonly query?: Record<string, string>; readonly body?: unknown },
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
    const handler = routes.get(`${method} ${routePath}`);
    if (!handler) throw Error(`ROUTE_NOT_REGISTERED: ${method} ${routePath}`);
    const raw = await handler({
      method,
      path: routePath,
      query: optsCall?.query ?? {},
      body: optsCall?.body,
    });
    if (
      raw &&
      typeof raw === 'object' &&
      'status' in raw &&
      'body' in raw &&
      typeof (raw as { status: unknown }).status === 'number'
    ) {
      return raw as { status: number; body: Record<string, unknown> };
    }
    return { status: 200, body: raw as Record<string, unknown> };
  };

  const seedDirectoryAndWatchGroup = async () => {
    const connected = await syncService.connectAndOptionallySyncDirectory({
      accountScope,
      spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${FIXTURE.master.file}/edit#gid=${FIXTURE.master.gid}`,
      sheetName: '目录',
      name: FIXTURE.directory,
      syncNow: true,
    });
    const dirId = connected.id;
    const pages = libraryStore.listPages({ accountScope, directoryId: dirId });
    const pageByKey = new Map<string, (typeof pages)[number]>();
    for (const p of pages) {
      const k = pageKeyByUrl.get(p.pageUrl);
      if (k) pageByKey.set(k, p);
      if (p.subSheetSpreadsheetId && p.subSheetGid !== null) {
        await syncService.syncPageSubSheet(accountScope, p.id);
      }
    }

    // Seed initial check history from fixture (A/B/D/E yesterday, C today 08:41 +08!)
    for (const spec of pagesSpec) {
      const pg = pageByKey.get(spec.key);
      if (!pg) continue;
      groupsStore.recordPageCheckHistory({
        accountScope,
        directoryId: dirId,
        pageId: pg.id,
        subBindingSignature: pg.subBindingSignature,
        bindingGeneration: pg.bindingGeneration,
        checkedAtMs: Date.parse(spec.lastSuccessfulCheck),
        timeZone,
        coverageStatus: 'complete',
        checkedRecentDays: 7,
        checkedMaxCount: 30,
        addedCount: 0,
        candidateCount: spec.existing.length,
        truncated: false,
      });
    }

    const memberIds = FIXTURE.group.members
      .map((k) => pageByKey.get(k)?.id)
      .filter((v): v is string => Boolean(v));
    const groupRes = await callRoute('POST', '/library/groups', {
      body: {
        directoryId: dirId,
        name: FIXTURE.group.name,
        pageIds: memberIds,
        recentDays: 7,
        maxCount: 30,
      },
    });
    const group = groupRes.body.group as WatchGroupRecord;
    return { dirId, pageByKey, group };
  };

  return {
    dataDir,
    dbPath,
    accountScope,
    db,
    libraryStore,
    writeStore,
    groupsStore,
    groupImportStore,
    syncService,
    sandbox,
    writeService,
    groupImportService,
    metrics,
    sheetsByKey,
    metaBySpreadsheet,
    writeLog,
    readLog,
    faults,
    candidateFetches,
    getEnrichCalls: () => enrichCalls,
    setClockMs: (ms: number) => {
      clockMs = ms;
    },
    getClockMs: () => clockMs,
    setFetchGate: (gate: (() => Promise<void>) | null) => {
      fetchGate = gate;
    },
    callRoute,
    seedDirectoryAndWatchGroup,
  };
}

describe('导新一期 · 专页目录与常导组 D01-D13 正式工程回归', () => {
  it('D01: sandbox disabled blocks preview/confirm/resume at server with 0 fetches and 0 writes', async () => {
    const rig = createQuickImportHarness({ enableSandbox: false });
    const { dirId, group } = await rig.seedDirectoryAndWatchGroup();
    const writesBefore = rig.writeLog.length;

    const previewRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    expect(previewRes.status).toBe(403);
    expect(previewRes.body.code).toBe('SANDBOX_DISABLED');

    const confirmRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: 'qimp_nonexistent', confirmSandboxTarget: true },
    });
    expect(confirmRes.status).toBe(403);
    expect(confirmRes.body.code).toBe('SANDBOX_DISABLED');

    const resumeRes = await rig.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: 'qimp_nonexistent', confirmResume: true },
    });
    expect(resumeRes.status).toBe(403);
    expect(resumeRes.body.code).toBe('SANDBOX_DISABLED');

    expect(rig.writeLog.length).toBe(writesBefore);
    expect(Object.values(rig.candidateFetches).reduce((a, b) => a + b, 0)).toBe(0);
    expect(rig.getEnrichCalls()).toBe(0);
  });

  it('D02: watch group CRUD, overlap, disk reopen persistence, scope isolation, and delete safety', async () => {
    const rig = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pageA = pageByKey.get('A');
    const pageB = pageByKey.get('B');
    expect(pageA && pageB).toBeTruthy();
    if (!pageA || !pageB) return;

    // Create overlapping second group + follow + bookmark to verify delete safety
    const g2Res = await rig.callRoute('POST', '/library/groups', {
      body: {
        directoryId: dirId,
        name: '重点复盘',
        pageIds: [pageB.id, pageA.id, pageA.id], // duplicate pageA deduplicated
        recentDays: 14,
        maxCount: 45,
      },
    });
    expect(g2Res.status).toBe(200);
    const g2 = g2Res.body.group as WatchGroupRecord;
    expect(g2.members.map((m) => m.pageId)).toEqual([pageB.id, pageA.id]);
    expect(g2.recentDays).toBe(14);
    expect(g2.maxCount).toBe(45);

    // Rename & reorder
    const updRes = await rig.callRoute('POST', '/library/groups/update', {
      body: {
        directoryId: dirId,
        groupId: g2.id,
        name: '重点复盘-改名',
        pageIds: [pageA.id, pageB.id],
      },
    });
    expect(updRes.status).toBe(200);
    const g2Updated = updRes.body.group as WatchGroupRecord;
    expect(g2Updated.name).toBe('重点复盘-改名');
    expect(g2Updated.members.map((m) => m.pageId)).toEqual([pageA.id, pageB.id]);

    // Bookmark a post on pageA before deleting group
    const postsBefore = rig.libraryStore.queryPosts({
      accountScope: rig.accountScope,
      directoryId: dirId,
      pageId: pageA.id,
    });
    const firstPost = postsBefore.posts[0];
    expect(firstPost).toBeTruthy();
    if (firstPost) {
      rig.libraryStore.setBookmarkDetailed({
        accountScope: rig.accountScope,
        directoryId: dirId,
        postRowId: firstPost.id,
        bookmarked: true,
      });
    }

    // Reopen real disk SQLite database
    rig.db.close();
    const rig2 = createQuickImportHarness({
      dataDir: rig.dataDir,
      dbPath: rig.dbPath,
      existingSheets: rig.sheetsByKey,
      existingMeta: rig.metaBySpreadsheet,
      skipInitialSync: true,
    });
    const listed = await rig2.callRoute('GET', '/library/groups', {
      query: { directoryId: dirId },
    });
    expect(listed.status).toBe(200);
    const groupsAfterReopen = listed.body.groups as WatchGroupRecord[];
    expect(groupsAfterReopen.length).toBe(2);
    expect(groupsAfterReopen.some((g) => g.id === group.id && g.name === '每天看')).toBe(true);
    expect(
      groupsAfterReopen.some(
        (g) => g.id === g2.id && g.name === '重点复盘-改名' && g.recentDays === 14,
      ),
    ).toBe(true);

    // Account isolation: another account sees 0 groups
    const otherGroups = rig2.groupsStore.listGroups({
      libraryStore: rig2.libraryStore,
      accountScope: computeAccountScopeHash('other@example.invalid'),
      directoryId: dirId,
    });
    expect(otherGroups.length).toBe(0);

    // Delete g2 -> pages, posts, bookmarks, and group 1 remain untouched
    const delRes = await rig2.callRoute('POST', '/library/groups/delete', {
      body: { directoryId: dirId, groupId: g2.id },
    });
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);
    expect(rig2.libraryStore.getPage(rig2.accountScope, pageA.id)).toBeTruthy();
    const postsAfterDel = rig2.libraryStore.queryPosts({
      accountScope: rig2.accountScope,
      directoryId: dirId,
      pageId: pageA.id,
    });
    expect(postsAfterDel.posts[0]?.bookmarked).toBe(true);
  });

  it('D04: deduplicates duplicate pageIds, blocks subsheet collision (same file+gid), unlinked/master-self, keeps distinct files gid=0 executable', async () => {
    const rig = createQuickImportHarness({
      pageMutations: (pages) =>
        pages.map((p) => (p.key === 'B' ? { ...p, subFile: 'mock_children_A', gid: 0 } : p)),
    });
    const { dirId, pageByKey } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    const pD = pageByKey.get('D');
    expect(pA && pB && pD).toBeTruthy();
    if (!pA || !pB || !pD) return;

    // Pass duplicate pD, colliding pA + pB, and an out-of-directory ID
    const previewRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: dirId,
        mode: 'manual_selection',
        pageIds: [pA.id, pB.id, pD.id, pD.id, 'pg_outside_dir'],
      },
    });
    expect(previewRes.status).toBe(200);
    const job = previewRes.body.job as QuickImportJobRecord;
    expect(job.members.length).toBe(4); // duplicate pD collapsed to 1

    const memA = job.members.find((m) => m.pageId === pA.id);
    const memB = job.members.find((m) => m.pageId === pB.id);
    const memD = job.members.find((m) => m.pageId === pD.id);
    const memOut = job.members.find((m) => m.pageId === 'pg_outside_dir');

    expect(memA?.status).toBe('blocked');
    expect(memA?.blockCode).toBe('SUBSHEET_COLLISION');
    expect(memB?.status).toBe('blocked');
    expect(memB?.blockCode).toBe('SUBSHEET_COLLISION');
    expect(memOut?.status).toBe('blocked');
    expect(memOut?.blockCode).toBe('PAGE_OUT_OF_DIRECTORY');
    // Distinct file mock_children_D with gid=0 is NOT blocked by collision!
    expect(memD?.status).toBe('previewed');
    expect(rig.candidateFetches.A).toBe(0);
    expect(rig.candidateFetches.B).toBe(0);
    expect(rig.candidateFetches.D).toBe(1);
  });

  it('D05 + D11 + D12 + D13: fixture 每天看 appends exact 3+2+0=5 pairs, 0 overwrites, 0 enrich, C/E 0 fetches, repeat run 0 new, Taipei midnight rollover, exact metrics', async () => {
    const rig = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    const pC = pageByKey.get('C');
    const pD = pageByKey.get('D');
    const pE = pageByKey.get('E');
    expect(pA && pB && pC && pD && pE).toBeTruthy();
    if (!pA || !pB || !pC || !pD || !pE) return;

    // 1. Preview 每天看 (unchecked today -> A, B, D; C checked today 08:41 -> 0 fetch; E not in group -> 0 fetch)
    const writesBeforePreview = rig.writeLog.length;
    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    expect(prevRes.status).toBe(200);
    const previewJob = prevRes.body.job as QuickImportJobRecord;
    expect(rig.writeLog.length).toBe(writesBeforePreview); // 0 remote writes before confirm!
    expect(previewJob.members.map((m) => m.pageId)).toEqual([pA.id, pB.id, pD.id]);
    expect(previewJob.members.map((m) => m.plannedAppendCount)).toEqual([3, 2, 0]);
    expect(rig.candidateFetches).toEqual(FIXTURE.expect.candidateFetches);
    expect(rig.getEnrichCalls()).toBe(FIXTURE.expect.automaticEnrichCalls);

    // 2. Single confirm -> serial execution
    const confRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: previewJob.id,
        confirmSandboxTarget: true,
        optionsFingerprint: previewJob.optionsFingerprint,
        expectedPageIds: [pA.id, pB.id, pD.id],
      },
    });
    expect(confRes.status).toBe(200);
    const settled = await rig.groupImportService.waitForJobSettled(previewJob.id);
    expect(settled?.status).toBe('completed');
    expect(settled?.summary.confirmedAppendTotal).toBe(FIXTURE.expect.subsheetAppends);
    expect(rig.getEnrichCalls()).toBe(0);
    // Confirm did NOT re-crawl candidates!
    expect(rig.candidateFetches).toEqual(FIXTURE.expect.candidateFetches);

    // Verify 0 subsheet cell overwrites (only appendRows on subsheets, batchUpdateCells only on master!)
    const subsheetCellOverwrites = rig.writeLog.filter(
      (w) => w.op === 'batchUpdateCells' && w.spreadsheetId !== FIXTURE.master.file,
    ).length;
    expect(subsheetCellOverwrites).toBe(FIXTURE.expect.subsheetCellOverwrites);

    // Zero-new Page D must trigger 0 subsheet writes AND 0 master writes (never write check date to master!)
    expect(rig.writeLog.filter((w) => w.spreadsheetId === 'mock_children_D').length).toBe(0);
    expect(rig.writeLog.filter((w) => w.spreadsheetId === FIXTURE.master.file).length).toBe(2);
    expect(settled?.members.find((m) => m.pageId === pD.id)?.masterStatus).toBe('skipped');

    // Verify original rows untouched
    expect(rig.sheetsByKey.get('mock_children_A:贴文库')?.formattedRows[1]?.[7]).toBe(
      'ORIG_BODY_A_#Aold',
    );
    expect(rig.sheetsByKey.get('mock_children_B:贴文库')?.formattedRows[2]?.[7]).toBe(
      'ORIG_BODY_B_#SHARED',
    );
    expect(rig.sheetsByKey.get('mock_children_E:贴文库')?.formattedRows[1]?.[7]).toBe(
      'ORIG_BODY_E_#SHARED',
    );

    // D12: Query source-scoped 本次新增 via formal route -> exact 5 (page, postId) pairs, no B/#SHARED or E/#SHARED leak!
    const newlyRes = await rig.callRoute('GET', '/library/posts', {
      query: { directoryId: dirId, groupJobId: previewJob.id, limit: '60', offset: '0' },
    });
    expect(newlyRes.status).toBe(200);
    const posts = newlyRes.body.posts as Array<{ pageId: string; postId: string }>;
    const idToKey = new Map([
      [pA.id, 'A'],
      [pB.id, 'B'],
      [pC.id, 'C'],
      [pD.id, 'D'],
      [pE.id, 'E'],
    ]);
    const actualPairs = posts.map((p) => `${idToKey.get(p.pageId)}:${p.postId}`).sort();
    const expectedPairs = FIXTURE.expect.resultPairs.map(([k, pid]) => `${k}:${pid}`).sort();
    expect(actualPairs).toEqual(expectedPairs);

    // D11: D recorded successful check today (zero new), so uncheckedTodayCount is now 0!
    const groupsNowRes = await rig.callRoute('GET', '/library/groups', {
      query: { directoryId: dirId },
    });
    const grpNow = (groupsNowRes.body.groups as WatchGroupRecord[]).find((g) => g.id === group.id);
    expect(grpNow?.uncheckedTodayCount).toBe(0);

    // D11: Asia/Taipei local midnight rollover: 2026-12-15T23:55+08 -> still today (0 unchecked);
    // 2026-12-16T00:05+08 (which is still 2026-12-15T16:05Z in UTC!) -> NEW local day -> all 4 unchecked!
    rig.setClockMs(Date.parse('2026-12-15T23:55:00+08:00'));
    const beforeMidnight = await rig.callRoute('GET', '/library/groups', {
      query: { directoryId: dirId },
    });
    expect(
      (beforeMidnight.body.groups as WatchGroupRecord[]).find((g) => g.id === group.id)
        ?.uncheckedTodayCount,
    ).toBe(0);

    // D11: Second manual run (manual_selection A,B,D & group_all) yields 0 new for A, B, D!
    // Also verifies D1.5: an unconfirmed preview plan marks pages as pending_todo (not hidden by "checked today").
    const secondPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_all', groupId: group.id },
    });
    const secondJob = secondPrev.body.job as QuickImportJobRecord;
    expect(secondJob.members.find((m) => m.pageId === pA.id)?.plannedAppendCount).toBe(0);
    expect(secondJob.members.find((m) => m.pageId === pB.id)?.plannedAppendCount).toBe(0);
    expect(secondJob.members.find((m) => m.pageId === pD.id)?.plannedAppendCount).toBe(0);

    const rerunABD = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'manual_selection', pageIds: [pA.id, pB.id, pD.id] },
    });
    const rerunJob = rerunABD.body.job as QuickImportJobRecord;
    expect(rerunJob.summary.plannedAppendTotal).toBe(FIXTURE.expect.secondManualRunNewPosts);

    // Confirming a 0-new manual rerun completes cleanly with 0 remote writes!
    const writesBeforeRerunConfirm = rig.writeLog.length;
    const rerunConfirmRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: rerunJob.id, confirmSandboxTarget: true },
    });
    expect(rerunConfirmRes.status).toBe(200);
    const rerunSettled = await rig.groupImportService.waitForJobSettled(rerunJob.id);
    expect(rerunSettled?.status).toBe('completed');
    expect(rerunSettled?.summary.confirmedAppendTotal).toBe(0);
    expect(rig.writeLog.length).toBe(writesBeforeRerunConfirm);

    // Cancel remaining unconfirmed plan cleanly, then cross Asia/Taipei midnight -> all 4 unchecked!
    await rig.callRoute('POST', '/library/quick-import/stop', { body: { jobId: secondJob.id } });
    rig.setClockMs(Date.parse('2026-12-16T00:05:00+08:00'));
    const afterMidnight = await rig.callRoute('GET', '/library/groups', {
      query: { directoryId: dirId },
    });
    expect(
      (afterMidnight.body.groups as WatchGroupRecord[]).find((g) => g.id === group.id)
        ?.uncheckedTodayCount,
    ).toBe(4);

    // D13: Verify independent per-page and group HTTP metrics recorded
    expect(settled?.summary.metrics.previewReadRequests).toBeGreaterThan(0);
    expect(settled?.summary.metrics.confirmWriteRequests).toBeGreaterThan(0);
    expect(settled?.summary.metrics.candidateFetchCalls).toBe(3);
    expect(settled?.summary.metrics.enrichCalls).toBe(0);
  }, 20_000);

  it('D06: rejects option tamper, rebind+rebind-back (bindingGeneration bump), header drift, manual edit, and stops entire group on account switch', async () => {
    const rig = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    const pD = pageByKey.get('D');
    expect(pA && pB && pD).toBeTruthy();
    if (!pA || !pB || !pD) return;

    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    const job = prevRes.body.job as QuickImportJobRecord;

    // 1. Tampered optionsFingerprint rejected with 409
    const badOpt = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: 'tampered_fingerprint',
      },
    });
    expect(badOpt.status).toBe(409);

    // 2. Rebind B to another sheet and back -> bindingGeneration increments!
    rig.db
      .prepare(`UPDATE library_pages SET binding_generation = binding_generation + 1 WHERE id = ?`)
      .run(pB.id);

    // 3. Mutate header on A's subsheet after preview -> A fails with header drift (0 writes to A!)
    const sheetA = rig.sheetsByKey.get('mock_children_A:贴文库');
    expect(sheetA).toBeTruthy();
    if (sheetA && sheetA.formattedRows[0]) {
      sheetA.formattedRows[0][0] = '被篡改列头';
    }

    const writesBeforeConfirm = rig.writeLog.length;
    const confRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    expect(confRes.status).toBe(200);
    const settled = await rig.groupImportService.waitForJobSettled(job.id);
    const mA = settled?.members.find((m) => m.pageId === pA.id);
    const mB = settled?.members.find((m) => m.pageId === pB.id);
    const mD = settled?.members.find((m) => m.pageId === pD.id);
    expect(mA?.status === 'conflict' || mA?.status === 'failed').toBe(true);
    expect(mB?.status).toBe('conflict');
    expect(mD?.status).toBe('completed'); // Independent page D succeeded!
    // Neither A nor B received any subsheet append!
    const writesA = rig.writeLog
      .slice(writesBeforeConfirm)
      .filter((w) => w.spreadsheetId === 'mock_children_A');
    const writesB = rig.writeLog
      .slice(writesBeforeConfirm)
      .filter((w) => w.spreadsheetId === 'mock_children_B');
    expect(writesA.length).toBe(0);
    expect(writesB.length).toBe(0);

    // 4. Account switch stops entire group before dispatching any page
    const rigAcc = createQuickImportHarness();
    const seededAcc = await rigAcc.seedDirectoryAndWatchGroup();
    const p2 = await rigAcc.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seededAcc.dirId, mode: 'group_unchecked', groupId: seededAcc.group.id },
    });
    const j2 = p2.body.job as QuickImportJobRecord;
    rigAcc.faults.authorizedEmail = 'switched-user@example.invalid';
    const c2 = await rigAcc.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: j2.id, confirmSandboxTarget: true },
    });
    expect(c2.status).toBe(403);
    expect(rigAcc.writeLog.length).toBe(0);
  });

  it('D07: dual-window concurrent confirm yields single executor, rejects replay, and blocks old single-page /library/write/start bypass', async () => {
    const rig = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    expect(pA).toBeTruthy();
    if (!pA) return;

    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    const job = prevRes.body.job as QuickImportJobRecord;
    const memberA = job.members.find((m) => m.pageId === pA.id);
    expect(memberA?.previewBatchId).toBeTruthy();

    // 1. Attempt to bypass group confirm via old single-page /library/write/start -> REJECTED!
    const bypassRes = await rig.callRoute('POST', '/library/write/start', {
      body: {
        pageId: pA.id,
        previewBatchId: memberA?.previewBatchId,
        confirmSandboxTarget: true,
        options: buildQuickImportUpdateOptions(7, 30),
      },
    });
    expect(bypassRes.status).toBeGreaterThanOrEqual(400);
    expect(String(bypassRes.body.error ?? '')).toContain('PREVIEW_GROUP_OWNED');

    // 2. Concurrent dual-window confirm -> exactly ONE succeeds, the second gets 409!
    const [r1, r2] = await Promise.all([
      rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      }),
      rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const settled = await rig.groupImportService.waitForJobSettled(job.id);
    expect(settled?.status).toBe('completed');
    expect(settled?.summary.confirmedAppendTotal).toBe(5);

    // 3. Replay confirm after completion -> 409!
    const replay = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    expect(replay.status).toBe(409);
  });

  it('D08: A finishes then clock advances >30 min -> B and D expire without extending token or re-crawling', async () => {
    const rig = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    const pD = pageByKey.get('D');
    expect(pA && pB && pD).toBeTruthy();
    if (!pA || !pB || !pD) return;

    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    const job = prevRes.body.job as QuickImportJobRecord;
    const fetchesAfterPreview = { ...rig.candidateFetches };

    // Right after A appends, advance clock by 31 minutes!
    rig.faults.onAfterAppend = (spreadsheetId) => {
      if (spreadsheetId === 'mock_children_A') {
        rig.setClockMs(rig.getClockMs() + 31 * 60 * 1000);
      }
    };

    const confRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    expect(confRes.status).toBe(200);
    const settled = await rig.groupImportService.waitForJobSettled(job.id);
    expect(settled?.status).toBe('partial');
    expect(settled?.members.find((m) => m.pageId === pA.id)?.status).toBe('completed');
    expect(settled?.members.find((m) => m.pageId === pB.id)?.status).toBe('expired');
    expect(settled?.members.find((m) => m.pageId === pD.id)?.status).toBe('expired');
    // Zero re-crawls and zero writes to B!
    expect(rig.candidateFetches).toEqual(fetchesAfterPreview);
    expect(rig.writeLog.filter((w) => w.spreadsheetId === 'mock_children_B').length).toBe(0);
  });

  it('D08b: target manually edited during quota wait aborts B safely with 0 mis-writes while A remains untouched', async () => {
    let editedDuringWait = false;
    const tightQuota = new AccountSheetsQuotaScheduler({
      windowMs: 120,
      readSoftLimit: 60,
      writeSoftLimit: 1,
      writeVerifyLimit: 2,
    });
    const rig = createQuickImportHarness({ quotaScheduler: tightQuota });
    const { dirId, pageByKey, group } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    expect(pA && pB).toBeTruthy();
    if (!pA || !pB) return;

    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    const job = prevRes.body.job as QuickImportJobRecord;

    // Right after A appends, mutate B's subsheet content (simulating manual edit while B waits on quota!)
    rig.faults.onAfterAppend = (sid) => {
      if (sid === 'mock_children_A' && !editedDuringWait) {
        editedDuringWait = true;
        const sheetB = rig.sheetsByKey.get('mock_children_B:贴文库');
        if (sheetB && sheetB.formattedRows[1]) {
          sheetB.formattedRows[1][7] = 'MANUAL_EDIT_DURING_QUOTA_WAIT';
          sheetB.formulaRows[1] = [...sheetB.formattedRows[1]];
        }
      }
    };

    const confRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    expect(confRes.status).toBe(200);
    const settled = await rig.groupImportService.waitForJobSettled(job.id);
    expect(settled?.members.find((m) => m.pageId === pA.id)?.status).toBe('completed');
    const memB = settled?.members.find((m) => m.pageId === pB.id);
    expect(memB?.status === 'conflict' || memB?.status === 'failed').toBe(true);
    // B's manual edit preserved and 0 writes to B!
    expect(rig.writeLog.filter((w) => w.spreadsheetId === 'mock_children_B').length).toBe(0);
    expect(rig.sheetsByKey.get('mock_children_B:贴文库')?.formattedRows[1]?.[7]).toBe(
      'MANUAL_EDIT_DURING_QUOTA_WAIT',
    );
  }, 20_000);

  it('D09: stop during preview, pause+resume during execution, and irreversible stop cannot resurrect', async () => {
    // Part 1: Stop during preview
    const rig1 = createQuickImportHarness();
    const seeded1 = await rig1.seedDirectoryAndWatchGroup();
    const releaseBox: { fn: () => void } = { fn: () => {} };
    const enteredBox: { fn: () => void } = { fn: () => {} };
    const firstEntered = new Promise<void>((r) => {
      enteredBox.fn = r;
    });
    rig1.setFetchGate(async () => {
      enteredBox.fn();
      await new Promise<void>((r) => {
        releaseBox.fn = r;
      });
    });

    const previewPromise = rig1.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded1.dirId, mode: 'group_unchecked', groupId: seeded1.group.id },
    });
    await firstEntered;
    const activeJobs = rig1.groupImportStore.listJobs(rig1.accountScope, seeded1.dirId);
    const previewingJobId = activeJobs[0]?.id ?? '';
    expect(previewingJobId).toBeTruthy();

    await rig1.callRoute('POST', '/library/quick-import/stop', {
      body: { jobId: previewingJobId },
    });
    releaseBox.fn();
    const stoppedPreviewRes = await previewPromise;
    expect((stoppedPreviewRes.body.job as QuickImportJobRecord).status).toBe('stopped');
    expect(rig1.writeLog.length).toBe(0);

    // Part 2: Pause mid-execution -> B/D remain queued -> resume completes cleanly
    const rig2 = createQuickImportHarness();
    const seeded2 = await rig2.seedDirectoryAndWatchGroup();
    const p2 = await rig2.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded2.dirId, mode: 'group_unchecked', groupId: seeded2.group.id },
    });
    const j2 = p2.body.job as QuickImportJobRecord;
    let pausedOnce = false;
    rig2.faults.onAfterAppend = (sid) => {
      if (sid === 'mock_children_A' && !pausedOnce) {
        pausedOnce = true;
        rig2.groupImportService.pauseGroupJob(rig2.accountScope, j2.id);
      }
    };
    await rig2.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: j2.id, confirmSandboxTarget: true },
    });
    const pausedJob = await rig2.groupImportService.waitForJobSettled(j2.id);
    expect(pausedJob?.status).toBe('paused');
    expect(rig2.writeLog.filter((w) => w.spreadsheetId === 'mock_children_B').length).toBe(0);

    // Resume completes B and D without redoing A!
    const writesABeforeResume = rig2.writeLog.filter(
      (w) => w.spreadsheetId === 'mock_children_A',
    ).length;
    const resumeRes = await rig2.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: j2.id, confirmResume: true },
    });
    expect(resumeRes.status).toBe(200);
    const completedAfterResume = await rig2.groupImportService.waitForJobSettled(j2.id);
    expect(completedAfterResume?.status).toBe('completed');
    expect(completedAfterResume?.summary.confirmedAppendTotal).toBe(5);
    expect(rig2.writeLog.filter((w) => w.spreadsheetId === 'mock_children_A').length).toBe(
      writesABeforeResume,
    );

    // Part 3: Stopped job is irreversible -> resume strictly rejected!
    const rig3 = createQuickImportHarness();
    const seeded3 = await rig3.seedDirectoryAndWatchGroup();
    const p3 = await rig3.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded3.dirId, mode: 'group_unchecked', groupId: seeded3.group.id },
    });
    const j3 = p3.body.job as QuickImportJobRecord;
    await rig3.callRoute('POST', '/library/quick-import/stop', { body: { jobId: j3.id } });
    const reviveRes = await rig3.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: j3.id, confirmResume: true },
    });
    expect(reviveRes.status).toBe(409);
    expect(String(reviveRes.body.error ?? '')).toContain('STOPPED_IRREVERSIBLE');
  });

  it('D10: crash recovery relinks orphan child batch, B lost-response read-only reconcile does 0 writes, and master-only retry never rewrites subsheet across disk SQLite reopen', async () => {
    const rig1 = createQuickImportHarness();
    const { dirId, pageByKey, group } = await rig1.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    const pD = pageByKey.get('D');
    expect(pA && pB && pD).toBeTruthy();
    if (!pA || !pB || !pD) return;

    const prevRes = await rig1.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: dirId, mode: 'group_unchecked', groupId: group.id },
    });
    const job = prevRes.body.job as QuickImportJobRecord;

    // Drop response on B's append AFTER remote append succeeded!
    rig1.faults.dropAppendForSpreadsheetIds?.add('mock_children_B');
    await rig1.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    const afterDrop = await rig1.groupImportService.waitForJobSettled(job.id);
    expect(afterDrop?.status).toBe('pending_review');
    const mB = afterDrop?.members.find((m) => m.pageId === pB.id);
    expect(mB?.status).toBe('pending_review');
    // D was NOT dispatched because shared master / B is pending_review!
    expect(afterDrop?.members.find((m) => m.pageId === pD.id)?.status).toBe('queued');

    // Simulate crash BEFORE parent member execution_batch_id link was saved (clear member link & set job running!)
    rig1.db
      .prepare(
        `UPDATE library_quick_import_job_members SET execution_batch_id = NULL, status = 'running' WHERE id = ?`,
      )
      .run(mB?.id ?? '');
    rig1.db
      .prepare(`UPDATE library_quick_import_jobs SET status = 'running' WHERE id = ?`)
      .run(job.id);

    // Close and reopen REAL disk SQLite
    rig1.db.close();
    const rig2 = createQuickImportHarness({
      dataDir: rig1.dataDir,
      dbPath: rig1.dbPath,
      existingSheets: rig1.sheetsByKey,
      existingMeta: rig1.metaBySpreadsheet,
      existingWriteLog: rig1.writeLog,
      skipInitialSync: true,
    });

    // Startup recovery relinks child batch via parent_group_job_id WITHOUT auto-writing!
    const writesBeforeRecovery = rig2.writeLog.length;
    rig2.writeStore.recoverInterruptedBatches(rig2.getClockMs());
    const recov = rig2.groupImportStore.recoverInterruptedGroupJobs(
      rig2.writeStore,
      rig2.getClockMs(),
    );
    expect(recov.membersRelinked).toBe(1);
    expect(rig2.writeLog.length).toBe(writesBeforeRecovery);

    // Read-only reconcile -> 0 remote writes! Confirms B's subsheet rows and moves B to master_pending!
    const reconRes = await rig2.callRoute('POST', '/library/quick-import/reconcile', {
      body: { jobId: job.id },
    });
    expect(reconRes.status).toBe(200);
    expect(rig2.writeLog.length).toBe(writesBeforeRecovery);
    const reconJob = reconRes.body.job as QuickImportJobRecord;
    expect(reconJob.members.find((m) => m.pageId === pB.id)?.status).toBe('master_pending');

    // Resume -> retries ONLY master for B (0 subsheet writes to B!) and completes D!
    const subBWritesBeforeResume = rig2.writeLog.filter(
      (w) => w.spreadsheetId === 'mock_children_B',
    ).length;
    const resRes = await rig2.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: job.id, confirmResume: true },
    });
    expect(resRes.status).toBe(200);
    const finalJob = await rig2.groupImportService.waitForJobSettled(job.id);
    expect(finalJob?.status).toBe('completed');
    expect(finalJob?.summary.confirmedAppendTotal).toBe(5);
    expect(rig2.writeLog.filter((w) => w.spreadsheetId === 'mock_children_B').length).toBe(
      subBWritesBeforeResume,
    );
  });

  it('D11 truncation + D12 both-pages-new same-ID double count, 60/61 pagination, and unmatched 待定位', async () => {
    // 61 new posts across A (31 including #SAME_NEW) and B (30 including #SAME_NEW) -> tests 60/61 pagination + double count + cap truncation!
    const aCandidates: UnifiedPostRecord[] = [
      makeCandidatePost('youtube', 'A', '#SAME_NEW', '2026-12-15T09:59:00+08:00', 500),
      ...Array.from({ length: 30 }, (_, i) =>
        makeCandidatePost(
          'youtube',
          'A',
          `#A_PAG_${String(i + 1).padStart(2, '0')}`,
          `2026-12-15T08:${String(i).padStart(2, '0')}:00+08:00`,
          400 - i,
        ),
      ),
    ];
    const bCandidates: UnifiedPostRecord[] = [
      makeCandidatePost('facebook', 'B', '#SAME_NEW', '2026-12-15T09:58:00+08:00', 490),
      ...Array.from({ length: 29 }, (_, i) =>
        makeCandidatePost(
          'facebook',
          'B',
          `#B_PAG_${String(i + 1).padStart(2, '0')}`,
          `2026-12-15T07:${String(i).padStart(2, '0')}:00+08:00`,
          350 - i,
        ),
      ),
    ];

    const rig = createQuickImportHarness({
      candidateOverrides: { A: aCandidates, B: bCandidates },
    });
    const { dirId, pageByKey } = await rig.seedDirectoryAndWatchGroup();
    const pA = pageByKey.get('A');
    const pB = pageByKey.get('B');
    expect(pA && pB).toBeTruthy();
    if (!pA || !pB) return;

    // Preview with maxCount = 31 -> A hits 31 (truncated=true!), B has 30 (truncated=false)
    const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: dirId,
        mode: 'manual_selection',
        pageIds: [pA.id, pB.id],
        recentDays: 7,
        maxCount: 31,
      },
    });
    const job = prev.body.job as QuickImportJobRecord;
    expect(job.members.find((m) => m.pageId === pA.id)?.truncated).toBe(true);
    expect(job.members.find((m) => m.pageId === pB.id)?.truncated).toBe(false);

    await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    const settled = await rig.groupImportService.waitForJobSettled(job.id);
    expect(settled?.status).toBe('completed');
    expect(settled?.summary.confirmedAppendTotal).toBe(61);

    // D11: Truncated A must NOT be marked as checked_today!
    const grpInfo = await rig.callRoute('GET', '/library/groups', {
      query: { directoryId: dirId, recentDays: '7', maxCount: '31' },
    });
    const checkMap = grpInfo.body.checkByPageId as Record<
      string,
      { displayStatus: string; checkedTodayForScope: boolean }
    >;
    expect(checkMap[pA.id]?.displayStatus).toBe('truncated');
    expect(checkMap[pA.id]?.checkedTodayForScope).toBe(false);
    expect(checkMap[pB.id]?.displayStatus).toBe('checked_today');

    // D12: 60/61 pagination + both pages' #SAME_NEW counted separately (total = 61)!
    const page1 = await rig.callRoute('GET', '/library/posts', {
      query: { directoryId: dirId, groupJobId: job.id, limit: '60', offset: '0' },
    });
    const page2 = await rig.callRoute('GET', '/library/posts', {
      query: { directoryId: dirId, groupJobId: job.id, limit: '60', offset: '60' },
    });
    expect(page1.body.total).toBe(61);
    expect((page1.body.posts as unknown[]).length).toBe(60);
    expect((page2.body.posts as unknown[]).length).toBe(1);

    const sameNewRes = await rig.callRoute('GET', '/library/posts', {
      query: { directoryId: dirId, groupJobId: job.id, search: '#SAME_NEW' },
    });
    expect(sameNewRes.body.total).toBe(2);
    const samePages = (sameNewRes.body.posts as Array<{ pageId: string }>)
      .map((p) => p.pageId)
      .sort();
    expect(samePages).toEqual([pA.id, pB.id].sort());

    // D12: Drift binding on page B -> B's 30 confirmed results move cleanly into unmatchedGroupResults ('binding_drifted') and NEVER match another post!
    rig.db
      .prepare(`UPDATE library_pages SET sub_binding_signature = 'drifted_sig' WHERE id = ?`)
      .run(pB.id);
    rig.db
      .prepare(`UPDATE library_posts SET sub_binding_signature = 'drifted_sig' WHERE page_id = ?`)
      .run(pB.id);
    const driftedRes = await rig.callRoute('GET', '/library/posts', {
      query: { directoryId: dirId, groupJobId: job.id, limit: '60', offset: '0' },
    });
    expect(driftedRes.body.total).toBe(31);
    const unmatched = driftedRes.body.unmatchedGroupResults as Array<{
      pageId: string;
      reason: string;
    }>;
    expect(unmatched.length).toBe(30);
    expect(unmatched.every((u) => u.pageId === pB.id && u.reason === 'binding_drifted')).toBe(true);
  });

  it('Patch1 Group A: pre-dispatch stop/pause during account wait, active reconcile/resume mutex, preview-only reconcile, unconfirmed resume, and stop during master-only retry', async () => {
    // 1. Preview-only reconcile rejected (409), job stays `previewed`, then normal confirm still succeeds once
    const rigPrev = createQuickImportHarness();
    const seededPrev = await rigPrev.seedDirectoryAndWatchGroup();
    const pA0 = seededPrev.pageByKey.get('A');
    expect(pA0).toBeTruthy();
    if (!pA0) return;
    const prev0 = await rigPrev.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seededPrev.dirId, mode: 'manual_selection', pageIds: [pA0.id] },
    });
    const j0 = prev0.body.job as QuickImportJobRecord;
    const rec0 = await rigPrev.callRoute('POST', '/library/quick-import/reconcile', {
      body: { jobId: j0.id },
    });
    expect(rec0.status).toBe(409);
    expect(rigPrev.groupImportStore.getJob(rigPrev.accountScope, j0.id)?.status).toBe('previewed');
    expect(rigPrev.writeLog.length).toBe(0);
    // Original preview can STILL be confirmed normally once
    const conf0 = await rigPrev.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: j0.id, confirmSandboxTarget: true },
    });
    expect(conf0.status).toBe(200);
    const end0 = await rigPrev.groupImportService.waitForJobSettled(j0.id);
    expect(end0?.status).toBe('completed');
    expect(end0?.summary.confirmedAppendTotal).toBe(3);

    // 2. Preview fails on B (account error) -> unconfirmed job rejects resume (409), 0 writes
    const rigUnconf = createQuickImportHarness();
    const seededUnconf = await rigUnconf.seedDirectoryAndWatchGroup();
    const pAU = seededUnconf.pageByKey.get('A');
    const pBU = seededUnconf.pageByKey.get('B');
    expect(pAU && pBU).toBeTruthy();
    if (!pAU || !pBU) return;
    let fetchCount = 0;
    rigUnconf.setFetchGate(async () => {
      if (++fetchCount === 2) throw Error('ACCOUNT_CHANGED: auth lost during preview');
    });
    const prevU = await rigUnconf.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: seededUnconf.dirId,
        mode: 'manual_selection',
        pageIds: [pAU.id, pBU.id],
      },
    });
    const jU = prevU.body.job as QuickImportJobRecord;
    expect(jU.confirmedAtMs).toBeNull();
    const resU = await rigUnconf.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: jU.id, confirmResume: true },
    });
    expect(resU.status).toBe(409);
    expect(rigUnconf.writeLog.length).toBe(0);

    // 3. Stop during pre-dispatch account wait -> 0 writes, irreversible stop; Pause -> 0 writes, explicit resume runs A & B once each
    for (const action of ['stop', 'pause'] as const) {
      const rig = createQuickImportHarness();
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      const pB = seeded.pageByKey.get('B');
      expect(pA && pB).toBeTruthy();
      if (!pA || !pB) return;
      const pr = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id, pB.id] },
      });
      const job = pr.body.job as QuickImportJobRecord;

      const rawHost = Reflect.get(rig.groupImportService, 'rawHost') as PluginHostSdk;
      const origStatus = rawHost.googleSheets.status.bind(rawHost.googleSheets);
      let statusCalls = 0;
      let releaseGate: () => void = () => {};
      let markEntered: () => void = () => {};
      const gatePromise = new Promise<void>((res) => {
        releaseGate = res;
      });
      const enteredPromise = new Promise<void>((res) => {
        markEntered = res;
      });
      rawHost.googleSheets.status = async (...args) => {
        if (++statusCalls === 2) {
          markEntered();
          await gatePromise;
        }
        return origStatus(...args);
      };

      const confPromise = rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      await enteredPromise;
      // While waiting at account gate: reconcile & resume MUST be rejected (409) without mutating `running`!
      const midRec = await rig.callRoute('POST', '/library/quick-import/reconcile', {
        body: { jobId: job.id },
      });
      expect(midRec.status).toBe(409);
      expect(rig.groupImportStore.getJob(rig.accountScope, job.id)?.status).toBe('running');
      const midRes = await rig.callRoute('POST', '/library/quick-import/resume', {
        body: { jobId: job.id, confirmResume: true },
      });
      expect(midRes.status).toBe(409);

      const ctrlRes = await rig.callRoute('POST', `/library/quick-import/${action}`, {
        body: { jobId: job.id },
      });
      expect(ctrlRes.status).toBe(200);
      releaseGate();
      await confPromise;
      const settled = await rig.groupImportService.waitForJobSettled(job.id);
      expect(rig.writeLog.length).toBe(0);

      if (action === 'stop') {
        expect(settled?.status).toBe('stopped');
        const revive = await rig.callRoute('POST', '/library/quick-import/resume', {
          body: { jobId: job.id, confirmResume: true },
        });
        expect(revive.status).toBe(409);
        expect(rig.writeLog.length).toBe(0);
      } else {
        expect(settled?.status).toBe('paused');
        // Explicit resume dispatches A & B once each (4 writes total: A sub+master, B sub+master)
        const resAfterPause = await rig.callRoute('POST', '/library/quick-import/resume', {
          body: { jobId: job.id, confirmResume: true },
        });
        expect(resAfterPause.status).toBe(200);
        const done = await rig.groupImportService.waitForJobSettled(job.id);
        expect(done?.status).toBe('completed');
        expect(done?.summary.confirmedAppendTotal).toBe(5);
        expect(rig.writeLog.length).toBe(4);
      }
    }

    // 4. Stop during master-only retry blocks subsequent queued pages and cannot resurrect
    const rigM = createQuickImportHarness();
    const seededM = await rigM.seedDirectoryAndWatchGroup();
    const pAM = seededM.pageByKey.get('A');
    const pBM = seededM.pageByKey.get('B');
    expect(pAM && pBM).toBeTruthy();
    if (!pAM || !pBM) return;
    rigM.faults.failMasterWritesWith = 'MASTER_FAIL_TEST';
    const prM = await rigM.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seededM.dirId, mode: 'manual_selection', pageIds: [pAM.id, pBM.id] },
    });
    const jM = prM.body.job as QuickImportJobRecord;
    await rigM.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: jM.id, confirmSandboxTarget: true },
    });
    const afterMasterFail = await rigM.groupImportService.waitForJobSettled(jM.id);
    expect(afterMasterFail?.members.find((m) => m.pageId === pAM.id)?.status).toBe(
      'pending_review',
    );
    rigM.faults.failMasterWritesWith = null;
    const recM = await rigM.callRoute('POST', '/library/quick-import/reconcile', {
      body: { jobId: jM.id },
    });
    expect(recM.status).toBe(200);
    expect(
      (recM.body.job as QuickImportJobRecord).members.find((m) => m.pageId === pAM.id)?.status,
    ).toBe('master_pending');
    expect(afterMasterFail?.members.find((m) => m.pageId === pBM.id)?.status).toBe('queued');
    // Stop while master-only retry awaits account status -> 0 further writes & irreversible
    const rawHostM = Reflect.get(rigM.groupImportService, 'rawHost') as PluginHostSdk;
    const origMStatus = rawHostM.googleSheets.status.bind(rawHostM.googleSheets);
    let mCalls = 0;
    let releaseM: () => void = () => {};
    let enteredM: () => void = () => {};
    const mGate = new Promise<void>((r) => {
      releaseM = r;
    });
    const mEntered = new Promise<void>((r) => {
      enteredM = r;
    });
    rawHostM.googleSheets.status = async (...args) => {
      if (++mCalls === 2) {
        enteredM();
        await mGate;
      }
      return origMStatus(...args);
    };
    const writesBeforeRetry = rigM.writeLog.length;
    const retryPromise = rigM.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: jM.id, confirmResume: true },
    });
    await mEntered;
    await rigM.callRoute('POST', '/library/quick-import/stop', { body: { jobId: jM.id } });
    releaseM();
    await retryPromise;
    await rigM.groupImportService.waitForJobSettled(jM.id);
    expect(rigM.writeLog.length).toBe(writesBeforeRetry);
    expect(
      rigM.groupImportStore
        .getJob(rigM.accountScope, jM.id)
        ?.members.find((m) => m.pageId === pBM.id)?.status,
    ).toBe('stopped');
  }, 20_000);

  it('Patch1 Group B: zero-new with conflict blocks master & subsheet (0 writes, keeps conflict todo), while mixed append+conflict appends only valid rows', async () => {
    // 1. D has duplicate #D01 and candidate is only #D01 -> plannedAppend=0, conflict=1 -> 0 remote writes, master row 5 untouched, NOT checked today
    const rig1 = createQuickImportHarness({
      pageMutations: (pages) =>
        pages.map((p) => (p.key === 'D' ? { ...p, existing: ['#D01', '#D01'] } : p)),
    });
    const seeded1 = await rig1.seedDirectoryAndWatchGroup();
    const pD = seeded1.pageByKey.get('D');
    expect(pD).toBeTruthy();
    if (!pD) return;
    const masterRowBefore = [...(rig1.sheetsByKey.get('mock_master:目录')?.formattedRows[4] ?? [])];
    const pr1 = await rig1.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded1.dirId, mode: 'manual_selection', pageIds: [pD.id] },
    });
    const j1 = pr1.body.job as QuickImportJobRecord;
    const mD = j1.members[0];
    expect(mD?.plannedAppendCount).toBe(0);
    expect(mD?.conflictCount).toBeGreaterThan(0);
    expect(mD?.status).toBe('conflict');
    expect(rig1.writeLog.length).toBe(0);
    expect(rig1.sheetsByKey.get('mock_master:目录')?.formattedRows[4]).toEqual(masterRowBefore);
    // D must NOT be marked checked today!
    const histD = rig1.groupsStore
      .listPageCheckHistory(rig1.accountScope, seeded1.dirId)
      .get(pD.id);
    expect(histD?.lastCheckedLocalYmd).not.toBe('2026-12-15');

    // 2. Mixed append + conflict on D (duplicate #D01 + brand-new #D_NEW) -> appends ONLY #D_NEW, keeps duplicate #D01 untouched
    const rig2 = createQuickImportHarness({
      pageMutations: (pages) =>
        pages.map((p) => (p.key === 'D' ? { ...p, existing: ['#D01', '#D01'] } : p)),
      candidateOverrides: {
        D: [
          makeCandidatePost('tiktok', 'D', '#D01', '2026-12-13T12:00:00+08:00', 80),
          makeCandidatePost('tiktok', 'D', '#D_NEW', '2026-12-15T10:10:00+08:00', 300),
        ],
      },
    });
    const seeded2 = await rig2.seedDirectoryAndWatchGroup();
    const pD2 = seeded2.pageByKey.get('D');
    expect(pD2).toBeTruthy();
    if (!pD2) return;
    const pr2 = await rig2.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded2.dirId, mode: 'manual_selection', pageIds: [pD2.id] },
    });
    const j2 = pr2.body.job as QuickImportJobRecord;
    expect(j2.members[0]?.plannedAppendCount).toBe(1);
    expect(j2.members[0]?.conflictCount).toBeGreaterThan(0);
    expect(j2.members[0]?.plannedMasterAction).toContain('冲突行保持不动');
    await rig2.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: j2.id, confirmSandboxTarget: true },
    });
    const end2 = await rig2.groupImportService.waitForJobSettled(j2.id);
    expect(end2?.summary.confirmedAppendTotal).toBe(1);
    expect(
      rig2.writeLog.filter((w) => w.op === 'batchUpdateCells' && w.spreadsheetId !== 'mock_master')
        .length,
    ).toBe(0);
  });

  it('Patch1 Group C: idempotent double-restart & double-reconcile restores exact 3 pairs with 0 writes, monotonic check history never regresses newer check, and missing mirror surfaces 待定位', async () => {
    let childBatchId = '';
    const rig1 = createQuickImportHarness({
      groupHooks: {
        onBeforeMemberLinkPersisted: async (_jobId, _memberId, cid) => {
          childBatchId = cid;
          await rig1.writeService.waitForBatchSettled(cid);
          throw Error('SIMULATED_CRASH_BEFORE_LINK');
        },
      },
    });
    const seeded = await rig1.seedDirectoryAndWatchGroup();
    const pA = seeded.pageByKey.get('A');
    expect(pA).toBeTruthy();
    if (!pA) return;

    const prevRes = await rig1.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id] },
    });
    const job = prevRes.body.job as QuickImportJobRecord;
    await rig1.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    await rig1.groupImportService.waitForJobSettled(job.id);
    expect(childBatchId).toBeTruthy();
    const writesAfterChild = rig1.writeLog.length;
    expect(writesAfterChild).toBe(2);

    // Restore running status as before process crash, then reopen disk SQLite TWICE + reconcile TWICE
    rig1.db
      .prepare(`UPDATE library_quick_import_jobs SET status = 'running' WHERE id = ?`)
      .run(job.id);
    rig1.db.close();

    const rig2 = createQuickImportHarness({
      dataDir: rig1.dataDir,
      dbPath: rig1.dbPath,
      existingSheets: rig1.sheetsByKey,
      existingMeta: rig1.metaBySpreadsheet,
      existingWriteLog: rig1.writeLog,
      skipInitialSync: true,
    });
    rig2.writeStore.recoverInterruptedBatches(rig2.getClockMs());
    const recov1 = rig2.groupImportStore.recoverInterruptedGroupJobs(
      rig2.writeStore,
      rig2.getClockMs(),
    );
    expect(recov1.jobsRecovered).toBe(1);
    expect(recov1.membersRelinked).toBe(1);
    await rig2.callRoute('POST', '/library/quick-import/reconcile', { body: { jobId: job.id } });

    // Record a NEWER check timestamp on A (2026-12-16 09:00+08) -> subsequent restart/reconcile of older job MUST NOT overwrite it!
    const newerTs = Date.parse('2026-12-16T09:00:00+08:00');
    rig2.groupsStore.recordPageCheckHistory({
      accountScope: rig2.accountScope,
      directoryId: seeded.dirId,
      pageId: pA.id,
      subBindingSignature: pA.subBindingSignature,
      bindingGeneration: pA.bindingGeneration,
      checkedAtMs: newerTs,
      timeZone: 'Asia/Taipei',
      coverageStatus: 'complete',
      checkedRecentDays: 7,
      checkedMaxCount: 30,
      addedCount: 0,
      candidateCount: 1,
      truncated: false,
      lastGroupJobId: 'newer_job',
    });

    rig2.db.close();
    const rig3 = createQuickImportHarness({
      dataDir: rig1.dataDir,
      dbPath: rig1.dbPath,
      existingSheets: rig1.sheetsByKey,
      existingMeta: rig1.metaBySpreadsheet,
      existingWriteLog: rig1.writeLog,
      skipInitialSync: true,
    });
    rig3.writeStore.recoverInterruptedBatches(rig3.getClockMs());
    rig3.groupImportStore.recoverInterruptedGroupJobs(rig3.writeStore, rig3.getClockMs());
    const rec2 = await rig3.callRoute('POST', '/library/quick-import/reconcile', {
      body: { jobId: job.id },
    });
    expect(rec2.status).toBe(200);
    expect(rig3.writeLog.length).toBe(writesAfterChild);

    const postsRes = await rig3.callRoute('GET', '/library/posts', {
      query: { directoryId: seeded.dirId, groupJobId: job.id, limit: '60', offset: '0' },
    });
    const postIds = (postsRes.body.posts as Array<{ postId: string }>).map((p) => p.postId).sort();
    expect(postIds).toEqual(['#001Ab', '#001ab', '#SHARED']);
    // Monotonic guard preserved newerTs!
    const histAfter = rig3.groupsStore
      .listPageCheckHistory(rig3.accountScope, seeded.dirId)
      .get(pA.id);
    expect(histAfter?.lastCheckedAtMs).toBe(newerTs);
    expect(histAfter?.lastCheckedLocalYmd).toBe('2026-12-16');

    // Delete A's mirror rows -> query surfaces 3 `待定位` items and NEVER leaks B/#SHARED or E/#SHARED!
    rig3.db.prepare(`DELETE FROM library_posts WHERE page_id = ?`).run(pA.id);
    const missingMirrorRes = await rig3.callRoute('GET', '/library/posts', {
      query: { directoryId: seeded.dirId, groupJobId: job.id, limit: '60', offset: '0' },
    });
    expect((missingMirrorRes.body.posts as unknown[]).length).toBe(0);
    expect((missingMirrorRes.body.unmatchedGroupResults as unknown[]).length).toBe(3);
  });

  it('Patch1 Group D: scope widen/maxCount-only/narrow, 23:58->00:02 fetch timestamp, and real GoogleSheetsRestClient offline HTTP packet-by-packet metrics', async () => {
    // 1. Scope overrides: widen days (7->30) includes C; raise maxCount only (30->50) includes C; narrow (7->3) skips C!
    const rigW = createQuickImportHarness();
    const seededW = await rigW.seedDirectoryAndWatchGroup();
    const prevMax = await rigW.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: seededW.dirId,
        mode: 'group_unchecked',
        groupId: seededW.group.id,
        recentDays: 7,
        maxCount: 50,
      },
    });
    expect(prevMax.status).toBe(200);
    expect(rigW.candidateFetches.C).toBe(1);

    const rigN = createQuickImportHarness();
    const seededN = await rigN.seedDirectoryAndWatchGroup();
    const prevNarrow = await rigN.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: seededN.dirId,
        mode: 'group_unchecked',
        groupId: seededN.group.id,
        recentDays: 3,
        maxCount: 15,
      },
    });
    expect(prevNarrow.status).toBe(200);
    expect(rigN.candidateFetches.C).toBe(0);

    // 2. 23:58+08 fetch confirmed at 00:02+08 next day -> check history stays 2026-12-15, so 2026-12-16 still treats A & D as unchecked!
    const thenMs = Date.parse('2026-12-15T23:58:00+08:00');
    const rigT = createQuickImportHarness({ clockMs: thenMs });
    const seededT = await rigT.seedDirectoryAndWatchGroup();
    const pAT = seededT.pageByKey.get('A');
    const pDT = seededT.pageByKey.get('D');
    expect(pAT && pDT).toBeTruthy();
    if (!pAT || !pDT) return;
    const prevT = await rigT.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seededT.dirId, mode: 'manual_selection', pageIds: [pAT.id, pDT.id] },
    });
    const jT = prevT.body.job as QuickImportJobRecord;
    rigT.setClockMs(thenMs + 240_000); // 2026-12-16T00:02:00+08:00
    await rigT.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: jT.id, confirmSandboxTarget: true },
    });
    await rigT.groupImportService.waitForJobSettled(jT.id);
    const histMapT = rigT.groupsStore.listPageCheckHistory(rigT.accountScope, seededT.dirId);
    expect(histMapT.get(pAT.id)?.lastCheckedAtMs).toBe(thenMs);
    expect(histMapT.get(pAT.id)?.lastCheckedLocalYmd).toBe('2026-12-15');
    expect(histMapT.get(pDT.id)?.lastCheckedAtMs).toBe(thenMs);
    expect(histMapT.get(pDT.id)?.lastCheckedLocalYmd).toBe('2026-12-15');
    // At 00:02 on 12/16, both A and D are STILL unchecked for 12/16!
    const groupsNextDay = await rigT.callRoute('GET', '/library/groups', {
      query: { directoryId: seededT.dirId },
    });
    const grpNext = (groupsNextDay.body.groups as WatchGroupRecord[]).find(
      (g) => g.id === seededT.group.id,
    );
    expect(grpNext?.uncheckedTodayCount).toBe(4);

    // 3. Official GoogleSheetsRestClient + offline mock HTTP fetch: packet-by-packet `http_actual` parity!
    const { GoogleSheetsRestClient } =
      await import('../src/infrastructure/google-sheets-client.js');
    let httpGetPackets = 0;
    let httpWritePackets = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        httpGetPackets += 1;
        if (url.includes('/values:batchGet')) {
          return new Response(
            JSON.stringify({
              spreadsheetId: 'mock_http_sheet',
              valueRanges: [{ range: '贴文库!A1:B2', values: [['贴文ID', '链接']] }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            spreadsheetId: 'mock_http_sheet',
            properties: { title: 'Mock' },
            sheets: [{ properties: { sheetId: 0, title: '贴文库' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      httpWritePackets += 1;
      return new Response(
        JSON.stringify({
          spreadsheetId: 'mock_http_sheet',
          updates: { updatedRange: '贴文库!A2:B2', updatedRows: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const restClient = new GoogleSheetsRestClient(
      { getValidAccessToken: async () => 'mock-token' },
      mockFetch,
    );
    const { BatchSheetsMetricsCollector } =
      await import('../plugins/post-exporter/server/library-sheets-quota.js');
    const collector = new BatchSheetsMetricsCollector({
      accountScope: 'scope_http_test',
      batchId: 'batch_http_test',
      phase: 'execution',
      initialStage: 'write_subsheet',
    });
    await collector.run(async () => {
      await restClient.getSpreadsheetMeta('mock_http_sheet');
      await restClient.readRanges('mock_http_sheet', ['贴文库!A1:B2']);
      await restClient.appendRows('mock_http_sheet', '贴文库', [['#HTTP1', 'https://x.test']]);
    });
    const snap = collector.snapshot();
    expect(snap.metricsSource).toBe('http_actual');
    expect(snap.readCount).toBe(httpGetPackets);
    expect(snap.writeCount).toBe(httpWritePackets);
    expect(httpGetPackets).toBe(2);
    expect(httpWritePackets).toBe(1);
  });

  it('WrapUp Part A & B: pre-send stop blocks master-retry reads, verifyBeforeWrite, and GoogleSheetsRestClient token-wait fetch (0 packets, 0 metric inflation), while preserving prior confirmed chunks & lost-ACK disk restart reconcile', async () => {
    const { GoogleSheetsRestClient } =
      await import('../src/infrastructure/google-sheets-client.js');

    // Helper: create a latch
    const makeLatch = () => {
      let resolveEntered: () => void = () => {};
      let resolveRelease: () => void = () => {};
      const entered = new Promise<void>((r) => {
        resolveEntered = r;
      });
      const released = new Promise<void>((r) => {
        resolveRelease = r;
      });
      return {
        hold: async () => {
          resolveEntered();
          await released;
        },
        wait: () => entered,
        release: () => resolveRelease(),
      };
    };

    // 1. Official GoogleSheetsRestClient token-wait stop on subsheet append -> 0 fetch calls, 0 writes, 0 metric inflation, intent stays `planned` (NO fake master_pending!)
    {
      const rig = createQuickImportHarness();
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;
      const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id] },
      });
      const job = prev.body.job as QuickImportJobRecord;
      const rawHost = Reflect.get(rig.groupImportService, 'rawHost') as PluginHostSdk;
      const origAppend = rawHost.googleSheets.appendRows.bind(rawHost.googleSheets);
      const gate = makeLatch();
      const fetchCalls: string[] = [];
      rawHost.googleSheets.appendRows = async (sid, title, rows, opts) => {
        const client = new GoogleSheetsRestClient(
          {
            getValidAccessToken: async () => {
              await gate.hold();
              return 'offline-token';
            },
          },
          async (_url, init) => {
            fetchCalls.push(`${init?.method ?? 'POST'}:${sid}`);
            await origAppend(sid, title, rows, opts);
            return Response.json({ spreadsheetId: sid });
          },
        );
        return client.appendRows(sid, title, rows, opts);
      };
      const confP = rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      await gate.wait();
      const stopRes = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: job.id },
      });
      expect(stopRes.status).toBe(200);
      gate.release();
      await confP;
      await rig.groupImportService.waitForJobSettled(job.id);
      const finalJob = rig.groupImportStore.getJob(rig.accountScope, job.id);
      expect(fetchCalls).toEqual([]);
      expect(rig.writeLog.length).toBe(0);
      expect(finalJob?.status).toBe('stopped');
      expect(finalJob?.members[0]?.status).toBe('stopped');
      expect(finalJob?.summary.metrics.confirmWriteRequests).toBe(0);
      const childId = finalJob?.members[0]?.executionBatchId ?? '';
      expect(rig.writeStore.getBatch(rig.accountScope, childId)?.status).toBe('stopped');
      const intents = rig.writeStore.listBatchIntents(rig.accountScope, childId);
      expect(intents.every((i) => i.status === 'planned')).toBe(true);
    }

    // 2. Stop during retryMasterOnly subsheet re-read & master token-wait -> 0 new writes, A's 3 confirmed subsheet rows preserved, master untouched, resume 409
    {
      const rig = createQuickImportHarness();
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      const pB = seeded.pageByKey.get('B');
      expect(pA && pB).toBeTruthy();
      if (!pA || !pB) return;
      rig.faults.failMasterWritesWith = 'MASTER_FAIL_WRAPUP';
      const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id, pB.id] },
      });
      const job = prev.body.job as QuickImportJobRecord;
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled(job.id);
      rig.faults.failMasterWritesWith = null;
      await rig.callRoute('POST', '/library/quick-import/reconcile', { body: { jobId: job.id } });
      const writesBefore = rig.writeLog.length;

      const rawHost = Reflect.get(rig.groupImportService, 'rawHost') as PluginHostSdk;
      const origBatchUpdate = rawHost.googleSheets.batchUpdateCells.bind(rawHost.googleSheets);
      const gate = makeLatch();
      const fetchCalls: string[] = [];
      rawHost.googleSheets.batchUpdateCells = async (sid, title, updates, opts) => {
        const client = new GoogleSheetsRestClient(
          {
            getValidAccessToken: async () => {
              await gate.hold();
              return 'offline-token';
            },
          },
          async (_url, init) => {
            fetchCalls.push(`${init?.method ?? 'POST'}:${sid}`);
            await origBatchUpdate(sid, title, updates, opts);
            return Response.json({ spreadsheetId: sid });
          },
        );
        return client.batchUpdateCells(sid, title, updates, opts);
      };

      const resP = rig.callRoute('POST', '/library/quick-import/resume', {
        body: { jobId: job.id, confirmResume: true },
      });
      await gate.wait();
      const stopRes = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: job.id },
      });
      expect(stopRes.status).toBe(200);
      gate.release();
      await resP;
      await rig.groupImportService.waitForJobSettled(job.id);

      expect(fetchCalls).toEqual([]);
      expect(rig.writeLog.length).toBe(writesBefore);
      expect(rig.sheetsByKey.get('mock_master:目录')?.formattedRows[1]?.slice(4, 6)).toEqual([
        '2026-12-13',
        '1',
      ]);
      // A's 3 confirmed subsheet rows & results remain preserved!
      const postsA = await rig.callRoute('GET', '/library/posts', {
        query: { directoryId: seeded.dirId, groupJobId: job.id, limit: '60', offset: '0' },
      });
      expect((postsA.body.posts as unknown[]).length).toBe(3);
      const finalJob = rig.groupImportStore.getJob(rig.accountScope, job.id);
      expect(finalJob?.status).toBe('stopped');
      expect(finalJob?.members[1]?.status).toBe('stopped');
      const revive = await rig.callRoute('POST', '/library/quick-import/resume', {
        body: { jobId: job.id, confirmResume: true },
      });
      expect(revive.status).toBe(409);
    }

    // 3. Sent subsheet append loses ACK + disk SQLite restart + read-only reconcile settles A's 3 posts (0 resends), while stopping before master leaves master untouched!
    {
      const rig1 = createQuickImportHarness();
      const seeded = await rig1.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;
      rig1.faults.dropAppendForSpreadsheetIds?.add('mock_children_A');
      const prev = await rig1.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id] },
      });
      const job = prev.body.job as QuickImportJobRecord;
      await rig1.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      const afterDrop = await rig1.groupImportService.waitForJobSettled(job.id);
      expect(afterDrop?.status).toBe('pending_review');
      const writesAfterDrop = rig1.writeLog.length;
      expect(writesAfterDrop).toBe(1);

      // Reopen real disk SQLite -> read-only reconcile confirms A's 3 subsheet posts with 0 writes, then stop leaves master untouched
      rig1.db.close();
      const rig2 = createQuickImportHarness({
        dataDir: rig1.dataDir,
        dbPath: rig1.dbPath,
        existingSheets: rig1.sheetsByKey,
        existingMeta: rig1.metaBySpreadsheet,
        existingWriteLog: rig1.writeLog,
        skipInitialSync: true,
      });
      rig2.writeStore.recoverInterruptedBatches(rig2.getClockMs());
      rig2.groupImportStore.recoverInterruptedGroupJobs(rig2.writeStore, rig2.getClockMs());
      const rec = await rig2.callRoute('POST', '/library/quick-import/reconcile', {
        body: { jobId: job.id },
      });
      expect(rec.status).toBe(200);
      expect(rig2.writeLog.length).toBe(writesAfterDrop);
      expect((rec.body.job as QuickImportJobRecord).members[0]?.status).toBe('master_pending');
      const posts = await rig2.callRoute('GET', '/library/posts', {
        query: { directoryId: seeded.dirId, groupJobId: job.id, limit: '60', offset: '0' },
      });
      expect((posts.body.posts as unknown[]).length).toBe(3);

      // Stop before master retry -> master stays untouched and resume returns 409
      await rig2.callRoute('POST', '/library/quick-import/stop', { body: { jobId: job.id } });
      expect(rig2.sheetsByKey.get('mock_master:目录')?.formattedRows[1]?.slice(4, 6)).toEqual([
        '2026-12-13',
        '1',
      ]);
      const revive = await rig2.callRoute('POST', '/library/quick-import/resume', {
        body: { jobId: job.id, confirmResume: true },
      });
      expect(revive.status).toBe(409);
    }
  }, 20_000);

  it('Ownership WrapUp: group child batches reject single-page retry-master/resume/pause/stop across active wait, stop, restart & summary dismiss while standalone & normal group resume work', async () => {
    // 1. Standalone single-page batch (parentGroupJobId === null) MUST still allow legacy retry-master
    const standaloneRig = createQuickImportHarness();
    const standaloneSeed = await standaloneRig.seedDirectoryAndWatchGroup();
    const pAStandalone = standaloneSeed.pageByKey.get('A');
    expect(pAStandalone).toBeTruthy();
    if (!pAStandalone) return;
    const standaloneOpts = buildQuickImportUpdateOptions(7, 30);
    const spPrev = await standaloneRig.callRoute('POST', '/library/write/preview', {
      body: { pageId: pAStandalone.id, options: standaloneOpts, preparePlan: true },
    });
    expect(spPrev.status).toBe(200);
    standaloneRig.faults.failMasterWritesWith = 'STANDALONE_MASTER_503';
    const spStart = await standaloneRig.callRoute('POST', '/library/write/start', {
      body: {
        pageId: pAStandalone.id,
        options: standaloneOpts,
        previewBatchId: (spPrev.body.batch as { id: string }).id,
        confirmSandboxTarget: true,
      },
    });
    expect(spStart.status).toBe(200);
    const standaloneBatchId = (spStart.body.batch as { id: string }).id;
    await standaloneRig.writeService.waitForBatchSettled(standaloneBatchId);
    expect(
      standaloneRig.writeStore.getBatchInternalMeta(standaloneRig.accountScope, standaloneBatchId)
        ?.parentGroupJobId,
    ).toBeNull();
    standaloneRig.faults.failMasterWritesWith = null;
    expect(
      (
        await standaloneRig.callRoute('POST', '/library/write/reconcile', {
          body: { batchId: standaloneBatchId },
        })
      ).status,
    ).toBe(200);
    const spWritesBefore = standaloneRig.writeLog.length;
    const spRetry = await standaloneRig.callRoute('POST', '/library/write/retry-master', {
      body: { batchId: standaloneBatchId },
    });
    expect(spRetry.status).toBe(200);
    expect(standaloneRig.writeLog.slice(spWritesBefore).map((w) => w.spreadsheetId)).toEqual([
      'mock_master',
    ]);
    expect(
      standaloneRig.sheetsByKey.get('mock_master:目录')?.formattedRows[1]?.slice(4, 6),
    ).toEqual(['2026-12-15', '4']);

    // 2. Group-owned child batch: stale-window single-page retry/resume/pause/stop rejected BEFORE OAuth/fetch (409),
    //    across active dispatch wait, stop, disk SQLite restart, and parent summary dismiss
    const rig1 = createQuickImportHarness();
    const seeded = await rig1.seedDirectoryAndWatchGroup();
    const pA = seeded.pageByKey.get('A');
    const pB = seeded.pageByKey.get('B');
    expect(pA && pB).toBeTruthy();
    if (!pA || !pB) return;

    rig1.faults.failMasterWritesWith = 'GROUP_MASTER_503';
    const pr = await rig1.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id, pB.id] },
    });
    const job = pr.body.job as QuickImportJobRecord;
    await rig1.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: job.id, confirmSandboxTarget: true },
    });
    await rig1.groupImportService.waitForJobSettled(job.id);
    rig1.faults.failMasterWritesWith = null;
    expect(
      (
        await rig1.callRoute('POST', '/library/quick-import/reconcile', {
          body: { jobId: job.id },
        })
      ).status,
    ).toBe(200);
    const childBatchId = rig1.groupImportStore.getJob(rig1.accountScope, job.id)?.members[0]
      ?.executionBatchId;
    expect(childBatchId).toBeTruthy();
    if (!childBatchId) return;
    expect(
      rig1.writeStore.getBatchInternalMeta(rig1.accountScope, childBatchId)?.parentGroupJobId,
    ).toBe(job.id);

    // Verify GET /library/write/batches exposes persisted parentGroupJobId for Task Center routing
    const listRes = await rig1.callRoute('GET', '/library/write/batches', {
      query: { directoryId: seeded.dirId },
    });
    const listedChild = (
      listRes.body.batches as Array<{ id: string; parentGroupJobId?: string | null }>
    ).find((b) => b.id === childBatchId);
    expect(listedChild?.parentGroupJobId).toBe(job.id);

    // Hold group resume before dispatch + wire official GoogleSheetsRestClient to prove 0 OAuth/fetch calls from stale window
    const rawHost = Reflect.get(rig1.groupImportService, 'rawHost') as PluginHostSdk;
    const origStatus = rawHost.googleSheets.status.bind(rawHost.googleSheets);
    let intercepted = false;
    let releaseDispatch: () => void = () => {};
    let enteredDispatch: () => void = () => {};
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const dispatchEntered = new Promise<void>((resolve) => {
      enteredDispatch = resolve;
    });
    rawHost.googleSheets.status = async (...args) => {
      const live = rig1.groupImportStore.getJob(rig1.accountScope, job.id);
      if (
        !intercepted &&
        live?.status === 'running' &&
        live.members[0]?.status === 'master_pending'
      ) {
        intercepted = true;
        enteredDispatch();
        await dispatchGate;
      }
      return origStatus(...args);
    };
    let oauthTokenCalls = 0;
    const fetchPackets: string[] = [];
    const origMasterWrite = rawHost.googleSheets.batchUpdateCells.bind(rawHost.googleSheets);
    rawHost.googleSheets.batchUpdateCells = async (...args) => {
      const client = new GoogleSheetsRestClient(
        {
          getValidAccessToken: async () => {
            oauthTokenCalls += 1;
            return 'offline-ownership-token';
          },
        },
        async () => {
          fetchPackets.push(args[0]);
          await origMasterWrite(...args);
          return Response.json({});
        },
      );
      await client.batchUpdateCells(...args);
    };

    const writesBeforeStop = rig1.writeLog.length;
    const resumePromise = rig1.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: job.id, confirmResume: true },
    });
    try {
      await dispatchEntered;
      // Stale window tries single-page retry-master / resume / pause / stop while group is waiting
      const staleRetry = await rig1.callRoute('POST', '/library/write/retry-master', {
        body: { batchId: childBatchId },
      });
      const staleResume = await rig1.callRoute('POST', '/library/write/resume', {
        body: { batchId: childBatchId, confirmResume: true },
      });
      const stalePause = await rig1.callRoute('POST', '/library/write/pause', {
        body: { batchId: childBatchId },
      });
      const staleStop = await rig1.callRoute('POST', '/library/write/stop', {
        body: { batchId: childBatchId },
      });
      expect(staleRetry.status).toBe(409);
      expect(staleRetry.body.code).toBe('GROUP_OWNED_BATCH_FORBIDDEN');
      expect(staleResume.status).toBe(409);
      expect(staleResume.body.code).toBe('GROUP_OWNED_BATCH_FORBIDDEN');
      expect(stalePause.status).toBe(409);
      expect(staleStop.status).toBe(409);
      expect(oauthTokenCalls).toBe(0);
      expect(fetchPackets.length).toBe(0);
      expect(
        (await rig1.callRoute('POST', '/library/quick-import/stop', { body: { jobId: job.id } }))
          .status,
      ).toBe(200);
    } finally {
      releaseDispatch();
    }
    await resumePromise;
    await rig1.groupImportService.waitForJobSettled(job.id);
    expect(rig1.writeLog.length).toBe(writesBeforeStop);
    expect(oauthTokenCalls).toBe(0);
    expect(fetchPackets.length).toBe(0);
    expect(rig1.groupImportStore.getJob(rig1.accountScope, job.id)?.status).toBe('stopped');
    expect(rig1.groupImportStore.getJob(rig1.accountScope, job.id)?.lastError).toContain(
      '已停止，已导入 3 条，母表统计未更新',
    );

    // Dismiss parent summary + reopen real disk SQLite -> child STILL belongs to group and rejects standalone retry/resume!
    const dismissRes = await rig1.callRoute('POST', '/library/quick-import/dismiss', {
      body: { directoryId: seeded.dirId },
    });
    expect(dismissRes.status).toBe(200);
    rig1.db.close();
    const rig2 = createQuickImportHarness({
      dataDir: rig1.dataDir,
      dbPath: rig1.dbPath,
      existingSheets: rig1.sheetsByKey,
      existingMeta: rig1.metaBySpreadsheet,
      existingWriteLog: rig1.writeLog,
      skipInitialSync: true,
    });
    rig2.writeStore.recoverInterruptedBatches(rig2.getClockMs());
    rig2.groupImportStore.recoverInterruptedGroupJobs(rig2.writeStore, rig2.getClockMs());
    const afterRestartGroupResume = await rig2.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: job.id, confirmResume: true },
    });
    const afterRestartSingleRetry = await rig2.callRoute('POST', '/library/write/retry-master', {
      body: { batchId: childBatchId },
    });
    const afterRestartSingleResume = await rig2.callRoute('POST', '/library/write/resume', {
      body: { batchId: childBatchId, confirmResume: true },
    });
    expect(afterRestartGroupResume.status).toBe(409);
    expect(afterRestartSingleRetry.status).toBe(409);
    expect(afterRestartSingleRetry.body.code).toBe('GROUP_OWNED_BATCH_FORBIDDEN');
    expect(afterRestartSingleResume.status).toBe(409);
    expect(rig2.writeLog.length).toBe(writesBeforeStop);
    expect(rig2.sheetsByKey.get('mock_master:目录')?.formattedRows[1]?.slice(4, 6)).toEqual([
      '2026-12-13',
      '1',
    ]);
    const preservedResults = await rig2.callRoute('GET', '/library/posts', {
      query: { directoryId: seeded.dirId, groupJobId: job.id, limit: '60', offset: '0' },
    });
    expect((preservedResults.body.posts as unknown[]).length).toBe(3);

    // 3. Normal unstopped group resume still completes A master + B subsheet + B master = 5 confirmed posts
    const okRig = createQuickImportHarness();
    const okSeed = await okRig.seedDirectoryAndWatchGroup();
    const okA = okSeed.pageByKey.get('A');
    const okB = okSeed.pageByKey.get('B');
    expect(okA && okB).toBeTruthy();
    if (!okA || !okB) return;
    okRig.faults.failMasterWritesWith = 'GROUP_MASTER_503_ONCE';
    const okPr = await okRig.callRoute('POST', '/library/quick-import/preview', {
      body: { directoryId: okSeed.dirId, mode: 'manual_selection', pageIds: [okA.id, okB.id] },
    });
    const okJob = okPr.body.job as QuickImportJobRecord;
    await okRig.callRoute('POST', '/library/quick-import/confirm', {
      body: { jobId: okJob.id, confirmSandboxTarget: true },
    });
    await okRig.groupImportService.waitForJobSettled(okJob.id);
    okRig.faults.failMasterWritesWith = null;
    await okRig.callRoute('POST', '/library/quick-import/reconcile', { body: { jobId: okJob.id } });
    const okWritesBefore = okRig.writeLog.length;
    const okRes = await okRig.callRoute('POST', '/library/quick-import/resume', {
      body: { jobId: okJob.id, confirmResume: true },
    });
    expect(okRes.status).toBe(200);
    await okRig.groupImportService.waitForJobSettled(okJob.id);
    expect(okRig.writeLog.slice(okWritesBefore).map((w) => w.spreadsheetId)).toEqual([
      'mock_master',
      'mock_children_B',
      'mock_master',
    ]);
    expect(okRig.groupImportStore.getJob(okRig.accountScope, okJob.id)?.status).toBe('completed');
    expect(
      okRig.groupImportStore.getJob(okRig.accountScope, okJob.id)?.summary.confirmedAppendTotal,
    ).toBe(5);
  }, 20_000);

  it('Preview Ownership & Group B: onlyIfUnconfirmed protects confirmed jobs, and superseded/expired/partial/scope/truncated/rebind/cross-day/restart rules keep uncheckedTodayCount exact', async () => {
    // 1. POST /library/quick-import/stop with onlyIfUnconfirmed=true cancels unconfirmed preview (200)
    //    but REFUSES (409 PREVIEW_ALREADY_CONFIRMED) once another window has confirmed it!
    {
      const rig = createQuickImportHarness();
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;

      const prev1 = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id] },
      });
      const j1 = prev1.body.job as QuickImportJobRecord;
      const stopUnconf = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: j1.id, onlyIfUnconfirmed: true },
      });
      expect(stopUnconf.status).toBe(200);
      expect(rig.groupImportStore.getJob(rig.accountScope, j1.id)?.status).toBe('stopped');
      const confAfterStop = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: j1.id, confirmSandboxTarget: true },
      });
      expect(confAfterStop.status).toBe(409);

      const prev2 = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: { directoryId: seeded.dirId, mode: 'manual_selection', pageIds: [pA.id] },
      });
      const j2 = prev2.body.job as QuickImportJobRecord;
      const conf2 = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: j2.id, confirmSandboxTarget: true },
      });
      expect(conf2.status).toBe(200);
      const staleStop = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: j2.id, onlyIfUnconfirmed: true },
      });
      expect(staleStop.status).toBe(409);
      expect(staleStop.body.code).toBe('PREVIEW_ALREADY_CONFIRMED');
      await rig.groupImportService.waitForJobSettled(j2.id);
      expect(rig.groupImportStore.getJob(rig.accountScope, j2.id)?.status).toBe('completed');
    }

    // 2. Group B: superseded old preview (valid & expired) + partial coverage + wider-scope + truncated + rebind + cross-day + disk reopen + fresh preview
    {
      const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
      const rig = createQuickImportHarness({ clockMs: baseMs });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      const pB = seeded.pageByKey.get('B');
      const pD = seeded.pageByKey.get('D');
      expect(pA && pB && pD).toBeTruthy();
      if (!pA || !pB || !pD) return;

      // Create an old unconfirmed preview for A/B/D (recentDays=7, maxCount=30)
      const oldPrevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      expect(oldPrevRes.status).toBe(200);
      const oldJob = oldPrevRes.body.job as QuickImportJobRecord;
      expect(oldJob.members.map((m) => m.pageId)).toEqual([pA.id, pB.id, pD.id]);

      // Narrower completion on A (recentDays=3, maxCount=15) MUST NOT supersede old 7d/30 preview on A!
      rig.setClockMs(baseMs + 1000);
      const narrowPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 3,
          maxCount: 15,
        },
      });
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: (narrowPrev.body.job as QuickImportJobRecord).id,
          confirmSandboxTarget: true,
        },
      });
      await rig.groupImportService.waitForJobSettled(
        (narrowPrev.body.job as QuickImportJobRecord).id,
      );
      const grpAfterNarrow = (
        (
          await rig.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpAfterNarrow?.uncheckedTodayCount).toBe(3);

      // Same-scope complete run on ONLY A -> partial coverage clears ONLY A; B & D stay unchecked; old job intact!
      rig.setClockMs(baseMs + 2000);
      const onlyAPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: (onlyAPrev.body.job as QuickImportJobRecord).id,
          confirmSandboxTarget: true,
        },
      });
      await rig.groupImportService.waitForJobSettled(
        (onlyAPrev.body.job as QuickImportJobRecord).id,
      );
      const grpAfterA = (
        (
          await rig.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpAfterA?.uncheckedTodayCount).toBe(2);
      // Old preview job was NEVER deleted or silently shrunk!
      expect(rig.groupImportStore.getJob(rig.accountScope, oldJob.id)?.members.length).toBe(3);

      // Complete B & D at same scope -> all 3 superseded -> uncheckedTodayCount=0 (0 fetches, 0 reads)
      rig.setClockMs(baseMs + 3000);
      const bdPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      expect((bdPrev.body.job as QuickImportJobRecord).members.map((m) => m.pageId)).toEqual([
        pB.id,
        pD.id,
      ]);
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: (bdPrev.body.job as QuickImportJobRecord).id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled((bdPrev.body.job as QuickImportJobRecord).id);

      const grpZeroValid = (
        (
          await rig.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpZeroValid?.uncheckedTodayCount).toBe(0);

      const fetchesBefore =
        rig.candidateFetches.A + rig.candidateFetches.B + rig.candidateFetches.D;
      const readsBefore = rig.readLog.length;
      const recheckZero = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      expect(recheckZero.status).toBe(200);
      expect((recheckZero.body.job as QuickImportJobRecord).members.length).toBe(0);
      expect(rig.candidateFetches.A + rig.candidateFetches.B + rig.candidateFetches.D).toBe(
        fetchesBefore,
      );
      expect(rig.readLog.length).toBe(readsBefore);

      // After 31 minutes (old preview expired) + real disk SQLite reopen -> still uncheckedTodayCount=0!
      rig.setClockMs(baseMs + 31 * 60_000);
      rig.db.close();
      const rigReopen = createQuickImportHarness({
        dataDir: rig.dataDir,
        dbPath: rig.dbPath,
        clockMs: baseMs + 31 * 60_000,
        existingSheets: rig.sheetsByKey,
        existingMeta: rig.metaBySpreadsheet,
        existingWriteLog: rig.writeLog,
        skipInitialSync: true,
      });
      const grpAfterRestart = (
        (
          await rigReopen.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpAfterRestart?.uncheckedTodayCount).toBe(0);

      // Fresh preview AFTER completion MUST keep pending todo (unchecked=1) until stopped!
      rigReopen.setClockMs(baseMs + 32 * 60_000);
      const freshPrev = await rigReopen.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      const grpWithFresh = (
        (
          await rigReopen.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpWithFresh?.uncheckedTodayCount).toBe(1);
      await rigReopen.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: (freshPrev.body.job as QuickImportJobRecord).id, onlyIfUnconfirmed: true },
      });
      const grpAfterStopFresh = (
        (
          await rigReopen.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpAfterStopFresh?.uncheckedTodayCount).toBe(0);

      // Truncated completion on A (maxCount=1 -> candidateCount >= maxCount) MUST NOT clear unchecked on next preview
      rigReopen.groupsStore.recordPageCheckHistory({
        accountScope: rigReopen.accountScope,
        directoryId: seeded.dirId,
        pageId: pA.id,
        subBindingSignature: pA.subBindingSignature,
        bindingGeneration: pA.bindingGeneration,
        checkedAtMs: baseMs + 33 * 60_000,
        timeZone: 'Asia/Taipei',
        coverageStatus: 'truncated',
        checkedRecentDays: 7,
        checkedMaxCount: 30,
        addedCount: 0,
        candidateCount: 30,
        truncated: true,
        lastGroupJobId: 'trunc_job',
      });
      const grpAfterTrunc = (
        (
          await rigReopen.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpAfterTrunc?.uncheckedTodayCount).toBe(1);

      // Cross-day rollover (2026-12-16) makes all 4 pages unchecked again!
      rigReopen.setClockMs(Date.parse('2026-12-16T09:00:00+08:00'));
      const grpNextDay = (
        (
          await rigReopen.callRoute('GET', '/library/groups', {
            query: { directoryId: seeded.dirId },
          })
        ).body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(grpNextDay?.uncheckedTodayCount).toBe(4);
      rigReopen.db.close();
    }
  }, 20_000);

  it('Cross-Window Superseded Confirm Guard: rejects Case 05 empty-A & Case 06 full-covered with 409/0-reads/0-writes, allows Case 07 narrow 3d, and catches completion occurring during OAuth status await', async () => {
    // 1. Case 05 (empty-A same-scope completion, sheets unchanged) -> 409 GROUP_PLAN_SUPERSEDED, 0 reads, 0 writes, re-preview selects ONLY B & D, confirm writes ONLY B (2 writes), persists across disk reopen
    {
      const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
      const overrides: Record<string, ReturnType<typeof makeCandidatePost>[]> = {};
      const rig = createQuickImportHarness({ clockMs: baseMs, candidateOverrides: overrides });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      const pB = seeded.pageByKey.get('B');
      const pD = seeded.pageByKey.get('D');
      expect(pA && pB && pD).toBeTruthy();
      if (!pA || !pB || !pD) return;

      const oldPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const oldJob = oldPrev.body.job as QuickImportJobRecord;
      expect(oldJob.members.map((m) => m.pageId)).toEqual([pA.id, pB.id, pD.id]);

      rig.setClockMs(baseMs + 2000);
      overrides.A = [];
      const newAPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      const newAJob = newAPrev.body.job as QuickImportJobRecord;
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: newAJob.id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled(newAJob.id);
      expect(rig.writeLog.length).toBe(0);

      const readsBeforeConfirm = rig.readLog.length;
      const oldConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: oldJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: oldJob.optionsFingerprint,
          expectedPageIds: [pA.id, pB.id, pD.id],
        },
      });
      expect(oldConfirm.status).toBe(409);
      expect(oldConfirm.body.code).toBe('GROUP_PLAN_SUPERSEDED');
      expect(oldConfirm.body.supersededPageIds).toEqual([pA.id]);
      expect(oldConfirm.body.remainingPageIds).toEqual([pB.id, pD.id]);
      expect(oldConfirm.body.allCovered).toBe(false);
      expect(rig.readLog.length).toBe(readsBeforeConfirm);
      expect(rig.writeLog.length).toBe(0);
      const untouchedOld = rig.groupImportStore.getJob(rig.accountScope, oldJob.id);
      expect(untouchedOld?.confirmedAtMs).toBeNull();
      expect(untouchedOld?.status).toBe('previewed');
      expect(untouchedOld?.members.map((m) => m.pageId)).toEqual([pA.id, pB.id, pD.id]);

      // Re-preview remaining -> selects ONLY B & D -> explicit confirm writes ONLY B (subsheet + master = 2 writes)
      const freshPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const freshJob = freshPrev.body.job as QuickImportJobRecord;
      expect(freshJob.members.map((m) => m.pageId)).toEqual([pB.id, pD.id]);
      const freshConf = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: freshJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: freshJob.optionsFingerprint,
          expectedPageIds: [pB.id, pD.id],
        },
      });
      expect(freshConf.status).toBe(200);
      await rig.groupImportService.waitForJobSettled(freshJob.id);
      expect(rig.writeLog.map((w) => w.spreadsheetId)).toEqual(['mock_children_B', 'mock_master']);

      // Reopen disk SQLite -> verify check histories & B's 2 results persist
      rig.db.close();
      const rig2 = createQuickImportHarness({
        dataDir: rig.dataDir,
        dbPath: rig.dbPath,
        clockMs: baseMs + 5000,
        existingSheets: rig.sheetsByKey,
        existingMeta: rig.metaBySpreadsheet,
        existingWriteLog: rig.writeLog,
        skipInitialSync: true,
      });
      const groupsReopen = (
        (await rig2.callRoute('GET', '/library/groups', { query: { directoryId: seeded.dirId } }))
          .body.groups as WatchGroupRecord[]
      ).find((g) => g.id === seeded.group.id);
      expect(groupsReopen?.uncheckedTodayCount).toBe(0);
      const freshPosts = await rig2.callRoute('GET', '/library/posts', {
        query: { directoryId: seeded.dirId, groupJobId: freshJob.id, limit: '60', offset: '0' },
      });
      expect(
        (freshPosts.body.posts as Array<{ postId: string }>).map((p) => p.postId).sort(),
      ).toEqual(['#B02', '#B03']);
      rig2.db.close();
    }

    // 2. Full coverage (Case 06) -> 409 allCovered=true, 0 writes
    {
      const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
      const rig = createQuickImportHarness({ clockMs: baseMs });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const oldPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const oldJob = oldPrev.body.job as QuickImportJobRecord;

      rig.setClockMs(baseMs + 2000);
      const newPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const newJob = newPrev.body.job as QuickImportJobRecord;
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: newJob.id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled(newJob.id);
      const writesBefore = rig.writeLog.length;

      const oldConf = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: oldJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: oldJob.optionsFingerprint,
          expectedPageIds: oldJob.members.map((m) => m.pageId),
        },
      });
      expect(oldConf.status).toBe(409);
      expect(oldConf.body.code).toBe('GROUP_PLAN_SUPERSEDED');
      expect(oldConf.body.allCovered).toBe(true);
      expect(oldConf.body.remainingPageIds).toEqual([]);
      expect(rig.writeLog.length).toBe(writesBefore);
      expect(rig.groupImportStore.getJob(rig.accountScope, oldJob.id)?.confirmedAtMs).toBeNull();
      rig.db.close();
    }

    // 3. Narrow-scope control (Case 07: 3d empty-A does NOT invalidate 7d old plan)
    {
      const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
      const overrides: Record<string, ReturnType<typeof makeCandidatePost>[]> = {};
      const rig = createQuickImportHarness({ clockMs: baseMs, candidateOverrides: overrides });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;
      const oldPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const oldJob = oldPrev.body.job as QuickImportJobRecord;

      rig.setClockMs(baseMs + 2000);
      overrides.A = [];
      const narrowPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 3,
          maxCount: 30,
        },
      });
      const narrowJob = narrowPrev.body.job as QuickImportJobRecord;
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: narrowJob.id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled(narrowJob.id);

      const oldConf = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: oldJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: oldJob.optionsFingerprint,
          expectedPageIds: oldJob.members.map((m) => m.pageId),
        },
      });
      expect(oldConf.status).toBe(200);
      await rig.groupImportService.waitForJobSettled(oldJob.id);
      expect(rig.groupImportStore.getJob(rig.accountScope, oldJob.id)?.status).toBe('completed');
      expect(rig.writeLog.length).toBe(4);
      rig.db.close();
    }

    // 4. Race during async OAuth status await: new window completes A while old confirm waits for OAuth -> old confirm atomically rejects 409 / 0 writes!
    {
      const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
      const overrides: Record<string, ReturnType<typeof makeCandidatePost>[]> = {};
      const rig = createQuickImportHarness({ clockMs: baseMs, candidateOverrides: overrides });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;
      const oldPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'group_unchecked',
          groupId: seeded.group.id,
          recentDays: 7,
          maxCount: 30,
        },
      });
      const oldJob = oldPrev.body.job as QuickImportJobRecord;

      const rawHost = Reflect.get(rig.groupImportService, 'rawHost') as PluginHostSdk;
      const origStatus = rawHost.googleSheets.status.bind(rawHost.googleSheets);
      let armHold = true;
      let signalEntered: () => void = () => {};
      let releaseHold: () => void = () => {};
      const enteredOAuth = new Promise<void>((r) => {
        signalEntered = r;
      });
      const oauthGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      rawHost.googleSheets.status = async (...args) => {
        if (armHold) {
          armHold = false;
          signalEntered();
          await oauthGate;
        }
        return origStatus(...args);
      };

      // Start old confirm (will pause inside assertLiveAuthorizedAccountMatches!)
      const oldConfirmPromise = rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: oldJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: oldJob.optionsFingerprint,
          expectedPageIds: oldJob.members.map((m) => m.pageId),
        },
      });
      await enteredOAuth;

      // While old confirm awaits OAuth, new window completes A (same scope, emptyA, 0 writes)
      rig.setClockMs(baseMs + 2000);
      overrides.A = [];
      const raceNewPrev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      const raceNewJob = raceNewPrev.body.job as QuickImportJobRecord;
      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: raceNewJob.id, confirmSandboxTarget: true },
      });
      await rig.groupImportService.waitForJobSettled(raceNewJob.id);

      // Now release old confirm's OAuth await -> MUST immediately fail 409 GROUP_PLAN_SUPERSEDED with 0 writes!
      const readsBeforeRelease = rig.readLog.length;
      releaseHold();
      const oldRes = await oldConfirmPromise;
      expect(oldRes.status).toBe(409);
      expect(oldRes.body.code).toBe('GROUP_PLAN_SUPERSEDED');
      expect(oldRes.body.supersededPageIds).toEqual([pA.id]);
      expect(rig.readLog.length).toBe(readsBeforeRelease);
      expect(rig.writeLog.length).toBe(0);
      expect(rig.groupImportStore.getJob(rig.accountScope, oldJob.id)?.confirmedAtMs).toBeNull();
      rig.db.close();
    }
  }, 25_000);

  it('Master writeback P2 timestamps: first confirm, lost-ack read-only reconcile, and master-only retry record live clock after final readback', async () => {
    // 1) First confirm: advance clock across pre-check (+300ms x3), write (+361ms), and readback (+300ms)
    {
      const baseMs = Date.parse('2026-12-16T10:00:00+08:00');
      const rig = createQuickImportHarness({
        clockMs: baseMs,
        candidateOverrides: {
          A: [makeCandidatePost('youtube', 'A', '#001Ab', '2026-12-15T12:00:00+08:00', 300)],
        },
      });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;

      const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'single_page',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      const job = prev.body.job as QuickImportJobRecord;
      const rawHost = Reflect.get(rig.writeService, 'rawHost') as PluginHostSdk;
      const gs = rawHost.googleSheets;
      let sentAt: number | null = null;
      let replyAt: number | null = null;
      let lastReadAt: number | null = null;

      const origMeta = gs.getSpreadsheetMeta.bind(gs);
      gs.getSpreadsheetMeta = async (...args) => {
        const res = await origMeta(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 300);
          if (replyAt !== null) lastReadAt = rig.getClockMs();
        }
        return res;
      };
      const origReadRanges = gs.readRanges.bind(gs);
      gs.readRanges = async (...args) => {
        const res = await origReadRanges(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 300);
          if (replyAt !== null) lastReadAt = rig.getClockMs();
        }
        return res;
      };
      const origBatchUpdate = gs.batchUpdateCells.bind(gs);
      gs.batchUpdateCells = async (...args) => {
        if (args[0] === 'mock_master') sentAt = rig.getClockMs();
        const res = await origBatchUpdate(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 361);
          replyAt = rig.getClockMs();
        }
        return res;
      };

      const conf = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      expect(conf.status).toBe(200);
      const settled = await rig.groupImportService.waitForJobSettled(job.id);
      expect(settled?.status).toBe('completed');
      const batchId = settled?.members[0]?.executionBatchId ?? '';
      const masterIntent = rig.writeStore
        .listBatchIntents(rig.accountScope, batchId)
        .find((i) => i.targetKind === 'master_update');
      expect(masterIntent?.status).toBe('confirmed');
      expect(sentAt).not.toBeNull();
      expect(replyAt).not.toBeNull();
      expect(lastReadAt).not.toBeNull();
      expect((replyAt ?? 0) > (sentAt ?? 0)).toBe(true);
      expect((lastReadAt ?? 0) >= (replyAt ?? 0)).toBe(true);
      expect((masterIntent?.confirmedAtMs ?? 0) >= (lastReadAt ?? 0)).toBe(true);
      expect((masterIntent?.updatedAtMs ?? 0) >= (lastReadAt ?? 0)).toBe(true);
      expect(rig.writeLog.filter((w) => w.spreadsheetId === 'mock_master').length).toBe(1);
      rig.db.close();
    }

    // 2) Lost-ack read-only reconcile: master write succeeds remotely then throws -> reconcile settles with live clock after read-only verify (0 extra writes)
    {
      const baseMs = Date.parse('2026-12-16T11:00:00+08:00');
      const rig = createQuickImportHarness({
        clockMs: baseMs,
        candidateOverrides: {
          A: [makeCandidatePost('youtube', 'A', '#001Ab', '2026-12-15T12:00:00+08:00', 300)],
        },
      });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;

      const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'single_page',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 30,
        },
      });
      const job = prev.body.job as QuickImportJobRecord;
      const rawHost = Reflect.get(rig.writeService, 'rawHost') as PluginHostSdk;
      const gs = rawHost.googleSheets;
      const origBatchUpdate = gs.batchUpdateCells.bind(gs);
      let failOnce = true;
      gs.batchUpdateCells = async (...args) => {
        const res = await origBatchUpdate(...args);
        if (args[0] === 'mock_master' && failOnce) {
          failOnce = false;
          rig.setClockMs(rig.getClockMs() + 500);
          throw Error('SIMULATED_LOST_ACK_AFTER_MASTER_WRITE');
        }
        return res;
      };

      await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: { jobId: job.id, confirmSandboxTarget: true },
      });
      const partialJob = await rig.groupImportService.waitForJobSettled(job.id);
      const batchId = partialJob?.members[0]?.executionBatchId ?? '';
      const unknownIntent = rig.writeStore
        .listBatchIntents(rig.accountScope, batchId)
        .find((i) => i.targetKind === 'master_update');
      expect(unknownIntent?.status).toBe('submitted_unknown');

      // Advance clock during reconcile read-only master verification
      const writesBeforeReconcile = rig.writeLog.length;
      const reconcileStart = rig.getClockMs() + 1000;
      rig.setClockMs(reconcileStart);
      let lastVerifyReadAt = reconcileStart;
      const origReadRanges = gs.readRanges.bind(gs);
      gs.readRanges = async (...args) => {
        const res = await origReadRanges(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 450);
          lastVerifyReadAt = rig.getClockMs();
        }
        return res;
      };

      const rec = await rig.callRoute('POST', '/library/quick-import/reconcile', {
        body: { jobId: job.id },
      });
      expect(rec.status).toBe(200);
      expect(rig.writeLog.length).toBe(writesBeforeReconcile);
      const settledIntent = rig.writeStore
        .listBatchIntents(rig.accountScope, batchId)
        .find((i) => i.targetKind === 'master_update');
      expect(settledIntent?.status).toBe('confirmed');
      expect(lastVerifyReadAt > reconcileStart).toBe(true);
      expect((settledIntent?.confirmedAtMs ?? 0) >= lastVerifyReadAt).toBe(true);
      expect((settledIntent?.updatedAtMs ?? 0) >= lastVerifyReadAt).toBe(true);
      rig.db.close();
    }

    // 3) Master-only retry: initial master fails before write -> retryMasterWriteback advances clock across pre-check, write, readback
    {
      const baseMs = Date.parse('2026-12-16T12:00:00+08:00');
      const rig = createQuickImportHarness({
        clockMs: baseMs,
        candidateOverrides: {
          A: [makeCandidatePost('youtube', 'A', '#001Ab', '2026-12-15T12:00:00+08:00', 300)],
        },
      });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pA = seeded.pageByKey.get('A');
      expect(pA).toBeTruthy();
      if (!pA) return;

      const standaloneOpts = buildQuickImportUpdateOptions(7, 30);
      const prev = await rig.callRoute('POST', '/library/write/preview', {
        body: {
          pageId: pA.id,
          options: standaloneOpts,
          preparePlan: true,
        },
      });
      expect(prev.status).toBe(200);
      const previewBatchId = (prev.body.batch as { id: string }).id;
      const rawHost = Reflect.get(rig.writeService, 'rawHost') as PluginHostSdk;
      const gs = rawHost.googleSheets;
      const origReadRanges = gs.readRanges.bind(gs);
      let failMasterPrecheckOnce = true;
      gs.readRanges = async (...args) => {
        if (args[0] === 'mock_master' && failMasterPrecheckOnce) {
          failMasterPrecheckOnce = false;
          throw Error('TEMP_MASTER_READ_TIMEOUT');
        }
        return origReadRanges(...args);
      };

      const execRes = await rig.callRoute('POST', '/library/write/start', {
        body: {
          pageId: pA.id,
          options: standaloneOpts,
          previewBatchId,
          confirmSandboxTarget: true,
        },
      });
      expect(execRes.status).toBe(200);
      const batchId = (execRes.body.batch as { id: string }).id;
      await rig.writeService.waitForBatchSettled(batchId);
      expect(rig.writeStore.getBatch(rig.accountScope, batchId)?.subsheetStatus).toBe('confirmed');
      expect(rig.writeStore.getBatch(rig.accountScope, batchId)?.masterStatus).not.toBe(
        'confirmed',
      );
      const subWritesBeforeRetry = rig.writeLog.filter(
        (w) => w.spreadsheetId !== 'mock_master',
      ).length;

      const retryStart = rig.getClockMs() + 2000;
      rig.setClockMs(retryStart);
      let retryReplyAt: number | null = null;
      let retryLastReadAt: number | null = null;
      gs.readRanges = async (...args) => {
        const res = await origReadRanges(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 300);
          if (retryReplyAt !== null) retryLastReadAt = rig.getClockMs();
        }
        return res;
      };
      const origBatchUpdate = gs.batchUpdateCells.bind(gs);
      gs.batchUpdateCells = async (...args) => {
        const res = await origBatchUpdate(...args);
        if (args[0] === 'mock_master') {
          rig.setClockMs(rig.getClockMs() + 361);
          retryReplyAt = rig.getClockMs();
        }
        return res;
      };

      const retryRes = await rig.callRoute('POST', '/library/write/retry-master', {
        body: { batchId },
      });
      expect(retryRes.status).toBe(200);
      expect(rig.writeStore.getBatch(rig.accountScope, batchId)?.status).toBe('completed');
      expect(rig.writeLog.filter((w) => w.spreadsheetId !== 'mock_master').length).toBe(
        subWritesBeforeRetry,
      );
      expect(rig.writeLog.filter((w) => w.spreadsheetId === 'mock_master').length).toBe(1);
      const retryIntent = rig.writeStore
        .listBatchIntents(rig.accountScope, batchId)
        .find((i) => i.targetKind === 'master_update');
      expect(retryIntent?.status).toBe('confirmed');
      expect(retryLastReadAt).not.toBeNull();
      expect((retryLastReadAt ?? 0) > retryStart).toBe(true);
      expect((retryIntent?.confirmedAtMs ?? 0) >= (retryLastReadAt ?? 0)).toBe(true);
      expect((retryIntent?.updatedAtMs ?? 0) >= (retryLastReadAt ?? 0)).toBe(true);
      rig.db.close();
    }
  }, 25_000);

  it('T0 safety: extractSinglePagePostsLive rejects ERROR / NOT_SUPPORTED / LOGIN_REQUIRED / aborted instead of misreporting 0 new posts', async () => {
    const { extractSinglePagePostsLive } =
      await import('../plugins/post-exporter/server/library-write-helpers.js');
    const rig = createQuickImportHarness();
    const seeded = await rig.seedDirectoryAndWatchGroup();
    const pA = seeded.pageByKey.get('A');
    expect(pA).toBeTruthy();
    if (!pA) return;

    const rawHost = Reflect.get(rig.writeService, 'rawHost') as PluginHostSdk;
    const reserved: string[] = [];
    const released: string[] = [];
    const testHost: PluginHostSdk = {
      ...rawHost,
      profiles: {
        list: async () => [
          {
            id: 't0_prof',
            name: 'T0',
            online: true,
            readyForTasks: true,
            supportsTabWorkers: false,
            supportsAgentBrowser: true,
          },
        ],
      },
      workboard: {
        ...rawHost.workboard,
        tryReserve: async (ids) => {
          reserved.push(...ids);
          return { reservedIds: [...ids], busyIds: [] };
        },
        releaseReservation: (ids) => {
          released.push(...ids);
        },
        runSoldier: async (_carrierId, work) => {
          try {
            const value = await work({
              signal: new AbortController().signal,
              heartbeat: () => {},
            } as never);
            return { ok: true as const, value };
          } catch (err) {
            return {
              ok: false as const,
              aborted: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        withSession: async (options, fn) =>
          fn({
            profileId: options.profileId,
            execute: async () => {
              throw Error('UNUSED');
            },
          } as never),
      },
    };

    const runWithStatus = async (status: 'ERROR' | 'NOT_SUPPORTED' | 'LOGIN_REQUIRED') => {
      const mockRunner = {
        getAdapter: () => ({
          platform: pA.platform,
          phase: 1 as const,
          enabled: true,
          extract: async () => ({
            status,
            posts: [],
            errorMessage: `SIMULATED_${status}`,
            warnings: [],
          }),
        }),
        resolveProfilesForPlatform: async () => ({
          profiles: ['t0_prof'],
          configuredButOffline: false,
        }),
      };
      await expect(
        extractSinglePagePostsLive({
          rawHost: testHost,
          jobRunner: mockRunner as never,
          page: pA,
          options: buildQuickImportUpdateOptions(7, 3),
          signal: new AbortController().signal,
          nowMs: rig.getClockMs(),
          onFound: () => {},
        }),
      ).rejects.toThrow(`SIMULATED_${status}`);
    };

    await runWithStatus('ERROR');
    await runWithStatus('NOT_SUPPORTED');
    await runWithStatus('LOGIN_REQUIRED');
    expect(reserved.length).toBe(3);
    expect(released.length).toBe(3);
    rig.db.close();
  }, 15_000);

  it('T1.2 Group B: partial expiry confirms valid remaining B only (preserving A history), clicked-then-expired & all-expired reject 409 with 0 writes, and subset while both valid rejects 409', async () => {
    const baseMs = Date.parse('2026-12-15T10:00:00+08:00');
    const rig = createQuickImportHarness({ clockMs: baseMs });
    const seeded = await rig.seedDirectoryAndWatchGroup();
    const pA = seeded.pageByKey.get('A');
    const pB = seeded.pageByKey.get('B');
    expect(pA && pB).toBeTruthy();
    if (!pA || !pB) return;

    // 1. Staggered preview: A expires 120s earlier than B
    let fetchCount = 0;
    rig.setFetchGate(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        rig.setClockMs(rig.getClockMs() + 120_000);
      }
    });
    const prevRes = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: seeded.dirId,
        mode: 'manual_selection',
        pageIds: [pA.id, pB.id],
        recentDays: 7,
        maxCount: 30,
      },
    });
    expect(prevRes.status).toBe(200);
    expect(typeof prevRes.body.serverNowMs).toBe('number');
    const job = prevRes.body.job as QuickImportJobRecord;
    const expA = job.members[0]?.previewExpiresAtMs ?? 0;
    const expB = job.members[1]?.previewExpiresAtMs ?? 0;
    expect(expB - expA).toBe(120_000);

    // 2. While BOTH A and B are still valid: submitting subset [B] MUST reject 409 (0 writes, unconfirmed)
    const subWhileBothValid = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
        expectedPageIds: [pB.id],
      },
    });
    expect(subWhileBothValid.status).toBe(409);
    expect(subWhileBothValid.body.code).toBe('GROUP_MEMBER_LIST_MISMATCH');
    expect(rig.writeLog.length).toBe(0);
    expect(rig.groupImportStore.getJob(rig.accountScope, job.id)?.confirmedAtMs).toBeNull();

    // 3. Clicked-then-expired: user submits [A, B], clock advances past expA during async OAuth check -> MUST reject 409 without auto-shrinking!
    const rawHost = Reflect.get(rig.groupImportService, 'rawHost') as PluginHostSdk;
    const origStatus = rawHost.googleSheets.status.bind(rawHost.googleSheets);
    let advanceOnce = true;
    rawHost.googleSheets.status = async (...args) => {
      if (advanceOnce) {
        advanceOnce = false;
        rig.setClockMs(expA + 60_000);
      }
      return origStatus(...args);
    };
    const clickedThenExpired = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
        expectedPageIds: [pA.id, pB.id],
      },
    });
    rawHost.googleSheets.status = origStatus;
    expect(clickedThenExpired.status).toBe(409);
    expect(clickedThenExpired.body.code).toBe('GROUP_MEMBER_LIST_MISMATCH');
    expect(String(clickedThenExpired.body.error)).toContain('已过期');
    expect(rig.writeLog.length).toBe(0);
    expect(rig.groupImportStore.getJob(rig.accountScope, job.id)?.confirmedAtMs).toBeNull();

    // 4. T1.3 Group C: Now A is expired (-60s) and B is valid (+60s).
    // 4a. Omitting expectedPageIds MUST reject 409 (never silently shrink to B!), 0 writes, both A & B histories untouched.
    const oldHistoryA = rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pA.id);
    const oldHistoryB = rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pB.id);
    const omittedOnShrunk = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
      },
    });
    expect(omittedOnShrunk.status).toBe(409);
    expect(omittedOnShrunk.body.code).toBe('GROUP_MEMBER_LIST_MISMATCH');
    expect(rig.writeLog.length).toBe(0);
    expect(rig.groupImportStore.getJob(rig.accountScope, job.id)?.confirmedAtMs).toBeNull();
    expect(rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pA.id)).toEqual(
      oldHistoryA,
    );
    expect(rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pB.id)).toEqual(
      oldHistoryB,
    );

    // 4b. Empty expectedPageIds: [] MUST also reject 409 with 0 writes.
    const emptyListOnShrunk = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
        expectedPageIds: [],
      },
    });
    expect(emptyListOnShrunk.status).toBe(409);
    expect(emptyListOnShrunk.body.code).toBe('GROUP_MEMBER_LIST_MISMATCH');
    expect(rig.writeLog.length).toBe(0);

    // 4c. Subsequent explicit valid list [B] succeeds 200,
    // marks A expired (leaving A's yesterday history untouched), writes ONLY B child + master!
    const partialConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job.optionsFingerprint,
        expectedPageIds: [pB.id],
      },
    });
    expect(partialConfirm.status).toBe(200);
    await rig.groupImportService.waitForJobSettled(job.id);
    const settled = rig.groupImportStore.getJob(rig.accountScope, job.id);
    expect(settled?.members.map((m) => m.status)).toEqual(['expired', 'completed']);
    expect(rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pA.id)).toEqual(
      oldHistoryA,
    );
    expect(
      rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pB.id)?.addedCount,
    ).toBe(2);
    expect(rig.writeLog.map((w) => w.spreadsheetId)).toEqual(['mock_children_B', 'mock_master']);

    // 5. All expired: create a second plan, advance past ALL expiries -> confirm MUST reject 409 PREVIEW_EXPIRED with 0 writes!
    rig.setFetchGate(null);
    const prev2 = await rig.callRoute('POST', '/library/quick-import/preview', {
      body: {
        directoryId: seeded.dirId,
        mode: 'manual_selection',
        pageIds: [pA.id],
        recentDays: 7,
        maxCount: 30,
      },
    });
    const job2 = prev2.body.job as QuickImportJobRecord;
    const exp2 = job2.members[0]?.previewExpiresAtMs ?? 0;
    rig.setClockMs(exp2 + 10_000);
    const writesBeforeAllExp = rig.writeLog.length;
    const allExpConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
      body: {
        jobId: job2.id,
        confirmSandboxTarget: true,
        optionsFingerprint: job2.optionsFingerprint,
        expectedPageIds: [pA.id],
      },
    });
    expect(allExpConfirm.status).toBe(409);
    expect(allExpConfirm.body.code).toBe('PREVIEW_EXPIRED');
    expect(rig.writeLog.length).toBe(writesBeforeAllExp);
    expect(rig.groupImportStore.getJob(rig.accountScope, job2.id)?.confirmedAtMs).toBeNull();
    rig.db.close();
  }, 15_000);

  it('FB Page Attribution: pure in-memory confirm verifies exact appended IDs & master count, blocks enrichment/resume leakage, isolates all-conflict & watch-group mixed plans, and preserves controls', async () => {
    const ownerA = '999000000000001';
    const ownerB = '999000000000003';
    const ownerC = '999000000000005';
    const other = '999000000000002';
    const urlA = `https://www.facebook.com/profile.php?id=${ownerA}#`;
    const urlB = `https://www.facebook.com/people/%E4%B8%93%E9%A1%B5B/${ownerB}/`;
    const urlC = `https://www.facebook.com/profile.php?id=${ownerC}`;
    const urlVanity = 'https://www.facebook.com/VanityNoNumericId';

    const makeFbCandidate = (
      pageKey: string,
      postId: string,
      sourceUrl: string,
      authorId: string,
      linkOwnerId: string | null,
      opts?: { reel?: boolean; originType?: '原创贴' | '转贴' },
    ): UnifiedPostRecord => ({
      ...makeCandidatePost('facebook', pageKey, postId, '2026-12-15T09:00:00+08:00'),
      sourceUrl,
      authorId,
      authorName: '同名专页',
      originType: opts?.originType ?? '原创贴',
      postType: opts?.reel ? '短视频' : '图文',
      postUrl: opts?.reel
        ? `https://www.facebook.com/reel/777000${postId.slice(-6)}/`
        : linkOwnerId
          ? `https://www.facebook.com/permalink.php?story_fbid=pfbid${postId}&id=${linkOwnerId}`
          : `https://www.facebook.com/posts/${postId}`,
    });

    const ownReelA = makeFbCandidate('A', '888000000000001', urlA, ownerA, ownerA, { reel: true });
    const foreignA = makeFbCandidate('A', '888000000000002', urlA, other, other);
    const ownPhotoA = makeFbCandidate('A', '888000000000003', urlA, ownerA, ownerA);
    const foreignOnlyB = makeFbCandidate('B', '888000000000004', urlB, ownerB, other);
    const ownRepostC = makeFbCandidate('C', '888000000000005', urlC, ownerC, ownerC, {
      originType: '转贴',
    });
    const vanityForeignD = makeFbCandidate('D', '888000000000006', urlVanity, other, other);
    const missingAuthorReelA = makeFbCandidate('A', '888000000000007', urlA, '', null, {
      reel: true,
    });

    // 1. Single-page mixed plan: cancel leaves 0 writes & unchanged history; confirm in pure memory appends ONLY exact verified IDs and master count = '2', coverage NOT complete!
    {
      const rig = createQuickImportHarness({
        pageMutations: (ps) =>
          ps.map((p) =>
            p.key === 'A' ? { ...p, platform: 'Facebook', name: '同名专页', existing: [] } : p,
          ),
        candidateOverrides: { 同名专页: [ownReelA, foreignA, ownPhotoA] },
      });
      // Replace page A's URL in mock master sheet before seeding so sync reads exact numeric Facebook URL
      const masterTable = rig.sheetsByKey.get('mock_master:目录');
      expect(masterTable).toBeTruthy();
      if (masterTable && masterTable.formattedRows[1]) {
        masterTable.formattedRows[1][2] = urlA;
        masterTable.formulaRows[1][2] = urlA;
      }
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pages = rig.libraryStore.listPages({
        accountScope: rig.accountScope,
        directoryId: seeded.dirId,
      });
      const pA = pages.find((p) => p.pageUrl === urlA);
      expect(pA).toBeTruthy();
      if (!pA) return;
      const historyBefore = rig.groupsStore.getPageCheckHistory(
        rig.accountScope,
        seeded.dirId,
        pA.id,
      );

      // 1a) Preview & Cancel
      const prevCancel = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'single_page',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 3,
        },
      });
      expect(prevCancel.status).toBe(200);
      const cancelJob = prevCancel.body.job as QuickImportJobRecord;
      expect(cancelJob.members[0]?.candidateCount).toBe(3);
      expect(cancelJob.members[0]?.plannedAppendCount).toBe(2);
      expect(cancelJob.members[0]?.conflictCount).toBe(1);
      expect(cancelJob.members[0]?.previewConflicts?.[0]?.kind).toBe('PAGE_ATTRIBUTION_CONFLICT');
      expect(cancelJob.members[0]?.previewConflicts?.[0]?.postId).toBe('888000000000002');
      const stopRes = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: cancelJob.id, onlyIfUnconfirmed: true },
      });
      expect(stopRes.status).toBe(200);
      expect(rig.writeLog.length).toBe(0);
      expect(rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pA.id)).toEqual(
        historyBefore,
      );

      // 1b) Preview & Confirm on pure in-memory sheet -> inspect EXACT appended IDs & master post count!
      const prevConfirm = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'single_page',
          pageIds: [pA.id],
          recentDays: 7,
          maxCount: 3,
        },
      });
      const confirmJob = prevConfirm.body.job as QuickImportJobRecord;
      const confirmRes = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: confirmJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: confirmJob.optionsFingerprint,
          expectedPageIds: [pA.id],
        },
      });
      expect(confirmRes.status).toBe(200);
      await rig.groupImportService.waitForJobSettled(confirmJob.id);

      const subA = rig.sheetsByKey.get('mock_children_A:贴文库');
      const subAppendedIds = (subA?.formattedRows.slice(1) ?? []).map((r) => r[0]);
      expect(subAppendedIds).toEqual(['888000000000001', '888000000000003']);
      expect(subAppendedIds).not.toContain('888000000000002');
      // Master row post count MUST be '2' (NOT '3')
      expect(masterTable?.formattedRows[1]?.[5]).toBe('2');
      // Quick-import results ("本次新增") contains ONLY the 2 verified IDs
      const settledJob = rig.groupImportStore.getJob(rig.accountScope, confirmJob.id);
      const resultIds = rig.groupImportStore
        .listConfirmedResults(rig.accountScope, confirmJob.id)
        .map((r) => r.postId);
      expect(resultIds).toEqual(['888000000000001', '888000000000003']);
      expect(settledJob?.members[0]?.confirmedAppendCount).toBe(2);
      expect(settledJob?.members[0]?.conflictCount).toBe(1);
      // Unresolved conflict MUST NOT mark today's coverage as complete!
      expect(rig.groupsStore.getPageCheckHistory(rig.accountScope, seeded.dirId, pA.id)).toEqual(
        historyBefore,
      );
      expect(rig.getEnrichCalls()).toBe(0);

      // 1c) Auto-enrichment isolation: untranslated mixed posts only send 2 verified items (NEVER foreign!), and all-conflict invokes 0 enrichment calls + blocks start!
      const rigEnrichMixed = createQuickImportHarness({
        pageMutations: (ps) =>
          ps.map((p) =>
            p.key === 'A' ? { ...p, platform: 'Facebook', name: '同名专页', existing: [] } : p,
          ),
        candidateOverrides: {
          同名专页: [
            { ...ownReelA, contentText: 'NEED_ZH_1', contentTextTranslated: '' },
            { ...foreignA, contentText: 'NEED_ZH_FOREIGN', contentTextTranslated: '' },
            { ...ownPhotoA, contentText: 'NEED_ZH_3', contentTextTranslated: '' },
          ],
        },
      });
      const mTable2 = rigEnrichMixed.sheetsByKey.get('mock_master:目录');
      if (mTable2?.formattedRows[1]) {
        mTable2.formattedRows[1][2] = urlA;
        mTable2.formulaRows[1][2] = urlA;
      }
      const seeded2 = await rigEnrichMixed.seedDirectoryAndWatchGroup();
      const pA2 = rigEnrichMixed.libraryStore
        .listPages({ accountScope: rigEnrichMixed.accountScope, directoryId: seeded2.dirId })
        .find((p) => p.pageUrl === urlA);
      expect(pA2).toBeTruthy();
      if (pA2) {
        const ep = await rigEnrichMixed.writeService.previewSinglePageUpdate({
          accountScope: rigEnrichMixed.accountScope,
          pageId: pA2.id,
          preparePlan: true,
          options: {
            recentDays: 7,
            maxCount: 3,
            duplicatePolicy: 'skip',
            enrich: {
              translateText: true,
              ocrImages: false,
              translateOcr: false,
              transcribeAudio: false,
              rehostImages: false,
              targetLang: 'zh-CN',
            },
          },
        });
        expect(ep.batch.telemetry.enrich.translateTotal).toBe(2);
        expect(ep.preview.newAppendCount).toBe(2);
        expect(ep.preview.conflictCount).toBe(1);
      }
      rigEnrichMixed.db.close();

      // 1d) All-conflict enrichment & start block: 0 enrich calls, startSinglePageUpdateAsync rejects PAGE_ATTRIBUTION_CONFLICT_BLOCKED
      const rigAllForeign = createQuickImportHarness({
        pageMutations: (ps) =>
          ps.map((p) =>
            p.key === 'A' ? { ...p, platform: 'Facebook', name: '同名专页', existing: [] } : p,
          ),
        candidateOverrides: {
          同名专页: [{ ...foreignA, contentText: 'NEED_ZH_FOREIGN', contentTextTranslated: '' }],
        },
      });
      const mTableAF = rigAllForeign.sheetsByKey.get('mock_master:目录');
      if (mTableAF?.formattedRows[1]) {
        mTableAF.formattedRows[1][2] = urlA;
        mTableAF.formulaRows[1][2] = urlA;
      }
      const seededAF = await rigAllForeign.seedDirectoryAndWatchGroup();
      const pAF = rigAllForeign.libraryStore
        .listPages({ accountScope: rigAllForeign.accountScope, directoryId: seededAF.dirId })
        .find((p) => p.pageUrl === urlA);
      expect(pAF).toBeTruthy();
      if (pAF) {
        const epAF = await rigAllForeign.writeService.previewSinglePageUpdate({
          accountScope: rigAllForeign.accountScope,
          pageId: pAF.id,
          preparePlan: true,
          options: {
            recentDays: 7,
            maxCount: 3,
            duplicatePolicy: 'skip',
            enrich: {
              translateText: true,
              ocrImages: false,
              translateOcr: false,
              transcribeAudio: false,
              rehostImages: false,
              targetLang: 'zh-CN',
            },
          },
        });
        expect(rigAllForeign.getEnrichCalls()).toBe(0);
        expect(epAF.preview.newAppendCount).toBe(0);
        expect(epAF.preview.conflictCount).toBe(1);
        await expect(
          rigAllForeign.writeService.startSinglePageUpdateAsync({
            accountScope: rigAllForeign.accountScope,
            pageId: pAF.id,
            previewBatchId: epAF.batch.id,
            confirmSandboxTarget: true,
            options: {
              recentDays: 7,
              maxCount: 3,
              duplicatePolicy: 'skip',
              enrich: {
                translateText: true,
                ocrImages: false,
                translateOcr: false,
                transcribeAudio: false,
                rehostImages: false,
                targetLang: 'zh-CN',
              },
            },
          }),
        ).rejects.toThrow(/PAGE_ATTRIBUTION_CONFLICT_BLOCKED/);
      }
      rigAllForeign.db.close();
      rig.db.close();
    }

    // 2. Watch-group mixed plan: A (mixed 2+1), B (all-conflict 0+1 via /people/name/id/), C (normal repost 1+0), D (vanity control 1+0)
    {
      const rig = createQuickImportHarness({
        pageMutations: (ps) =>
          ps.map((p) =>
            p.key === 'A' || p.key === 'B' || p.key === 'C' || p.key === 'D'
              ? { ...p, platform: 'Facebook', name: p.key, existing: [] }
              : p,
          ),
        candidateOverrides: {
          A: [ownReelA, foreignA, ownPhotoA, missingAuthorReelA],
          B: [foreignOnlyB],
          C: [ownRepostC],
          D: [vanityForeignD],
        },
      });
      const masterTable = rig.sheetsByKey.get('mock_master:目录');
      const setMasterUrl = (rowIdx: number, nextUrl: string) => {
        if (masterTable?.formattedRows[rowIdx]) {
          masterTable.formattedRows[rowIdx][2] = nextUrl;
          masterTable.formulaRows[rowIdx][2] = nextUrl;
        }
      };
      setMasterUrl(1, urlA);
      setMasterUrl(2, urlB);
      setMasterUrl(3, urlC);
      setMasterUrl(4, urlVanity);

      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pages = rig.libraryStore.listPages({
        accountScope: rig.accountScope,
        directoryId: seeded.dirId,
      });
      const pA = pages.find((p) => p.pageUrl === urlA);
      const pB = pages.find((p) => p.pageUrl === urlB);
      const pC = pages.find((p) => p.pageUrl === urlC);
      const pD = pages.find((p) => p.pageUrl === urlVanity);
      expect(pA && pB && pC && pD).toBeTruthy();
      if (!pA || !pB || !pC || !pD) return;

      const prevGrp = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pA.id, pB.id, pC.id, pD.id],
          recentDays: 7,
          maxCount: 10,
        },
      });
      expect(prevGrp.status).toBe(200);
      const gJob = prevGrp.body.job as QuickImportJobRecord;
      expect(gJob.members.map((m) => [m.status, m.plannedAppendCount, m.conflictCount])).toEqual([
        ['previewed', 3, 1], // A: ownReelA + ownPhotoA + missingAuthorReelA (unverifiable control), foreignA conflicted
        ['conflict', 0, 1], // B: all-conflict (/people/name/id/ caught permalink owner mismatch)
        ['previewed', 1, 0], // C: normal repost preserved!
        ['previewed', 1, 0], // D: vanity URL control (no false conflict)
      ]);

      const confGrp = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: gJob.id,
          confirmSandboxTarget: true,
          optionsFingerprint: gJob.optionsFingerprint,
          expectedPageIds: [pA.id, pC.id, pD.id],
        },
      });
      expect(confGrp.status).toBe(200);
      await rig.groupImportService.waitForJobSettled(gJob.id);

      // Verify exact per-sheet IDs & master counts
      expect(
        (rig.sheetsByKey.get('mock_children_A:贴文库')?.formattedRows.slice(1) ?? []).map(
          (r) => r[0],
        ),
      ).toEqual(['888000000000001', '888000000000003', '888000000000007']);
      expect(
        (rig.sheetsByKey.get('mock_children_B:贴文库')?.formattedRows.slice(1) ?? []).map(
          (r) => r[0],
        ),
      ).toEqual([]);
      expect(
        (rig.sheetsByKey.get('mock_children_C:贴文库')?.formattedRows.slice(1) ?? []).map(
          (r) => r[0],
        ),
      ).toEqual(['888000000000005']);
      expect(
        (rig.sheetsByKey.get('mock_children_D:贴文库')?.formattedRows.slice(1) ?? []).map(
          (r) => r[0],
        ),
      ).toEqual(['888000000000006']);
      expect(masterTable?.formattedRows[1]?.[5]).toBe('3'); // A
      expect(masterTable?.formattedRows[2]?.[5]).toBe('0'); // B untouched!
      expect(masterTable?.formattedRows[3]?.[5]).toBe('1'); // C repost!
      expect(masterTable?.formattedRows[4]?.[5]).toBe('1'); // D vanity control!

      // 3. Resume chunk protection: planned append intent carrying a foreign row MUST be blocked with 0 writes!
      const forgedBatch = rig.writeStore.createBatch({
        accountScope: rig.accountScope,
        directoryId: seeded.dirId,
        pageId: pB.id,
        pageName: pB.pageName,
        platform: 'facebook',
        mode: 'single_page_update',
        status: 'paused',
        currentStage: 'write_subsheet',
        target: {
          directoryId: seeded.dirId,
          directoryName: FIXTURE.directory,
          masterSpreadsheetId: 'mock_master',
          masterSheetGid: 0,
          masterSheetName: '目录',
          masterRowNumber: pB.sheetRowNumber,
          pageId: pB.id,
          pageName: pB.pageName,
          platform: 'facebook',
          subSpreadsheetId: pB.subSheetSpreadsheetId,
          subSheetGid: pB.subSheetGid ?? 102,
          subSheetTitle: '贴文库',
          headerSignature: '',
          matchedColumns: [],
        },
        bindingGuardJson: JSON.stringify({
          accountScope: rig.accountScope,
          directoryId: seeded.dirId,
          pageId: pB.id,
          subSheetSpreadsheetId: pB.subSheetSpreadsheetId,
          subSheetGid: pB.subSheetGid ?? 102,
          subBindingSignature: pB.subBindingSignature,
          bindingGeneration: pB.bindingGeneration,
        }),
        filterScope: {
          recentDays: 7,
          maxCount: 3,
          minLikes: 0,
          onlyReels: false,
          duplicatePolicy: 'skip',
          isPartialScope: true,
        },
        preview: null,
        telemetry: {
          stages: [],
          totalSteps: 5,
          currentStepNumber: 4,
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
          totalChunks: 1,
          submittedRows: 0,
          confirmedRows: 0,
          unsubmittedChunks: 1,
          unsubmittedRows: 1,
          unconfirmedChunks: 0,
          conflictChunks: 0,
          failedChunks: 0,
          crawlCompleted: true,
          conflictCount: 0,
          quarantineCount: 0,
          sheetsReadCount: 0,
          sheetsWriteCount: 0,
          backoffRetryCount: 0,
          waitingReason: null,
          waitingSinceMs: null,
          pauseRequested: true,
          isPartialFilterScope: true,
        },
        nowMs: rig.getClockMs(),
      });
      rig.writeStore.createIntent({
        batchId: forgedBatch.id,
        accountScope: rig.accountScope,
        targetKind: 'subsheet_append',
        chunkIndex: 0,
        spreadsheetId: pB.subSheetSpreadsheetId,
        sheetGid: pB.subSheetGid ?? 102,
        sheetTitle: '贴文库',
        payloadJson: JSON.stringify({
          kind: 'subsheet_append',
          anchorRow: 2,
          rows: [
            {
              postId: foreignOnlyB.postId,
              postUrl: foreignOnlyB.postUrl,
              authorId: foreignOnlyB.authorId,
              publishedAtIso: foreignOnlyB.publishedAtIso,
              values: [foreignOnlyB.postId, foreignOnlyB.postUrl],
              expectedCells: [],
              formulaCells: [],
              oversizeColumnKeys: [],
            },
          ],
        }),
        expectedFingerprint: 'forged_resume_fp',
        status: 'planned',
        nowMs: rig.getClockMs(),
      });
      const writesBeforeResume = rig.writeLog.length;
      const resumed = await rig.writeService.resumeRemainingChunks({
        accountScope: rig.accountScope,
        batchId: forgedBatch.id,
        confirmResume: true,
      });
      expect(rig.writeLog.length).toBe(writesBeforeResume);
      expect(resumed.status).toBe('pending_review');
      expect(resumed.lastError).toContain('归属待核对');
      expect(rig.writeStore.listBatchIntents(rig.accountScope, forgedBatch.id)[0]?.status).toBe(
        'conflict',
      );
      rig.db.close();
    }
  }, 20_000);

  it('Group A & C: aggregates same-ID conflicts before enrich/dedup, enforces confirm plan consistency with 0 extra reads, and preserves settled/reconcile/stopped flows', async () => {
    const owner = '999000000000001';
    const other = '999000000000002';
    const fbTargetUrl = `https://www.facebook.com/profile.php?id=${owner}#`;
    const mkFbPost = (n: number, authorId: string, linkOwner = authorId) => ({
      ...makeCandidatePost('facebook', 'A', `88800000000000${n}`, '2026-12-14T12:00:00+08:00'),
      sourceUrl: fbTargetUrl,
      authorId,
      authorName: '同名专页',
      originType: '原创贴' as const,
      postType: '图文' as const,
      postUrl: `https://www.facebook.com/permalink.php?story_fbid=pfbidMock${n}&id=${linkOwner}`,
      contentText: `post content ${n}`,
      contentTextTranslated: '',
    });

    // 1) Same exact ID with contradictory candidates in BOTH orders:
    //    conflicted ID MUST NEVER enter enrichment, counted once, only safe post written.
    for (const pair of [
      [mkFbPost(8, owner), mkFbPost(8, other), mkFbPost(7, owner)],
      [mkFbPost(8, other), mkFbPost(8, owner), mkFbPost(7, owner)],
    ]) {
      const rig = createQuickImportHarness({
        pageMutations: (ps) => [
          { ...ps[0]!, platform: 'Facebook', name: '同名专页', existing: [] },
        ],
        candidateOverrides: { A: pair },
      });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pageA = seeded.pageByKey.get('A')!;
      rig.db
        .prepare('UPDATE library_pages SET page_url = ? WHERE id = ?')
        .run(fbTargetUrl, pageA.id);
      const masterA = rig.sheetsByKey.get('mock_master:目录');
      if (masterA?.formattedRows[pageA.sheetRowNumber - 1]) {
        masterA.formattedRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
        masterA.formulaRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
      }

      // Spy on exact enrich input via PostLibraryWriteService hook using the same host/stores
      const enrichedInputIds: string[] = [];
      const spyHost = (rig.writeService as unknown as { rawHost: PluginHostSdk }).rawHost;
      const spyWriteSvc = new PostLibraryWriteService(
        spyHost,
        rig.libraryStore,
        rig.writeStore,
        rig.sandbox,
        rig.syncService,
        rig.metrics,
        undefined,
        {
          fetchCandidates: async () => pair,
          enrichPosts: async ({ posts }) => {
            enrichedInputIds.push(...posts.map((p) => p.postId));
            return posts.map((p) => ({ ...p, contentTextTranslated: `译:${p.contentText}` }));
          },
          nowProvider: () => rig.getClockMs(),
        },
      );

      const previewRes = await spyWriteSvc.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: pageA.id,
        preparePlan: true,
        options: {
          recentDays: 7,
          maxCount: 10,
          duplicatePolicy: 'skip',
          enrich: { translateText: true },
        },
      });
      expect(enrichedInputIds).toEqual(['888000000000007']);
      expect(previewRes.batch.telemetry.enrich.translateTotal).toBe(1);
      expect(previewRes.preview.newAppendCount).toBe(1);
      expect(previewRes.preview.conflictCount).toBe(1);
      expect(previewRes.preview.conflicts[0]?.kind).toBe('PAGE_ATTRIBUTION_CONFLICT');
      expect(previewRes.preview.conflicts[0]?.postId).toBe('888000000000008');

      // Standalone confirm succeeds for the normal already-displayed mixed plan
      const started = await spyWriteSvc.startSinglePageUpdateAsync({
        accountScope: rig.accountScope,
        pageId: pageA.id,
        confirmSandboxTarget: true,
        previewBatchId: previewRes.batch.id,
        options: {
          recentDays: 7,
          maxCount: 10,
          duplicatePolicy: 'skip',
          enrich: { translateText: true },
        },
      });
      await spyWriteSvc.waitForBatchSettled(started.id);
      const appendedIds = (
        rig.sheetsByKey.get('mock_children_A:贴文库')?.formattedRows.slice(1) ?? []
      ).map((r) => r[0]);
      expect(appendedIds).toEqual(['888000000000007']);
      expect(rig.sheetsByKey.get('mock_master:目录')?.formattedRows[1]?.[5]).toBe('1');
      rig.db.close();
    }

    // 2) Group C confirm-time consistency checks (0 extra remote reads, 0 writes on mismatch):
    //    (a) multi-member group pre-check BEFORE member #1 is dispatched
    //    (b) same count but swapped IDs blocked
    //    (c) legacy preview missing planManifest blocked on both group and standalone confirm
    //    (d) operation kind change (append -> noop) blocked
    {
      const rig = createQuickImportHarness({
        pageMutations: (ps) => [
          { ...ps[0]!, platform: 'Facebook', name: 'A页', existing: [] },
          { ...ps[1]!, platform: 'Facebook', name: 'B页', existing: [] },
        ],
        candidateOverrides: {
          A页: [mkFbPost(1, owner)],
          B页: [mkFbPost(7, owner), mkFbPost(8, owner)],
        },
      });
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pageA = seeded.pageByKey.get('A')!;
      const pageB = seeded.pageByKey.get('B')!;
      const masterSheet = rig.sheetsByKey.get('mock_master:目录');
      for (const pg of [pageA, pageB]) {
        rig.db
          .prepare('UPDATE library_pages SET page_url = ? WHERE id = ?')
          .run(fbTargetUrl, pg.id);
        if (masterSheet?.formattedRows[pg.sheetRowNumber - 1]) {
          masterSheet.formattedRows[pg.sheetRowNumber - 1]![2] = fbTargetUrl;
          masterSheet.formulaRows[pg.sheetRowNumber - 1]![2] = fbTargetUrl;
        }
      }

      const prevResp = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'manual_selection',
          pageIds: [pageA.id, pageB.id],
          recentDays: 7,
          maxCount: 10,
        },
      });
      expect(prevResp.status).toBe(200);
      const job = prevResp.body.job as {
        id: string;
        optionsFingerprint: string;
        members: Array<{ id: string; pageId: string; previewBatchId: string }>;
      };
      const memberB = job.members.find((m) => m.pageId === pageB.id)!;

      // (a) Mutate member B's candidate to swap post ID while keeping count = 2 (same count, swapped IDs!)
      const metaB = rig.writeStore.getBatchInternalMeta(rig.accountScope, memberB.previewBatchId)!;
      const origStagedJson = metaB.stagedPlanJson!;
      const swappedPayload = JSON.parse(origStagedJson) as {
        candidatePosts: ReturnType<typeof mkFbPost>[];
      };
      swappedPayload.candidatePosts[1] = mkFbPost(9, owner);
      rig.writeStore.updateBatch(rig.accountScope, memberB.previewBatchId, {
        stagedPlanJson: JSON.stringify(swappedPayload),
        nowMs: rig.getClockMs(),
      });

      const readsBeforeSwap = rig.readLog.length;
      const writesBeforeSwap = rig.writeLog.length;
      const swapConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: job.id,
          confirmSandboxTarget: true,
          optionsFingerprint: job.optionsFingerprint,
          expectedPageIds: [pageA.id, pageB.id],
        },
      });
      expect(swapConfirm.status, JSON.stringify(swapConfirm.body)).toBe(409);
      expect(String(swapConfirm.body.error ?? '')).toContain('PREVIEW_PLAN_CHANGED');
      // Group pre-check blocked BEFORE member A was dispatched -> 0 writes, 0 extra reads, A stays previewed!
      expect(rig.readLog.length).toBe(readsBeforeSwap);
      expect(rig.writeLog.length).toBe(writesBeforeSwap);
      const afterSwapJob = rig.groupImportStore.getJob(rig.accountScope, job.id)!;
      expect(afterSwapJob.status).toBe('previewed');
      expect(afterSwapJob.members.every((m) => m.status === 'previewed')).toBe(true);

      // (b) Operation kind drift: mark post 8 as already existing in previewSubSheetState (append -> noop)
      const opDriftPayload = JSON.parse(origStagedJson) as {
        previewSubSheetState: {
          rows: Array<{ rowNumber: number; postId: string; postUrl: string }>;
        };
      };
      opDriftPayload.previewSubSheetState.rows.push({
        rowNumber: 2,
        postId: '888000000000008',
        postUrl: 'https://www.facebook.com/permalink.php?story_fbid=pfbidMock8&id=999000000000001',
      });
      rig.writeStore.updateBatch(rig.accountScope, memberB.previewBatchId, {
        stagedPlanJson: JSON.stringify(opDriftPayload),
        nowMs: rig.getClockMs(),
      });
      const opDriftConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: job.id,
          confirmSandboxTarget: true,
          optionsFingerprint: job.optionsFingerprint,
          expectedPageIds: [pageA.id, pageB.id],
        },
      });
      expect(opDriftConfirm.status).toBe(409);
      expect(rig.writeLog.length).toBe(writesBeforeSwap);
      expect(rig.readLog.length).toBe(readsBeforeSwap);

      // (c) Legacy unconfirmed preview missing planManifest rejected cleanly on BOTH group & standalone confirm
      const batchB = rig.writeStore.getBatch(rig.accountScope, memberB.previewBatchId)!;
      const legacyPreview = { ...batchB.preview! };
      delete (legacyPreview as { planManifest?: unknown }).planManifest;
      rig.writeStore.updateBatch(rig.accountScope, memberB.previewBatchId, {
        preview: legacyPreview,
        stagedPlanJson: origStagedJson,
        nowMs: rig.getClockMs(),
      });
      const legacyGroupConfirm = await rig.callRoute('POST', '/library/quick-import/confirm', {
        body: {
          jobId: job.id,
          confirmSandboxTarget: true,
          optionsFingerprint: job.optionsFingerprint,
          expectedPageIds: [pageA.id, pageB.id],
        },
      });
      expect(legacyGroupConfirm.status).toBe(409);
      expect(String(legacyGroupConfirm.body.error ?? '')).toContain('缺少新版核对清单');
      expect(rig.writeLog.length).toBe(writesBeforeSwap);
      expect(rig.readLog.length).toBe(readsBeforeSwap);

      // Standalone single-page legacy preview missing planManifest also rejected with 0 writes & 0 reads
      const standalonePrev = await rig.writeService.previewSinglePageUpdate({
        accountScope: rig.accountScope,
        pageId: pageA.id,
        preparePlan: true,
        options: { recentDays: 7, maxCount: 10, duplicatePolicy: 'skip' },
      });
      const legacyStandalonePreview = { ...standalonePrev.batch.preview! };
      delete (legacyStandalonePreview as { planManifest?: unknown }).planManifest;
      rig.writeStore.updateBatch(rig.accountScope, standalonePrev.batch.id, {
        preview: legacyStandalonePreview,
        nowMs: rig.getClockMs(),
      });
      const readsBeforeStandalone = rig.readLog.length;
      const writesBeforeStandalone = rig.writeLog.length;
      await expect(
        rig.writeService.startSinglePageUpdateAsync({
          accountScope: rig.accountScope,
          pageId: pageA.id,
          confirmSandboxTarget: true,
          previewBatchId: standalonePrev.batch.id,
          options: { recentDays: 7, maxCount: 10, duplicatePolicy: 'skip' },
        }),
      ).rejects.toThrow(/PREVIEW_PLAN_CHANGED/);
      expect(rig.writeLog.length).toBe(writesBeforeStandalone);
      expect(rig.readLog.length).toBe(readsBeforeStandalone);
      // Preview was NOT consumed on rejection
      expect(
        rig.writeStore.getBatchInternalMeta(rig.accountScope, standalonePrev.batch.id)
          ?.previewConsumedAtMs,
      ).toBeNull();

      // (d) Stopping an unconfirmed job & reconciling a pending_review legacy batch remain unaffected
      const stopRes = await rig.callRoute('POST', '/library/quick-import/stop', {
        body: { jobId: job.id, onlyIfUnconfirmed: true },
      });
      expect(stopRes.status).toBe(200);
      expect(rig.groupImportStore.getJob(rig.accountScope, job.id)?.status).toBe('stopped');

      rig.db.close();
    }
  }, 20_000);

  it('Reel cross-round upgrade end-to-end (tab & session -> preview -> confirm): writes only formal ID on same-page upgrade and 0 writes on external upgrade', async () => {
    const { createFacebookAdapter } =
      await import('../plugins/post-exporter/server/adapters/fb-adapter.js');
    const { Window } = await import('happy-dom');
    const owner = '999000000000001';
    const other = '999000000000002';
    const fbTargetUrl = `https://www.facebook.com/profile.php?id=${owner}#`;
    const videoId = '777000000000001';
    const trueId = '888000000000001';
    const mkStory = (n: number, patch: Record<string, unknown> = {}) => ({
      __typename: 'Story',
      post_id: `88800000000000${n}`,
      creation_time: 1_797_213_600,
      message: { text: `reel-e2e-${n}` },
      ...patch,
    });
    const videoFirst = {
      data: {
        video: {
          __typename: 'Video',
          id: videoId,
          permalink_url: `https://www.facebook.com/reel/${videoId}/`,
          creation_story: mkStory(0, { post_id: videoId }),
        },
      },
    };
    const fullPacket = (authorId: string) => ({
      data: {
        node: mkStory(1, {
          actors: [{ id: authorId, name: '同名专页' }],
          attachments: [
            {
              media: {
                __typename: 'Video',
                id: videoId,
                permalink_url: `https://www.facebook.com/reel/${videoId}/`,
              },
            },
          ],
        }),
      },
    });
    const adapter = createFacebookAdapter();

    const extractAcrossRounds = async (channel: 'tab' | 'session', authorId: string) => {
      const packets = [videoFirst, fullPacket(authorId)];
      let scroll = 0;
      const baseInput = {
        mode: 'profile' as const,
        targetUrl: fbTargetUrl,
        maxCount: 3,
        dateFromMs: 1_797_213_600 * 1000 - 86_400_000,
        dateToMs: null,
        onlyReels: false,
        signal: new AbortController().signal,
      };
      if (channel === 'tab') {
        const res = await adapter.extractWithTabWorker?.({
          ...baseInput,
          timing: { initialSettleMs: 0, scrollWaitMs: 0 },
          handle: {
            tabId: 92,
            url: fbTargetUrl,
            call: async <T = unknown>(name: string) => {
              if (name === 'installInterceptor') return { patched: true } as T;
              if (name === 'readSsrAndGate') {
                return {
                  url: fbTargetUrl,
                  title: 'synthetic',
                  gate: { status: 'OK' },
                  scripts: scroll === 0 ? [JSON.stringify(packets[0])] : [],
                } as T;
              }
              if (name === 'scrollStep') {
                scroll += 1;
                return { scrollY: 700 * scroll, scrollHeight: 10_000 } as T;
              }
              if (name === 'drainPackets') {
                if (scroll === 0 || !packets[scroll])
                  return { packets: [], nextCursor: scroll } as T;
                return {
                  packets: [
                    {
                      seq: scroll,
                      status: 200,
                      url: 'https://www.facebook.com/api/graphql',
                      rawText: JSON.stringify(packets[scroll]),
                    },
                  ],
                  nextCursor: scroll,
                } as T;
              }
              throw Error(name);
            },
          },
        });
        return [...(res?.posts ?? []), ...(res?.attributionConflicts ?? [])];
      }
      const win = new Window({ url: 'https://example.invalid/' });
      const prevWin = globalThis.window;
      const prevDoc = globalThis.document;
      (globalThis as unknown as { window: unknown }).window = win;
      (globalThis as unknown as { document: unknown }).document = win.document;
      win.document.body.innerHTML = '<main role="feed">合成</main>';
      let deliver: () => void = () => {};
      try {
        const res = await adapter.extract({
          ...baseInput,
          session: {
            profileId: 'p-reel-e2e',
            signal: baseInput.signal,
            guard() {},
            onResponse(
              filter: (r: { url: string; status: number }) => boolean,
              handler: (r: { url: string; status: number; text: () => Promise<string> }) => void,
            ) {
              deliver = () => {
                if (!packets[scroll]) return;
                const resp = {
                  url: 'https://www.facebook.com/api/graphql',
                  status: 200,
                  text: async () => JSON.stringify(packets[scroll]),
                };
                if (filter(resp)) handler(resp);
              };
              return () => {};
            },
            captureScreenshot: async () => new Uint8Array(),
            page: {
              url: () => fbTargetUrl,
              goto: async () => {
                deliver();
              },
              waitForTimeout: async () => {},
              evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
                if (String(fn).includes('scrollBy')) {
                  scroll += 1;
                  deliver();
                  return undefined;
                }
                return fn(...args);
              },
            },
          } as unknown as Parameters<typeof adapter.extract>[0]['session'],
        });
        return [...res.posts, ...(res.attributionConflicts ?? [])];
      } finally {
        await win.close();
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as { document: unknown }).document = prevDoc;
      }
    };

    for (const channel of ['tab', 'session'] as const) {
      // (a) Same-page Reel upgrade -> writes ONLY formal trueId (never videoId), master='1', history updated
      {
        const rows = await extractAcrossRounds(channel, owner);
        const rig = createQuickImportHarness({
          pageMutations: (ps) => [
            { ...ps[0]!, platform: 'Facebook', name: '同名专页', existing: [] },
          ],
          candidateOverrides: { 同名专页: rows },
        });
        const seeded = await rig.seedDirectoryAndWatchGroup();
        const pageA = seeded.pageByKey.get('A')!;
        rig.db
          .prepare('UPDATE library_pages SET page_url = ? WHERE id = ?')
          .run(fbTargetUrl, pageA.id);
        const masterSheet = rig.sheetsByKey.get('mock_master:目录');
        if (masterSheet?.formattedRows[pageA.sheetRowNumber - 1]) {
          masterSheet.formattedRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
          masterSheet.formulaRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
        }

        const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
          body: {
            directoryId: seeded.dirId,
            mode: 'single_page',
            pageIds: [pageA.id],
            recentDays: 7,
            maxCount: 3,
          },
        });
        expect(prev.status).toBe(200);
        const job = prev.body.job as {
          id: string;
          status: string;
          optionsFingerprint: string;
          members: Array<{ plannedAppendCount: number; conflictCount: number }>;
        };
        expect(job.status).toBe('previewed');
        expect(job.members[0]?.plannedAppendCount).toBe(1);
        expect(job.members[0]?.conflictCount).toBe(0);

        const conf = await rig.callRoute('POST', '/library/quick-import/confirm', {
          body: {
            jobId: job.id,
            confirmSandboxTarget: true,
            optionsFingerprint: job.optionsFingerprint,
            expectedPageIds: [pageA.id],
          },
        });
        expect(conf.status).toBe(200);
        await rig.groupImportService.waitForJobSettled(job.id);
        expect(
          (rig.sheetsByKey.get('mock_children_A:贴文库')?.formattedRows.slice(1) ?? []).map(
            (r) => r[0],
          ),
        ).toEqual([trueId]);
        expect(masterSheet?.formattedRows[1]?.[5]).toBe('1');
        expect(
          rig.groupImportStore.listConfirmedResults(rig.accountScope, job.id).map((r) => r.postId),
        ).toEqual([trueId]);
        expect(
          rig.groupsStore.listPageCheckHistory(rig.accountScope, seeded.dirId).get(pageA.id)
            ?.coverageStatus,
        ).toBe('complete');
        expect(rig.getEnrichCalls()).toBe(0);
        rig.db.close();
      }

      // (b) External Reel upgrade -> 0 valid append, 1 attribution conflict, 0 writes, history unchanged
      {
        const rows = await extractAcrossRounds(channel, other);
        const rig = createQuickImportHarness({
          pageMutations: (ps) => [
            { ...ps[0]!, platform: 'Facebook', name: '同名专页', existing: [] },
          ],
          candidateOverrides: { 同名专页: rows },
        });
        const seeded = await rig.seedDirectoryAndWatchGroup();
        const pageA = seeded.pageByKey.get('A')!;
        rig.db
          .prepare('UPDATE library_pages SET page_url = ? WHERE id = ?')
          .run(fbTargetUrl, pageA.id);
        const masterSheet = rig.sheetsByKey.get('mock_master:目录');
        if (masterSheet?.formattedRows[pageA.sheetRowNumber - 1]) {
          masterSheet.formattedRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
          masterSheet.formulaRows[pageA.sheetRowNumber - 1]![2] = fbTargetUrl;
        }
        const historyBefore = rig.groupsStore
          .listPageCheckHistory(rig.accountScope, seeded.dirId)
          .get(pageA.id);

        const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
          body: {
            directoryId: seeded.dirId,
            mode: 'single_page',
            pageIds: [pageA.id],
            recentDays: 7,
            maxCount: 3,
          },
        });
        expect(prev.status).toBe(200);
        const job = prev.body.job as {
          id: string;
          status: string;
          members: Array<{
            status: string;
            plannedAppendCount: number;
            conflictCount: number;
            previewConflicts?: Array<{ kind: string; postId: string }>;
          }>;
        };
        expect(job.status).toBe('failed');
        expect(job.members[0]?.status).toBe('conflict');
        expect(job.members[0]?.plannedAppendCount).toBe(0);
        expect(job.members[0]?.conflictCount).toBe(1);
        expect(job.members[0]?.previewConflicts?.[0]?.kind).toBe('PAGE_ATTRIBUTION_CONFLICT');
        expect(job.members[0]?.previewConflicts?.[0]?.postId).toBe(trueId);
        expect(rig.writeLog.length).toBe(0);
        expect(
          (rig.sheetsByKey.get('mock_children_A:贴文库')?.formattedRows.slice(1) ?? []).map(
            (r) => r[0],
          ),
        ).toEqual([]);
        expect(masterSheet?.formattedRows[1]?.[5]).toBe('0');
        expect(
          rig.groupsStore.listPageCheckHistory(rig.accountScope, seeded.dirId).get(pageA.id),
        ).toEqual(historyBefore);
        expect(rig.getEnrichCalls()).toBe(0);
        rig.db.close();
      }
    }
  }, 20_000);

  it('propagates audioTranslationEngine, aiStudioModelId, aiStudioThinkingLevel, skipVideoCoverOcrWhenAudioEnabled & incremental knownPostIds', async () => {
    const builtDefault = buildQuickImportUpdateOptions(7, 30, {
      translateWithAiOnly: true,
      enrichOcr: true,
      enrichAudio: true,
    });
    expect(builtDefault.enrich.audioTranslationEngine).toBe('ai-studio');
    expect(builtDefault.enrich.disallowGoogleFallback).toBe(true);

    const builtCustom = buildQuickImportUpdateOptions(7, 30, {
      translateWithAiOnly: true,
      enrichOcr: true,
      enrichAudio: true,
      audioTranslationEngine: 'notebooklm',
      aiStudioModelId: 'gemini-3.8-flash',
      aiStudioThinkingLevel: 'Minimal',
      skipVideoCoverOcrWhenAudioEnabled: false,
    });
    expect(builtCustom.enrich.audioTranslationEngine).toBe('notebooklm');
    expect(builtCustom.enrich.aiStudioModelId).toBe('gemini-3.8-flash');
    expect(builtCustom.enrich.aiStudioThinkingLevel).toBe('Minimal');
    expect(builtCustom.enrich.skipVideoCoverOcrWhenAudioEnabled).toBe(false);

    // Incremental knownPostIds extraction only applies when duplicatePolicy='skip' & !historyBackfillMode
    const counts = new Map<string, number>([
      ['pid:facebook:#123456', 1],
      ['pid:facebook:999888', 1],
      ['pid:instagram:abc', 1],
    ]);
    const incKnown = buildKnownPostIdsForIncrementalCrawl({
      platform: 'facebook',
      duplicatePolicy: 'skip',
      historyBackfillMode: false,
      exactIdCounts: counts,
    });
    expect(incKnown?.has('#123456')).toBe(true);
    expect(incKnown?.has('123456')).toBe(true);
    expect(incKnown?.has('999888')).toBe(true);
    expect(incKnown?.has('abc')).toBe(false);
    expect(
      buildKnownPostIdsForIncrementalCrawl({
        platform: 'facebook',
        duplicatePolicy: 'skip',
        historyBackfillMode: true,
        exactIdCounts: counts,
      }),
    ).toBeUndefined();

    // Quick-import preview route persists & restores new enrich options in SQLite
    const rig = createQuickImportHarness();
    try {
      const seeded = await rig.seedDirectoryAndWatchGroup();
      const pageA = seeded.pageByKey.get('A')!;
      const prev = await rig.callRoute('POST', '/library/quick-import/preview', {
        body: {
          directoryId: seeded.dirId,
          mode: 'single_page',
          pageIds: [pageA.id],
          recentDays: 7,
          maxCount: 5,
          translateWithAiOnly: true,
          enrichOcr: true,
          enrichAudio: true,
          audioTranslationEngine: 'ai-studio',
          aiStudioModelId: 'gemini-3.8-flash',
          aiStudioThinkingLevel: 'Low',
          skipVideoCoverOcrWhenAudioEnabled: true,
        },
      });
      expect(prev.status).toBe(200);
      const job = prev.body.job as QuickImportJobRecord;
      expect(job.audioTranslationEngine).toBe('ai-studio');
      expect(job.aiStudioModelId).toBe('gemini-3.8-flash');
      expect(job.aiStudioThinkingLevel).toBe('Low');
      expect(job.skipVideoCoverOcrWhenAudioEnabled).toBe(true);
    } finally {
      rig.db.close();
    }
  });
});
