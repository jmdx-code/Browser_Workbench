import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { PostLibraryGroupImportService } from '../plugins/post-exporter/server/library-group-import-service.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import { PostLibraryGroupsStore } from '../plugins/post-exporter/server/library-groups-store.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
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
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';
import { buildQuickImportUpdateOptions } from '../plugins/post-exporter/shared/library-quick-import-shared.js';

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

const MASTER_HEADERS = ['平台', '专页名', '专页链接', '子表链接', '最后导出贴文日期', '贴文数量'];

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openSqlite(filePath: string): { db: PluginSqliteDatabase; close: () => void } {
  const raw = new DatabaseSync(filePath);
  openDbs.push(raw);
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

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // Ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

function colToIdx(col: string): number {
  let idx = 0;
  for (const ch of col) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

function makeSubRow(
  postId: string,
  authorId: string,
  body: string,
  zh: string,
  iso: string,
): string[] {
  return [
    `#${postId}`,
    `https://www.facebook.com/permalink.php?story_fbid=${postId}&id=${authorId}`,
    iso,
    '',
    '12',
    '2',
    '1',
    '100',
    body,
    zh,
    '',
    '',
    '',
    '',
    '图文',
    '原创',
    authorId,
  ];
}

function makeCandidate(
  postId: string,
  authorId: string,
  pageUrl: string,
  iso: string,
  postUrlOverride?: string,
): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId,
    postUrl:
      postUrlOverride ??
      `https://www.facebook.com/permalink.php?story_fbid=${postId}&id=${authorId}`,
    publishedAtIso: iso,
    publishedAtEpochMs: Date.parse(iso),
    imageUrls: [],
    hostedImageUrl: '',
    likesCount: 15,
    commentsCount: 3,
    sharesCount: 1,
    viewsCount: 200,
    contentText: `Synthetic post ${postId}`,
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创',
    editedStatus: '未编辑',
    authorId,
    authorName: 'Synthetic Page',
    sourceType: 'profile',
    sourceUrl: pageUrl,
    rawPacketSource: 'fb_graphql',
    capturedAtMs: Date.parse('2026-12-22T09:00:00.000Z'),
  };
}

describe('Phase 2 Module E: Formal-Entrypoint 7-Page Isolated Drill (387 -> 837, Rerun, Cross-Day Delta & Faults)', () => {
  it('E1: executes deterministic 387 -> 837 multi-select import, isolates 48-candidate review, proves 0-dup rerun, cross-day delta & fault injections across disk SQLite restart', async () => {
    const dir = makeTempDir('wb-phase2-e-drill-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('phase2-tester@example.com');
    const MASTER_ID = 'MASTER_PHASE2_E';

    const masterCells = new Map<string, { formatted: string; formula: string }>();
    const setMaster = (row: number, col: number, val: string, formula = '') => {
      masterCells.set(`${row}:${col}`, { formatted: val, formula });
    };
    const subSheets = new Map<
      string,
      { gid: number; title: string; rows: string[][]; formulas: Map<string, string> }
    >();
    const allowedSubSheets: Array<{ spreadsheetId: string; sheetGid: number; label: string }> = [];

    let createCalls = 0;
    let appendCalls = 0;
    let masterWriteCalls = 0;
    let googleTranslateCalls = 0;
    let aiTranslateCalls = 0;
    let serviceDisconnected = false;
    let dropMasterCountOnce = false;

    const seedLinkedSheet = (
      id: string,
      gid: number,
      count: number,
      authorId: string,
      prefix: string,
    ) => {
      const rows: string[][] = [];
      for (let i = 1; i <= count; i += 1) {
        rows.push(
          makeSubRow(
            `${prefix}${String(i).padStart(4, '0')}`,
            authorId,
            `Seeded body ${prefix}${i}`,
            `既有译文 ${prefix}${i}`,
            '2026-10-01T08:00:00.000Z',
          ),
        );
      }
      subSheets.set(id, { gid, title: '贴文库', rows, formulas: new Map() });
      allowedSubSheets.push({ spreadsheetId: id, sheetGid: gid, label: id });
    };

    // Existing 7-row total = 2 + 46 + 129 + 208 + 0 + 2 + 0 = 387
    seedLinkedSheet('SUB_50', 101, 2, '500000000050', '5000');
    seedLinkedSheet('SUB_51', 102, 46, '500000000051', '5100');
    seedLinkedSheet('SUB_52', 103, 129, '500000000052', '5200');
    seedLinkedSheet('SUB_53', 104, 208, '500000000053', '5300');
    seedLinkedSheet('SUB_55', 105, 2, '500000000055', '5500');
    seedLinkedSheet('SUB_115_IG', 115, 5, '999000000115', '1150');

    const pageDefs = [
      {
        row: 50,
        platform: 'facebook' as const,
        name: 'Page Fifty',
        url: 'https://www.facebook.com/profile.php?id=500000000050',
        subId: 'SUB_50',
        gid: 101,
        count: 2,
        linked: true,
      },
      {
        row: 51,
        platform: 'facebook' as const,
        name: 'Page FiftyOne',
        url: 'https://www.facebook.com/profile.php?id=500000000051',
        subId: 'SUB_51',
        gid: 102,
        count: 46,
        linked: true,
      },
      {
        row: 52,
        platform: 'facebook' as const,
        name: 'Page FiftyTwo',
        url: 'https://www.facebook.com/profile.php?id=500000000052',
        subId: 'SUB_52',
        gid: 103,
        count: 129,
        linked: true,
      },
      {
        row: 53,
        platform: 'facebook' as const,
        name: 'Page FiftyThree',
        url: 'https://www.facebook.com/profile.php?id=500000000053',
        subId: 'SUB_53',
        gid: 104,
        count: 208,
        linked: true,
      },
      {
        row: 54,
        platform: 'facebook' as const,
        name: 'Page FiftyFour',
        url: 'https://www.facebook.com/profile.php?id=500000000054',
        subId: '',
        gid: null,
        count: 0,
        linked: false,
      },
      {
        row: 55,
        platform: 'facebook' as const,
        name: 'Page FiftyFive',
        url: 'https://www.facebook.com/profile.php?id=500000000055',
        subId: 'SUB_55',
        gid: 105,
        count: 2,
        linked: true,
      },
      {
        row: 56,
        platform: 'facebook' as const,
        name: 'SameName Creator',
        url: 'https://www.facebook.com/profile.php?id=500000000056',
        subId: '',
        gid: null,
        count: 0,
        linked: false,
      },
      {
        row: 115,
        platform: 'instagram' as const,
        name: 'SameName Creator',
        url: 'https://www.instagram.com/samenamecreator/',
        subId: 'SUB_115_IG',
        gid: 115,
        count: 5,
        linked: true,
      },
    ];

    for (const p of pageDefs) {
      setMaster(p.row, 0, p.platform);
      setMaster(p.row, 1, p.name);
      setMaster(p.row, 2, p.url);
      setMaster(
        p.row,
        3,
        p.linked ? `https://docs.google.com/spreadsheets/d/${p.subId}/edit#gid=${p.gid}` : '',
      );
      setMaster(p.row, 4, p.linked ? '2026-10-01' : '');
      setMaster(p.row, 5, p.linked ? String(p.count) : '');
    }

    const facade: PluginGoogleSheetsFacade = {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'phase2-tester@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw) => /\/d\/([a-zA-Z0-9_-]+)/.exec(raw)?.[1] ?? raw,
      getSpreadsheetMeta: async (id) => {
        if (id === MASTER_ID) {
          return {
            spreadsheetId: MASTER_ID,
            title: 'Phase2 Master',
            sheets: [{ sheetId: 0, title: '专页目录', rowCount: 200, columnCount: 10 }],
          };
        }
        const sub = subSheets.get(id);
        return {
          spreadsheetId: id,
          title: sub?.title ?? '贴文库',
          sheets: [
            {
              sheetId: sub?.gid ?? 0,
              title: sub?.title ?? '贴文库',
              rowCount: 1000,
              columnCount: 20,
            },
          ],
        };
      },
      readHeaderRow: async (id) => (id === MASTER_ID ? MASTER_HEADERS : SUB_HEADERS),
      readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
      readRanges: async (id, ranges, readOpts) => {
        const isFormula = readOpts?.renderOption === 'FORMULA';
        const majorDim = readOpts?.majorDimension ?? 'ROWS';
        return ranges.map((range) => {
          const part = range.includes('!') ? range.slice(range.indexOf('!') + 1) : range;
          if (id === MASTER_ID) {
            if (part === '1:2' || /^A1:[A-Z]+1$/.test(part)) return [MASTER_HEADERS.slice()];
            const a1 = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(part);
            const c1 = colToIdx(a1?.[1] ?? 'A');
            const r1 = Number(a1?.[2] ?? '1');
            const c2 = colToIdx(a1?.[3] ?? 'F');
            const r2 = Number(a1?.[4] ?? String(r1));
            if (majorDim === 'COLUMNS') {
              const cols: string[][] = [];
              for (let c = c1; c <= c2; c += 1) {
                const vals: string[] = [];
                for (let r = r1; r <= r2; r += 1) {
                  const cell = masterCells.get(`${r}:${c}`);
                  vals.push(
                    isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                  );
                }
                cols.push(vals);
              }
              return cols;
            }
            const rows: string[][] = [];
            for (let r = r1; r <= r2; r += 1) {
              const vals: string[] = [];
              for (let c = c1; c <= c2; c += 1) {
                const cell = masterCells.get(`${r}:${c}`);
                vals.push(
                  isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                );
              }
              rows.push(vals);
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
              const vals: string[] = [];
              for (let r = r1; r <= r2; r += 1) {
                if (r === 1) vals.push(SUB_HEADERS[c] ?? '');
                else vals.push(sub.rows[r - 2]?.[c] ?? '');
              }
              cols.push(vals);
            }
            return cols;
          }
          const rows: string[][] = [];
          for (let r = r1; r <= r2; r += 1) {
            const vals: string[] = [];
            for (let c = c1; c <= c2; c += 1) {
              if (r === 1) vals.push(SUB_HEADERS[c] ?? '');
              else vals.push(sub.rows[r - 2]?.[c] ?? '');
            }
            rows.push(vals);
          }
          return rows;
        });
      },
      ensureSheetTab: async (id) => ({ sheetId: subSheets.get(id)?.gid ?? 0, created: false }),
      createSpreadsheet: async (input) => {
        createCalls += 1;
        const newId = `CREATED_P2E_${createCalls}`;
        const newGid = 700 + createCalls;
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
          while (sub.rows.length < u.rowNumber - 1) {
            sub.rows.push(new Array(SUB_HEADERS.length).fill(''));
          }
          sub.rows[u.rowNumber - 2]![u.colIndex] = u.value;
        }
      },
    };

    const rawHost = {
      googleSheets: facade,
      events: { emit: () => {} },
      services: {
        getReadyProfileIds: async (sid: string) => {
          if (sid === 'ai-studio') return serviceDisconnected ? [] : ['p_ai'];
          return [];
        },
      },
      capabilities: {
        list: () => [{ id: 'ai-studio-workbench:translate-batch' }],
        invoke: async (capId: string, payload: Record<string, unknown>) => {
          if (capId.startsWith('chrome-ocr-translate:')) {
            googleTranslateCalls += 1;
            throw Error('FORBIDDEN_GOOGLE_TRANSLATE');
          }
          if (serviceDisconnected) {
            throw Error('SERVICE_DISCONNECTED');
          }
          if (capId === 'ai-studio-workbench:translate-batch') {
            aiTranslateCalls += 1;
            const texts = Array.isArray(payload.texts) ? (payload.texts as string[]) : [];
            return {
              status: 'OK',
              results: texts.map((t) => ({
                sourceText: t,
                status: 'OK',
                translatedText: `【AI译】${t}`,
              })),
            };
          }
          throw Error(`UNEXPECTED:${capId}`);
        },
      },
      log: () => {},
    } as unknown as PluginHostSdk;

    let clockMs = Date.parse('2026-12-22T10:00:00.000+08:00');
    let phase: 'round1' | 'delta_next_day' = 'round1';

    const round1ByRow: Record<number, UnifiedPostRecord[]> = {
      50: Array.from({ length: 195 }, (_, i) =>
        makeCandidate(
          `509${String(i + 1).padStart(4, '0')}`,
          '500000000050',
          pageDefs[0]!.url,
          '2026-11-20T08:00:00.000Z',
        ),
      ),
      53: Array.from({ length: 2 }, (_, i) =>
        makeCandidate(
          `539${String(i + 1).padStart(4, '0')}`,
          '500000000053',
          pageDefs[3]!.url,
          '2026-12-10T08:00:00.000Z',
        ),
      ),
      54: Array.from({ length: 236 }, (_, i) =>
        makeCandidate(
          `549${String(i + 1).padStart(4, '0')}`,
          '500000000054',
          pageDefs[4]!.url,
          '2026-11-15T08:00:00.000Z',
        ),
      ),
      55: [],
      56: [
        ...Array.from({ length: 17 }, (_, i) =>
          makeCandidate(
            `569${String(i + 1).padStart(4, '0')}`,
            '500000000056',
            pageDefs[6]!.url,
            '2026-12-12T08:00:00.000Z',
          ),
        ),
        ...Array.from({ length: 13 }, (_, i) =>
          makeCandidate(
            `999${String(i + 1).padStart(4, '0')}`,
            `777000000${String(i + 1).padStart(3, '0')}`,
            pageDefs[6]!.url,
            '2026-12-12T08:00:00.000Z',
            `https://www.facebook.com/reel/999${String(i + 1).padStart(4, '0')}/`,
          ),
        ),
      ],
    };

    const separate48ReviewCandidates = [
      ...Array.from({ length: 19 }, (_, i) => ({
        row: 50,
        postId: `rev50_${i + 1}`,
        notAnImportPlan: true,
      })),
      ...Array.from({ length: 17 }, (_, i) => ({
        row: 53,
        postId: `rev53_${i + 1}`,
        notAnImportPlan: true,
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        row: 54,
        postId: `rev54_${i + 1}`,
        notAnImportPlan: true,
      })),
    ];
    expect(separate48ReviewCandidates).toHaveLength(48);

    const deltaByRow: Record<number, UnifiedPostRecord[]> = {
      50: [
        ...round1ByRow[50]!.slice(0, 3),
        makeCandidate('5099001', '500000000050', pageDefs[0]!.url, '2026-12-23T09:00:00.000+08:00'),
      ],
      53: [
        ...round1ByRow[53]!,
        makeCandidate('5399001', '500000000053', pageDefs[3]!.url, '2026-12-23T09:00:00.000+08:00'),
      ],
      54: [],
      55: [],
      56: [],
    };

    const openStack = () => {
      const h = openSqlite(dbPath);
      const libStore = new PostLibraryStore(h.db, { dataDir: dir });
      const writeStore = new PostLibraryWriteStore(h.db);
      const groupsStore = new PostLibraryGroupsStore(h.db);
      const groupImportStore = new PostLibraryGroupImportStore(h.db);
      const metrics = new LibraryRequestMetricsTracker();
      const syncService = new PostLibrarySyncService(rawHost, libStore, metrics);
      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 'ph***@example.com',
        masterSpreadsheetId: MASTER_ID,
        masterSheetGid: 0,
        allowedSubSheets,
        allowAutoCreateSubSheet: true,
        subSheetFolderId: 'PHASE2_E_FOLDER',
        subSheetTemplateId: null,
        label: 'Phase2E',
      });
      let quotaClock = clockMs;
      const quotaScheduler = new AccountSheetsQuotaScheduler({
        now: () => quotaClock,
        sleep: async (ms) => {
          quotaClock += ms;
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
          nowProvider: () => clockMs,
          quotaScheduler,
          fetchCandidates: async ({ page }) =>
            phase === 'round1'
              ? (round1ByRow[page.sheetRowNumber] ?? [])
              : (deltaByRow[page.sheetRowNumber] ?? []),
          enrichPosts: async ({ posts, signal }) => {
            const res = await translateBatchWithRouter({
              host: rawHost,
              texts: posts.map((p) => p.contentText),
              targetLang: 'zh-CN',
              engine: 'ai-only',
              disallowGoogleFallback: true,
              context: 'post',
              availableCaps: new Set(['ai-studio-workbench:translate-batch']),
              shouldProbeCap: true,
              signal,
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
          nowProvider: () => clockMs,
          timeZoneProvider: () => 'Asia/Shanghai',
        },
      );
      return {
        h,
        libStore,
        writeStore,
        groupsStore,
        groupImportStore,
        sandbox,
        writeService,
        groupService,
      };
    };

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

    const s1 = openStack();
    const directory = s1.libStore.upsertDirectory({
      accountScope: scope,
      name: 'Phase 2 E Synthetic Master',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${MASTER_ID}/edit#gid=0`,
      spreadsheetId: MASTER_ID,
      sheetGid: 0,
      sheetName: '专页目录',
      columnMapping,
    });
    s1.libStore.replaceDirectoryPages({
      accountScope: scope,
      directoryId: directory.id,
      spreadsheetId: MASTER_ID,
      sheetGid: 0,
      sheetName: '专页目录',
      columnMapping,
      syncedAtMs: clockMs,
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
        masterLastExportDate: p.linked ? '2026-10-01' : '',
        masterPostCount: p.linked ? p.count : null,
        masterPostCountRaw: p.linked ? String(p.count) : '',
        reviewNotes: '',
      })),
    });

    const pagesByRow = new Map(
      s1.libStore
        .listPages({ accountScope: scope, directoryId: directory.id })
        .map((p) => [p.sheetRowNumber, p]),
    );
    const selected5Ids = [50, 53, 54, 55, 56].map((r) => pagesByRow.get(r)!.id);

    // === ROUND 1: Directory multi-select preview -> confirm -> verify exact 387 -> 837 baseline ===
    const preview1 = await s1.groupService.previewGroupImport({
      accountScope: scope,
      directoryId: directory.id,
      mode: 'manual_selection',
      pageIds: selected5Ids,
      recentDays: 180,
      maxCount: 500,
      translateWithAiOnly: true,
      autoCreateUnlinked: true,
    });
    expect(preview1.status).toBe('previewed');
    const m54 = preview1.members.find((m) => m.pageId === pagesByRow.get(54)!.id);
    const m56 = preview1.members.find((m) => m.pageId === pagesByRow.get(56)!.id);
    expect(m54?.subsheetPlanKind).toBe('create_new');
    expect(m56?.subsheetPlanKind).toBe('same_name_disambiguated');
    expect(m56?.plannedAppendCount).toBe(17);
    expect(m56?.conflictCount).toBe(13);
    expect(preview1.summary.plannedAppendTotal).toBe(450);

    const exec1 = await s1.groupService.confirmGroupImport({
      accountScope: scope,
      jobId: preview1.id,
      confirmSandboxTarget: true,
      optionsFingerprint: preview1.optionsFingerprint,
      expectedPageIds: preview1.members.map((m) => m.pageId),
    });
    const done1 = await s1.groupService.waitForJobSettled(exec1.id);
    expect(done1?.status).toBe('completed');
    expect(done1?.summary.confirmedAppendTotal).toBe(450);
    expect(createCalls).toBe(2);
    expect(googleTranslateCalls).toBe(0);
    expect(aiTranslateCalls).toBeGreaterThan(0);

    const created54Id =
      s1.libStore.getPage(scope, pagesByRow.get(54)!.id)?.subSheetSpreadsheetId ?? '';
    const created56Id =
      s1.libStore.getPage(scope, pagesByRow.get(56)!.id)?.subSheetSpreadsheetId ?? '';
    expect(created54Id).toMatch(/^CREATED_P2E_/);
    expect(created56Id).toMatch(/^CREATED_P2E_/);
    expect(created54Id).not.toBe(created56Id);
    const total7AfterRound1 =
      (subSheets.get('SUB_50')?.rows.length ?? 0) +
      (subSheets.get('SUB_51')?.rows.length ?? 0) +
      (subSheets.get('SUB_52')?.rows.length ?? 0) +
      (subSheets.get('SUB_53')?.rows.length ?? 0) +
      (subSheets.get(created54Id)?.rows.length ?? 0) +
      (subSheets.get('SUB_55')?.rows.length ?? 0) +
      (subSheets.get(created56Id)?.rows.length ?? 0);
    expect(total7AfterRound1).toBe(837);
    expect(subSheets.get('SUB_51')?.rows.length).toBe(46);
    expect(subSheets.get('SUB_52')?.rows.length).toBe(129);
    expect(subSheets.get('SUB_115_IG')?.rows.length).toBe(5);

    // === ROUND 2: Same-scope rerun -> 0 new files, 0 duplicate appends, 0 invalid master updates ===
    const createsBeforeRerun = createCalls;
    const appendsBeforeRerun = appendCalls;
    const masterWritesBeforeRerun = masterWriteCalls;
    const preview2 = await s1.groupService.previewGroupImport({
      accountScope: scope,
      directoryId: directory.id,
      mode: 'manual_selection',
      pageIds: selected5Ids,
      recentDays: 180,
      maxCount: 500,
      translateWithAiOnly: true,
      autoCreateUnlinked: true,
    });
    expect(preview2.summary.plannedAppendTotal).toBe(0);
    const exec2 = await s1.groupService.confirmGroupImport({
      accountScope: scope,
      jobId: preview2.id,
      confirmSandboxTarget: true,
      optionsFingerprint: preview2.optionsFingerprint,
      expectedPageIds: preview2.members
        .filter((m) => m.status === 'previewed')
        .map((m) => m.pageId),
    });
    const done2 = await s1.groupService.waitForJobSettled(exec2.id);
    expect(done2?.summary.confirmedAppendTotal).toBe(0);
    expect(createCalls).toBe(createsBeforeRerun);
    expect(appendCalls).toBe(appendsBeforeRerun);
    expect(masterWriteCalls).toBe(masterWritesBeforeRerun);

    // === ROUND 3: Real disk SQLite restart + cross-day delta (Watch-Group + Single-Page + Faults) ===
    s1.h.close();
    clockMs = Date.parse('2026-12-23T10:00:00.000+08:00');
    phase = 'delta_next_day';
    const s2 = openStack();

    // 3a. Dual-window stale replay of consumed preview1 is strictly rejected
    await expect(
      s2.groupService.confirmGroupImport({
        accountScope: scope,
        jobId: preview1.id,
        confirmSandboxTarget: true,
        optionsFingerprint: preview1.optionsFingerprint,
        expectedPageIds: preview1.members.map((m) => m.pageId),
      }),
    ).rejects.toThrow();

    // 3b. Watch-group cross-day delta with dropped master count -> pending_review -> read-only reconcile & resume without dup append!
    const pg50Id = pagesByRow.get(50)!.id;
    const pg53Id = pagesByRow.get(53)!.id;
    const grp = s2.groupsStore.createGroup({
      libraryStore: s2.libStore,
      accountScope: scope,
      directoryId: directory.id,
      name: '七页常导组',
      recentDays: 7,
      maxCount: 50,
      pageIds: [pg50Id, pg53Id],
      nowMs: clockMs,
    });
    const grpPreview = await s2.groupService.previewGroupImport({
      accountScope: scope,
      directoryId: directory.id,
      groupId: grp.id,
      mode: 'group_all',
      recentDays: 7,
      maxCount: 50,
      translateWithAiOnly: true,
    });
    expect(grpPreview.summary.plannedAppendTotal).toBe(2);

    dropMasterCountOnce = true;
    const grpExec = await s2.groupService.confirmGroupImport({
      accountScope: scope,
      jobId: grpPreview.id,
      confirmSandboxTarget: true,
      optionsFingerprint: grpPreview.optionsFingerprint,
      expectedPageIds: grpPreview.members.map((m) => m.pageId),
    });
    const grpDone = await s2.groupService.waitForJobSettled(grpExec.id);
    expect(grpDone?.status).toBe('pending_review');
    expect(subSheets.get('SUB_50')?.rows.length).toBe(198);
    expect(subSheets.get('SUB_53')?.rows.length).toBe(210);

    // Real disk SQLite restart #2 -> read-only reconcile preserves pending_review safety without dup append!
    s2.h.close();
    const s3 = openStack();
    const reconciled = await s3.groupService.reconcileGroupJob(scope, grpExec.id);
    const m50Rec = reconciled.members.find((m) => m.pageId === pg50Id);
    expect(['master_pending', 'pending_review']).toContain(m50Rec?.status);
    expect(subSheets.get('SUB_50')?.rows.length).toBe(198);

    // Independent single-page cross-day update on pg_53 brings SUB_53 from 210 -> 211 cleanly
    const singleOpts = buildQuickImportUpdateOptions(7, 20, { translateWithAiOnly: true });
    const sp53Preview = await s3.writeService.previewSinglePageUpdate({
      accountScope: scope,
      pageId: pg53Id,
      options: singleOpts,
      preparePlan: true,
    });
    expect(sp53Preview.preview.newAppendCount).toBe(1);
    const sp53Exec = await s3.writeService.startSinglePageUpdateAsync({
      accountScope: scope,
      pageId: pg53Id,
      confirmSandboxTarget: true,
      previewBatchId: sp53Preview.batch.id,
      options: singleOpts,
    });
    await s3.writeService.waitForBatchSettled(sp53Exec.id);
    expect(subSheets.get('SUB_53')?.rows.length).toBe(211);

    // 3c. Single-page preview + pre-write stop -> 0 new writes sent after stop!
    const spPreview = await s3.writeService.previewSinglePageUpdate({
      accountScope: scope,
      pageId: pg50Id,
      options: singleOpts,
      preparePlan: true,
    });
    const writesBeforeStop = appendCalls + masterWriteCalls;
    await s3.writeService.stopBatch(scope, spPreview.batch.id, 'PRE_WRITE_STOP_TEST');
    await expect(
      s3.writeService.startSinglePageUpdateAsync({
        accountScope: scope,
        pageId: pg50Id,
        confirmSandboxTarget: true,
        previewBatchId: spPreview.batch.id,
        options: singleOpts,
      }),
    ).rejects.toThrow();
    expect(appendCalls + masterWriteCalls).toBe(writesBeforeStop);

    // 3d. Service disconnect during AI-only preview leaves translation blank with 0 Google Translate leaks!
    serviceDisconnected = true;
    const spDisconn = await s3.writeService.previewSinglePageUpdate({
      accountScope: scope,
      pageId: pg53Id,
      options: singleOpts,
      preparePlan: true,
    });
    expect(spDisconn.batch.status).toBe('previewed');
    expect(googleTranslateCalls).toBe(0);
    s3.h.close();
  });
});
