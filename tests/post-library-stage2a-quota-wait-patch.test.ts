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
  BatchSheetsMetricsCollector,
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
import { createMeteredReadHostForWrite } from '../plugins/post-exporter/server/library-write-helpers.js';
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
    authorName: overrides.authorName ?? 'Quota Wait Page',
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

function mutateBoth(sheet: SheetMem, fn: (matrix: string[][]) => void): void {
  fn(sheet.formattedRows);
  fn(sheet.formulaRows);
}

async function createPatchFixture(options?: {
  readonly quotaScheduler?: AccountSheetsQuotaScheduler;
  readonly failMasterOnce?: boolean;
}) {
  const email = 'sandbox-tester@example.com';
  const accountScope = computeAccountScopeHash(email);
  const masterId = 'PATCH_MASTER_1';
  const subId = 'PATCH_SUB_1';
  const masterSheet: SheetMem = {
    spreadsheetId: masterId,
    sheetId: 0,
    title: '目录',
    formattedRows: [
      ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.youtube.com/@patch_page',
        '补修测试专页',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
        '2026-09-10',
        '2',
      ],
    ],
    formulaRows: [
      ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.youtube.com/@patch_page',
        '补修测试专页',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
        '2026-09-10',
        '2',
      ],
    ],
  };
  const subRows = [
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
  const subSheet: SheetMem = {
    spreadsheetId: subId,
    sheetId: 0,
    title: '贴文库',
    formattedRows: subRows.map((r) => [...r]),
    formulaRows: subRows.map((r) => [...r]),
  };
  const sheetsByKey = new Map<string, SheetMem>([
    [`${masterId}:目录`, masterSheet],
    [`${subId}:贴文库`, subSheet],
  ]);
  const getSheet = (id: string, title: string): SheetMem => {
    const clean = title.replace(/^'|'$/g, '').replace(/''/g, "'");
    const hit = sheetsByKey.get(`${id}:${clean}`);
    if (!hit) throw Error(`UNKNOWN_SHEET:${id}:${clean}`);
    return hit;
  };

  let failMasterRemaining = options?.failMasterOnce ? 1 : 0;
  let subWrites = 0;
  let masterWrites = 0;
  let currentEmail = email;

  const googleSheets: PluginGoogleSheetsFacade = {
    status: async () => ({ authorized: true, authorizedEmail: currentEmail, lastError: null }),
    parseSpreadsheetId: (raw) => /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw.trim(),
    getSpreadsheetMeta: async (id) => {
      const sheet = id === masterId ? masterSheet : subSheet;
      return {
        spreadsheetId: id,
        title: `Sheet ${id}`,
        sheets: [
          {
            sheetId: sheet.sheetId,
            title: sheet.title,
            rowCount: Math.max(1000, sheet.formattedRows.length + 200),
            columnCount: 26,
          },
        ],
      };
    },
    readSheetValues: async (id, name) => {
      const s = getSheet(id, name);
      return {
        formattedRows: s.formattedRows.map((r) => [...r]),
        formulaRows: s.formulaRows.map((r) => [...r]),
      };
    },
    readHeaderRow: async (id, name) => [...(getSheet(id, name).formattedRows[0] ?? [])],
    readRanges: async (id, ranges, opts) => {
      const major = opts?.majorDimension ?? 'ROWS';
      const isFormula = opts?.renderOption === 'FORMULA';
      return ranges.map((range) => {
        const bang = range.indexOf('!');
        const sheetPart = bang >= 0 ? range.slice(0, bang) : '贴文库';
        const s = getSheet(id, sheetPart);
        return sliceSheetMatrix(isFormula ? s.formulaRows : s.formattedRows, range, major);
      });
    },
    batchUpdateCells: async (id, name, updates) => {
      if (id === masterId) {
        masterWrites += 1;
        if (failMasterRemaining > 0) {
          failMasterRemaining -= 1;
          throw Error('HTTP 503 injected master failure');
        }
      } else {
        subWrites += 1;
      }
      const s = getSheet(id, name);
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
    appendRows: async (id, name, rows) => {
      if (id === masterId) masterWrites += 1;
      else subWrites += 1;
      const s = getSheet(id, name);
      for (const row of rows) {
        s.formattedRows.push([...row]);
        s.formulaRows.push([...row]);
      }
    },
    ensureSheetTab: async () => {
      throw Error('UNUSED');
    },
    createSpreadsheet: async () => {
      throw Error('UNUSED');
    },
  };

  const db = wrapSqlite(new DatabaseSync(':memory:'));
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
    label: 'patch-test',
    allowedAccountScope: accountScope,
    masterSpreadsheetId: masterId,
    masterSheetGid: 0,
    allowedSubSheets: [{ spreadsheetId: subId, sheetGid: 0 }],
  });
  const dir = await syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
    name: '补修母表',
    syncNow: true,
  });
  const page = libraryStore.listPages({ accountScope, directoryId: dir.id })[0];
  if (!page) throw Error('MISSING_PAGE');
  await syncService.syncPageSubSheet(accountScope, page.id);

  const createService = (
    quota: AccountSheetsQuotaScheduler,
    posts: readonly UnifiedPostRecord[] = [],
  ) =>
    new PostLibraryWriteService(
      host,
      libraryStore,
      writeStore,
      sandbox,
      syncService,
      metrics,
      undefined,
      {
        quotaScheduler: quota,
        todayYmdProvider: () => '2026-12-13',
        fetchCandidates: async () => posts,
        enrichPosts: async ({ posts: p }) => p,
      },
    );

  return {
    db,
    host,
    accountScope,
    masterId,
    subId,
    masterSheet,
    subSheet,
    libraryStore,
    writeStore,
    syncService,
    sandbox,
    metrics,
    page: libraryStore.getPage(accountScope, page.id) ?? page,
    createService,
    setEmail: (next: string) => {
      currentEmail = next;
    },
    getSubWrites: () => subWrites,
    getMasterWrites: () => masterWrites,
  };
}

describe('Stage 2A.1 Patch: Post-Wait Target Revalidation & Per-HTTP Quota Accounting', () => {
  it('P0 首次提交写配额等待期间目标变更防护（6 场景 + 多片中段撤权只读收口 + 预检跨读等待重验）', async () => {
    const actions = [
      'unchanged',
      'edit',
      'duplicate',
      'disable',
      'switchAccount',
      'masterEdit',
    ] as const;

    for (const action of actions) {
      const fx = await createPatchFixture();
      try {
        let time = 10_000;
        let waits = 0;
        const quota = new AccountSheetsQuotaScheduler({
          now: () => time,
          sleep: async (ms) => {
            if (++waits === 1) {
              if (action === 'edit') {
                mutateBoth(fx.subSheet, (m) => {
                  const row = m[1];
                  if (row) row[6] = '999999';
                });
              }
              if (action === 'duplicate') {
                mutateBoth(fx.subSheet, (m) =>
                  m.push([
                    '#NEW2',
                    'https://example.org/ext',
                    '',
                    '视频',
                    '',
                    '',
                    '',
                    'ext',
                    'ext',
                    '',
                    '',
                  ]),
                );
              }
              if (action === 'disable') fx.sandbox.setOverrideConfig(null);
              if (action === 'switchAccount') fx.setEmail('second@example.com');
              if (action === 'masterEdit') {
                mutateBoth(fx.masterSheet, (m) => {
                  const row = m[1];
                  if (row) row[4] = '777';
                });
              }
            }
            time += ms;
          },
        });
        const isAppend = action === 'duplicate' || action === 'masterEdit';
        const posts = [
          isAppend
            ? makePost({ postId: '#NEW2', postUrl: 'https://example.org/post/2' })
            : makePost({
                postId: '#P001',
                postUrl: 'https://www.youtube.com/watch?v=vid001',
                viewsCount: 5210,
              }),
        ];
        const svc = fx.createService(quota, posts);
        const req = {
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          options: { duplicatePolicy: 'update_metrics' as const, recentDays: 365, maxCount: 50 },
        };
        const prev = await svc.previewSinglePageUpdate({ ...req, preparePlan: true });
        if (action === 'masterEdit') {
          const origAppend = fx.host.googleSheets.appendRows;
          fx.host.googleSheets.appendRows = async (...args) => {
            await origAppend(...args);
            quota.recordRateLimitCooldown(fx.accountScope, 'write', 5000);
          };
        } else {
          quota.recordRateLimitCooldown(fx.accountScope, 'write', 5000);
        }

        const started = await svc.startSinglePageUpdateAsync({
          ...req,
          confirmSandboxTarget: true,
          previewBatchId: prev.batch.id,
        });
        for (let i = 0; i < 400 && svc.hasActiveExecution(); i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const batch = fx.writeStore.getBatch(fx.accountScope, started.id);
        const intents = fx.writeStore.listBatchIntents(fx.accountScope, started.id);
        expect(waits).toBeGreaterThan(0);

        if (action === 'unchanged') {
          expect(fx.subSheet.formattedRows[1]?.[6]).toBe('5210');
          expect(fx.getSubWrites()).toBe(1);
          expect(fx.getMasterWrites()).toBe(1);
          expect(batch?.status).toBe('completed');
          expect(intents.every((i) => i.status === 'confirmed')).toBe(true);
        } else if (action === 'edit') {
          expect(fx.subSheet.formattedRows[1]?.[6]).toBe('999999');
          expect(fx.getSubWrites()).toBe(0);
          expect(fx.getMasterWrites()).toBe(0);
          expect(batch?.status).toBe('pending_review');
          expect(intents[0]?.status).toBe('conflict');
          expect(intents[0]?.httpRequestsUsed).toBe(0);
        } else if (action === 'duplicate') {
          expect(fx.subSheet.formattedRows.filter((r) => r[0] === '#NEW2').length).toBe(1);
          expect(fx.getSubWrites()).toBe(0);
          expect(fx.getMasterWrites()).toBe(0);
          expect(batch?.status).toBe('pending_review');
          expect(batch?.newlyAddedPostIds).toEqual([]);
          expect(intents[0]?.status).toBe('conflict');
        } else if (action === 'disable' || action === 'switchAccount') {
          expect(fx.getSubWrites()).toBe(0);
          expect(fx.getMasterWrites()).toBe(0);
          expect(batch?.status).toBe('pending_review');
          expect(intents[0]?.status).toBe('planned');
          expect(intents[0]?.attemptCount).toBe(0);
        } else {
          // masterEdit
          expect(fx.masterSheet.formattedRows[1]?.[4]).toBe('777');
          expect(fx.getSubWrites()).toBe(1);
          expect(fx.getMasterWrites()).toBe(0);
          expect(batch?.status).toBe('partial');
          expect(batch?.subsheetStatus).toBe('confirmed');
          expect(batch?.masterStatus).toBe('pending_review');
        }
      } finally {
        fx.db.close();
      }
    }

    // Multi-chunk revoke mid-flight: chunk 0 already sent -> chunk 1 revoked during wait ->
    // chunk 0 settles read-only as `confirmed`, chunk 1 & 2 remain `planned` (0 extra writes, 0 master writes)!
    const fxMulti = await createPatchFixture();
    try {
      let time = 20_000;
      const quota = new AccountSheetsQuotaScheduler({
        now: () => time,
        sleep: async (ms) => {
          fxMulti.sandbox.setOverrideConfig(null);
          time += ms;
        },
      });
      const many = Array.from({ length: 105 }, (_, i) =>
        makePost({ postId: `#MC_${i}`, postUrl: `https://example.org/mc/${i}` }),
      );
      const svc = fxMulti.createService(quota, many);
      const res = await svc.executeSinglePageUpdate({
        accountScope: fxMulti.accountScope,
        pageId: fxMulti.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: many,
        onAfterChunkSubmitted: (chunkIndex) => {
          if (chunkIndex === 0) {
            quota.recordRateLimitCooldown(fxMulti.accountScope, 'write', 4000);
          }
        },
      });
      const intents = fxMulti.writeStore.listBatchIntents(fxMulti.accountScope, res.id);
      expect(fxMulti.getSubWrites()).toBe(1);
      expect(fxMulti.getMasterWrites()).toBe(0);
      expect(res.status).toBe('pending_review');
      expect(intents.map((i) => i.status)).toEqual(['confirmed', 'planned', 'planned']);
    } finally {
      fxMulti.db.close();
    }

    // Final pre-check itself crosses a READ quota wait -> must re-verify affected evidence and detect edit!
    const fxReadWait = await createPatchFixture();
    try {
      let time = 30_000;
      let sleepCount = 0;
      const quota = new AccountSheetsQuotaScheduler({
        now: () => time,
        sleep: async (ms) => {
          sleepCount += 1;
          time += ms;
          if (sleepCount === 1) {
            // After write wait finishes (t=33_000), inject a READ cooldown (t=35_000) hit by verify!
            quota.recordRateLimitCooldown(fxReadWait.accountScope, 'read', 2000);
          } else if (sleepCount === 2) {
            // Mutate target cell DURING the read wait of final verification!
            mutateBoth(fxReadWait.subSheet, (m) => {
              const row = m[1];
              if (row) row[6] = '888888';
            });
          }
        },
      });
      const posts = [
        makePost({
          postId: '#P001',
          postUrl: 'https://www.youtube.com/watch?v=vid001',
          viewsCount: 5210,
        }),
      ];
      const svc = fxReadWait.createService(quota, posts);
      const prev = await svc.previewSinglePageUpdate({
        accountScope: fxReadWait.accountScope,
        pageId: fxReadWait.page.id,
        preparePlan: true,
      });
      quota.recordRateLimitCooldown(fxReadWait.accountScope, 'write', 3000);
      const res = await svc.executeSinglePageUpdate({
        accountScope: fxReadWait.accountScope,
        pageId: fxReadWait.page.id,
        confirmSandboxTarget: true,
        previewBatchId: prev.batch.id,
        skipEnrich: true,
      });
      expect(sleepCount).toBeGreaterThanOrEqual(2);
      expect(fxReadWait.subSheet.formattedRows[1]?.[6]).toBe('888888');
      expect(fxReadWait.getSubWrites()).toBe(0);
      expect(fxReadWait.getMasterWrites()).toBe(0);
      expect(res.status).toBe('pending_review');
    } finally {
      fxReadWait.db.close();
    }
  });

  it('P0 同步覆盖续跑（resume）、母表重试（retryMasterOnly）与超长截断回写（quarantine）等待重验', async () => {
    // 1) Resume: paused after chunk 0 (50 rows); during chunk 1 write wait external duplicate added -> 0 writes!
    const fxRes = await createPatchFixture();
    try {
      let time = 40_000;
      const quota = new AccountSheetsQuotaScheduler({
        now: () => time,
        sleep: async (ms) => {
          mutateBoth(fxRes.subSheet, (m) =>
            m.push([
              '#RS_50',
              'https://example.org/ext50',
              '',
              '视频',
              '',
              '',
              '',
              'ext',
              'ext',
              '',
              '',
            ]),
          );
          time += ms;
        },
      });
      const many = Array.from({ length: 105 }, (_, i) =>
        makePost({ postId: `#RS_${i}`, postUrl: `https://example.org/rs/${i}` }),
      );
      const svc = fxRes.createService(quota, many);
      let firstBatchId = '';
      const paused = await svc.executeSinglePageUpdate({
        accountScope: fxRes.accountScope,
        pageId: fxRes.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: many,
        onAfterChunkSubmitted: (idx) => {
          if (idx === 0) {
            const active = fxRes.writeStore.listBatches(fxRes.accountScope)[0];
            if (active) {
              firstBatchId = active.id;
              svc.pauseBatch(fxRes.accountScope, active.id);
            }
          }
        },
      });
      expect(paused.status).toBe('paused');
      expect(fxRes.getSubWrites()).toBe(1);

      quota.recordRateLimitCooldown(fxRes.accountScope, 'write', 5000);
      const resumed = await svc.resumeRemainingChunks({
        accountScope: fxRes.accountScope,
        batchId: firstBatchId || paused.id,
        confirmResume: true,
      });
      const intents = fxRes.writeStore.listBatchIntents(fxRes.accountScope, resumed.id);
      expect(fxRes.getSubWrites()).toBe(1);
      expect(fxRes.getMasterWrites()).toBe(0);
      expect(fxRes.subSheet.formattedRows.filter((r) => r[0] === '#RS_50').length).toBe(1);
      expect(resumed.status).toBe('pending_review');
      expect(intents.map((i) => i.status)).toEqual(['confirmed', 'conflict', 'planned']);
    } finally {
      fxRes.db.close();
    }

    // 2) retryMasterOnly: master failed first; during retryMasterOnly write wait E2 -> 777 -> 0 writes!
    const fxMaster = await createPatchFixture({ failMasterOnce: true });
    try {
      let time = 50_000;
      const quota = new AccountSheetsQuotaScheduler({
        now: () => time,
        sleep: async (ms) => {
          mutateBoth(fxMaster.masterSheet, (m) => {
            const row = m[1];
            if (row) row[4] = '777';
          });
          time += ms;
        },
      });
      const svc = fxMaster.createService(quota);
      const first = await svc.executeSinglePageUpdate({
        accountScope: fxMaster.accountScope,
        pageId: fxMaster.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [makePost({ postId: '#RM_1', postUrl: 'https://example.org/rm/1' })],
      });
      expect(first.subsheetStatus).toBe('confirmed');
      expect(first.masterStatus).toBe('pending_review');
      expect(fxMaster.getMasterWrites()).toBe(1);

      quota.recordRateLimitCooldown(fxMaster.accountScope, 'write', 5000);
      const retried = await svc.retryMasterOnly(fxMaster.accountScope, first.id);
      expect(fxMaster.getMasterWrites()).toBe(1);
      expect(fxMaster.masterSheet.formattedRows[1]?.[4]).toBe('777');
      expect(retried.status).toBe('partial');
      expect(retried.masterStatus).toBe('pending_review');
    } finally {
      fxMaster.db.close();
    }

    // 3) Truncated Quarantine Writeback: during write wait target cell turns into formula -> 0 writes, full text kept!
    const fxQ = await createPatchFixture();
    try {
      let time = 60_000;
      const quota = new AccountSheetsQuotaScheduler({
        now: () => time,
        sleep: async (ms) => {
          // Inject empty-string-returning formula into target quarantined cell (row 4, col 9 = audioTextTranslated)
          const row = fxQ.subSheet.formulaRows[3];
          if (row) row[9] = '=IF(A4="","","")';
          time += ms;
        },
      });
      const svc = fxQ.createService(quota);
      const huge = '截断前公式防护'.repeat(8_000); // 56,000 chars
      const b = await svc.executeSinglePageUpdate({
        accountScope: fxQ.accountScope,
        pageId: fxQ.page.id,
        confirmSandboxTarget: true,
        skipEnrich: true,
        candidatePosts: [
          makePost({
            postId: '#QT_WAIT',
            postUrl: 'https://example.org/qt',
            audioTextTranslated: huge,
          }),
        ],
      });
      const q = fxQ.writeStore.listQuarantine(fxQ.accountScope, { batchId: b.id })[0];
      expect(q?.status).toBe('quarantined');
      const writesBefore = fxQ.getSubWrites();

      quota.recordRateLimitCooldown(fxQ.accountScope, 'write', 5000);
      await expect(
        svc.executeTruncatedQuarantineWrite({
          accountScope: fxQ.accountScope,
          quarantineId: q?.id ?? '',
          confirmed: true,
        }),
      ).rejects.toThrow(/FORMULA_CELL_PROTECTED/);
      expect(fxQ.getSubWrites()).toBe(writesBefore);
      expect(fxQ.subSheet.formulaRows[3]?.[9]).toBe('=IF(A4="","","")');
      const qAfter = fxQ.writeStore.getQuarantine(fxQ.accountScope, q?.id ?? '');
      expect(qAfter?.status).toBe('quarantined');
      expect(qAfter?.fullValue).toBe(huge);
    } finally {
      fxQ.db.close();
    }
  });

  it('P0 写配额等待期间暂停/停止阻止尚未发出分片，账本严格保持 planned 且 attemptCount=0', async () => {
    for (const controlKind of ['pause', 'stop'] as const) {
      const fx = await createPatchFixture();
      try {
        let time = 70_000;
        let activeSvc: PostLibraryWriteService | null = null;
        let activeBatchId = '';
        const quota = new AccountSheetsQuotaScheduler({
          now: () => time,
          sleep: async (ms, signal) => {
            if (activeSvc && activeBatchId) {
              if (controlKind === 'pause') activeSvc.pauseBatch(fx.accountScope, activeBatchId);
              else activeSvc.stopBatch(fx.accountScope, activeBatchId);
            }
            if (signal?.aborted) throw new SheetsQuotaAbortedError();
            time += ms;
          },
        });
        const posts = [
          makePost({
            postId: '#P001',
            postUrl: 'https://www.youtube.com/watch?v=vid001',
            viewsCount: 4444,
          }),
        ];
        const svc = fx.createService(quota, posts);
        activeSvc = svc;
        const prev = await svc.previewSinglePageUpdate({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          preparePlan: true,
        });
        quota.recordRateLimitCooldown(fx.accountScope, 'write', 5000);
        const started = await svc.startSinglePageUpdateAsync({
          accountScope: fx.accountScope,
          pageId: fx.page.id,
          confirmSandboxTarget: true,
          previewBatchId: prev.batch.id,
        });
        activeBatchId = started.id;
        for (let i = 0; i < 400 && svc.hasActiveExecution(); i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const done = fx.writeStore.getBatch(fx.accountScope, started.id);
        const intents = fx.writeStore.listBatchIntents(fx.accountScope, started.id);
        expect(fx.getSubWrites()).toBe(0);
        expect(fx.getMasterWrites()).toBe(0);
        expect(fx.subSheet.formattedRows[1]?.[6]).toBe('3000');
        expect(done?.status).toBe(controlKind === 'pause' ? 'paused' : 'stopped');
        expect(intents[0]?.status).toBe('planned');
        expect(intents[0]?.attemptCount).toBe(0);
        expect(intents[0]?.httpRequestsUsed).toBe(0);
      } finally {
        fx.db.close();
      }
    }
  });

  it('P1 每次真实 HTTP 发送前扣减配额：单范围、41 范围拆包、429 重试共享冷却、跨账号隔离与拆包中途取消', async () => {
    const fx = await createPatchFixture();
    try {
      // 1) one / split / retry with fake clock (0 real sleep!)
      for (const mode of ['one', 'split', 'retry'] as const) {
        let time = 100_000;
        let fetchCalls = 0;
        const sleepLog: number[] = [];
        const quota = new AccountSheetsQuotaScheduler({
          now: () => time,
          sleep: async (ms) => {
            sleepLog.push(ms);
            time += ms;
          },
        });
        const client = new GoogleSheetsRestClient(
          { getValidAccessToken: async () => 'fake-token' },
          async (input) => {
            fetchCalls += 1;
            if (mode === 'retry' && fetchCalls === 1) {
              return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
                status: 429,
                headers: { 'retry-after': '5' },
              });
            }
            const url =
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const ranges = new URL(url).searchParams.getAll('ranges');
            return new Response(
              JSON.stringify({ valueRanges: ranges.map((range) => ({ range, values: [['ok']] })) }),
              { status: 200 },
            );
          },
        );
        const rawHost: PluginHostSdk = {
          ...fx.host,
          googleSheets: { ...fx.host.googleSheets, readRanges: client.readRanges },
        };
        const collector = new BatchSheetsMetricsCollector({
          accountScope: fx.accountScope,
          batchId: `sim_${mode}`,
          phase: 'execution',
        });
        const readHost = createMeteredReadHostForWrite(rawHost, fx.metrics, {
          accountScope: fx.accountScope,
          collector,
          quota,
        });
        const ranges = Array.from(
          { length: mode === 'split' ? 41 : 1 },
          (_, i) => `'test'!A${i + 1}`,
        );
        const readRangesFn = readHost.googleSheets.readRanges;
        expect(readRangesFn).toBeDefined();
        if (!readRangesFn) return;
        await collector.run(() => readRangesFn(fx.subId, ranges));
        const snap = collector.snapshot();
        const used = quota.inspectLane(fx.accountScope, 'read').usedInWindow;
        expect(snap.metricsSource).toBe('http_actual');
        expect(snap.readCount).toBe(fetchCalls);
        expect(used).toBe(fetchCalls);
        if (mode === 'one') expect(fetchCalls).toBe(1);
        if (mode === 'split') expect(fetchCalls).toBe(2);
        if (mode === 'retry') {
          expect(fetchCalls).toBe(2);
          expect(snap.httpRetryCount).toBe(1);
          expect(sleepLog).toContain(5000);
        }
      }

      // 2) Same-account 429 cooldown blocks sibling on accA while accB proceeds immediately,
      //    and aborting signal during 2nd split packet wait prevents 2nd HTTP fetch!
      let time = 200_000;
      const pendingSleeps: Array<{
        wakeAt: number;
        resolve: () => void;
        reject: (e: unknown) => void;
      }> = [];
      const quota = new AccountSheetsQuotaScheduler({
        windowMs: 60_000,
        readSoftLimit: 1,
        readVerifyLimit: 2,
        now: () => time,
        sleep: (ms, sig) => {
          if (sig?.aborted) return Promise.reject(new SheetsQuotaAbortedError());
          return new Promise<void>((resolve, reject) => {
            const entry = { wakeAt: time + ms, resolve, reject };
            pendingSleeps.push(entry);
            sig?.addEventListener(
              'abort',
              () => {
                const idx = pendingSleeps.indexOf(entry);
                if (idx >= 0) pendingSleeps.splice(idx, 1);
                reject(new SheetsQuotaAbortedError());
              },
              { once: true },
            );
          });
        },
      });
      let splitCalls = 0;
      const splitClient = new GoogleSheetsRestClient(
        { getValidAccessToken: async () => 'fake-token' },
        async (input) => {
          splitCalls += 1;
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const ranges = new URL(url).searchParams.getAll('ranges');
          return new Response(
            JSON.stringify({ valueRanges: ranges.map((range) => ({ range, values: [['ok']] })) }),
            { status: 200 },
          );
        },
      );
      const ac = new AbortController();
      const rawHost: PluginHostSdk = {
        ...fx.host,
        googleSheets: { ...fx.host.googleSheets, readRanges: splitClient.readRanges },
      };
      const readHostAccA = createMeteredReadHostForWrite(rawHost, fx.metrics, {
        accountScope: 'accA',
        quota,
        priority: 'normal',
        signal: ac.signal,
      });
      const readHostAccB = createMeteredReadHostForWrite(rawHost, fx.metrics, {
        accountScope: 'accB',
        quota,
        priority: 'normal',
      });
      const ranges41 = Array.from({ length: 41 }, (_, i) => `'test'!A${i + 1}`);
      const readRangesA = readHostAccA.googleSheets.readRanges;
      const readRangesB = readHostAccB.googleSheets.readRanges;
      expect(readRangesA && readRangesB).toBeTruthy();
      if (!readRangesA || !readRangesB) return;
      const splitPromise = readRangesA(fx.subId, ranges41);
      await new Promise((r) => setTimeout(r, 10));
      // Packet 1 succeeded (used 1/1 on accA); packet 2 is now waiting for window release!
      expect(splitCalls).toBe(1);
      // High-priority post-write verify read on accA preempts queued normal packet 2 using reserved verify headroom (2/2)!
      const verifyReadHostA = createMeteredReadHostForWrite(rawHost, fx.metrics, {
        accountScope: 'accA',
        quota,
        priority: 'high',
        signal: null,
      });
      await verifyReadHostA.googleSheets.readRanges?.(fx.subId, ["'test'!A1"]);
      expect(splitCalls).toBe(2);
      // Account B is completely isolated and succeeds immediately without waiting!
      await readRangesB(fx.subId, ["'test'!A1"]);
      expect(splitCalls).toBe(3);
      // Abort accA during packet 2 wait -> throws SheetsQuotaAbortedError WITHOUT sending packet 2!
      ac.abort('USER_CANCELLED');
      await expect(splitPromise).rejects.toBeInstanceOf(SheetsQuotaAbortedError);
      expect(splitCalls).toBe(3);

      // 3) Pure in-memory mock facade (no GoogleSheetsRestClient) still charges quota and reports `estimated`
      const mockCollector = new BatchSheetsMetricsCollector({
        accountScope: 'accMock',
        batchId: 'mock_only',
        phase: 'execution',
      });
      const mockQuota = new AccountSheetsQuotaScheduler();
      const mockReadHost = createMeteredReadHostForWrite(fx.host, fx.metrics, {
        accountScope: 'accMock',
        collector: mockCollector,
        quota: mockQuota,
      });
      const mockReadRanges = mockReadHost.googleSheets.readRanges;
      expect(mockReadRanges).toBeDefined();
      if (!mockReadRanges) return;
      await mockCollector.run(() => mockReadRanges(fx.subId, ["'贴文库'!1:1"]));
      expect(mockCollector.snapshot().metricsSource).toBe('estimated');
      expect(mockCollector.snapshot().readCount).toBe(1);
      expect(mockQuota.inspectLane('accMock', 'read').usedInWindow).toBe(1);
    } finally {
      fx.db.close();
    }
  });
});
