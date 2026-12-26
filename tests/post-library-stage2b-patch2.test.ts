import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
} from '../src/shared/plugin-sdk.js';
import {
  PostLibraryBackfillService,
  type BackfillSimulatedProviders,
} from '../plugins/post-exporter/server/library-backfill-service.js';
import { PostLibraryBackfillStore } from '../plugins/post-exporter/server/library-backfill-store.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { registerLibraryWriteRoutes } from '../plugins/post-exporter/server/library-write-routes.js';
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

function sliceMatrix(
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
  '缩略图',
  '点赞量',
  '评论量',
  '贴文正文',
  '贴文信息翻译',
  '贴文音频文本',
  '贴文音频文本翻译',
];

const MASTER_HEADERS = ['专页名字', '专页链接', '平台', '子表链接', '最近导贴日期', '导贴数量'];

function makeRow(
  overrides: Partial<{
    readonly postId: string;
    readonly url: string;
    readonly type: string;
    readonly content: string;
    readonly zh: string;
    readonly audio: string;
    readonly audioZh: string;
  }> = {},
): string[] {
  return [
    overrides.postId ?? '#YT000000001',
    overrides.url ?? 'https://www.youtube.com/watch?v=patch2vid01',
    '2026-12-10',
    overrides.type ?? '视频',
    '',
    '500',
    '20',
    overrides.content ?? 'Original source body',
    overrides.zh ?? '',
    overrides.audio ?? '',
    overrides.audioZh ?? '',
  ];
}

interface SheetMemory {
  formattedRows: string[][];
  formulaRows: string[][];
}

interface Patch2RuntimeHooks {
  onBatchUpdateCells?: (
    spreadsheetId: string,
    updates: ReadonlyArray<{
      readonly rowNumber: number;
      readonly colIndex: number;
      readonly value: string;
    }>,
    apply: () => void,
  ) => void;
  onAfterReadRanges?: (
    spreadsheetId: string,
    ranges: readonly string[],
    rawDb: DatabaseSync,
  ) => void;
  providers?: Partial<BackfillSimulatedProviders>;
}

const DEFAULT_PROVIDERS: BackfillSimulatedProviders = {
  transcribeAudio: async () => ({ status: 'ok', text: 'AUTO' }),
  translateText: async ({ sourceText }) => ({ text: `ZH ${sourceText}` }),
};

async function openPatch2Stack(params: {
  readonly dbPath: string;
  readonly subSheet: SheetMemory;
  readonly masterSheet: SheetMemory;
  readonly writeCallsLog: Array<{
    readonly spreadsheetId: string;
    readonly updates: ReadonlyArray<{
      readonly rowNumber: number;
      readonly colIndex: number;
      readonly value: string;
    }>;
  }>;
  readonly hooks?: Patch2RuntimeHooks;
  readonly seedSync?: boolean;
}) {
  const email = 'patch2-test@example.com';
  const accountScope = computeAccountScopeHash(email);
  const masterId = 'MASTER_PATCH2_001';
  const subId = 'SUB_PATCH2_001';
  const rawDb = new DatabaseSync(params.dbPath);
  const db = wrapSqlite(rawDb);
  const libraryStore = new PostLibraryStore(db);
  const writeStore = new PostLibraryWriteStore(db);
  const backfillStore = new PostLibraryBackfillStore(db);

  const googleSheets: PluginGoogleSheetsFacade = {
    status: async () => ({
      authorized: true,
      authorizedEmail: email,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    }),
    parseSpreadsheetId: (raw) => {
      const m = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
      return m?.[1] ?? raw;
    },
    extractSheetGid: (raw) => {
      const m = /[?&#]gid=(\d+)/.exec(raw);
      return m?.[1] ? Number.parseInt(m[1], 10) : null;
    },
    getSpreadsheetMeta: async (id) => ({
      spreadsheetId: id,
      title: id === masterId ? 'Patch2 Master' : 'Patch2 Sub',
      url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${id === masterId ? 0 : 101}`,
      sheets: [
        {
          sheetId: id === masterId ? 0 : 101,
          title: id === masterId ? '目录表' : '贴文库',
          rowCount: 100,
          columnCount: 20,
        },
      ],
    }),
    readRanges: async (id, ranges, opts) => {
      const target = id === masterId ? params.masterSheet : params.subSheet;
      const matrix = opts?.renderOption === 'FORMULA' ? target.formulaRows : target.formattedRows;
      const major = opts?.majorDimension ?? 'ROWS';
      const out = ranges.map((r) => sliceMatrix(matrix, r, major));
      params.hooks?.onAfterReadRanges?.(id, ranges, rawDb);
      return out;
    },
    readSheetValues: async (id) => {
      const target = id === masterId ? params.masterSheet : params.subSheet;
      return {
        formattedRows: target.formattedRows.map((r) => [...r]),
        formulaRows: target.formulaRows.map((r) => [...r]),
      };
    },
    readHeaderRow: async (id) => {
      const target = id === masterId ? params.masterSheet : params.subSheet;
      return [...(target.formattedRows[0] ?? [])];
    },
    ensureSheetTab: async () => {
      throw Error('UNEXPECTED_ENSURE_TAB');
    },
    batchUpdateRanges: async () => ({ updatedCells: 0 }),
    appendRows: async () => ({ updatedRows: 0, updatedRange: '' }),
    batchUpdateCells: async (id, _title, updates) => {
      params.writeCallsLog.push({ spreadsheetId: id, updates: [...updates] });
      const target = id === masterId ? params.masterSheet : params.subSheet;
      const apply = () => {
        for (const u of updates) {
          while (target.formattedRows.length < u.rowNumber) {
            target.formattedRows.push(new Array(SUB_HEADERS.length).fill(''));
            target.formulaRows.push(new Array(SUB_HEADERS.length).fill(''));
          }
          target.formattedRows[u.rowNumber - 1]![u.colIndex] = u.value;
          target.formulaRows[u.rowNumber - 1]![u.colIndex] = u.value;
        }
      };
      if (params.hooks?.onBatchUpdateCells) {
        params.hooks.onBatchUpdateCells(id, updates, apply);
      } else {
        apply();
      }
      return { updatedCells: updates.length };
    },
    createSpreadsheet: async () => ({ spreadsheetId: 'unused', spreadsheetUrl: '' }),
  };

  type RouteHandler = (req: {
    readonly method: string;
    readonly path: string;
    readonly query: Record<string, string>;
    readonly body: unknown;
  }) => Promise<unknown>;
  const routes = new Map<string, RouteHandler>();

  const host = {
    googleSheets,
    events: { emit: () => {} },
    http: {
      registerRoute: (method: string, routePath: string, handler: RouteHandler) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    },
    log: () => {},
  } as unknown as PluginHostSdk;

  const sandbox = new Stage2ASandboxGuard(os.tmpdir());
  sandbox.setOverrideConfig({
    version: 1,
    enabled: true,
    allowedAccountScope: accountScope,
    allowedAccountEmailMasked: 'pa***@example.com',
    masterSpreadsheetId: masterId,
    masterSheetGid: 0,
    allowedSubSheets: [{ spreadsheetId: subId, sheetGid: 101, label: 'Patch2 Sub' }],
    label: 'Patch2 Sandbox',
  });
  const metrics = new LibraryRequestMetricsTracker();
  const quotaScheduler = new AccountSheetsQuotaScheduler();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics, undefined, {
    quotaScheduler,
  });
  const writeService = new PostLibraryWriteService(
    host,
    libraryStore,
    writeStore,
    sandbox,
    syncService,
    metrics,
    undefined,
    { quotaScheduler },
  );
  const providers: BackfillSimulatedProviders = {
    ...DEFAULT_PROVIDERS,
    ...(params.hooks?.providers ?? {}),
  };
  const backfillService = new PostLibraryBackfillService(
    host,
    libraryStore,
    writeStore,
    backfillStore,
    sandbox,
    metrics,
    quotaScheduler,
    { providers },
  );

  registerLibraryWriteRoutes({
    host,
    libraryStore,
    writeStore,
    sandbox,
    writeService,
    backfillService,
    metrics,
    requireAuthorizedScope: async () => ({ ok: true, accountScope }),
  });

  let pageId: string;
  try {
    if (params.seedSync) {
      const dirRes = await syncService.connectAndOptionallySyncDirectory({
        accountScope,
        spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
        sheetName: '目录表',
        syncNow: true,
      });
      const pages = libraryStore.listPages({ accountScope, directoryId: dirRes.id });
      pageId = pages[0]!.id;
      await syncService.syncPageSubSheet(accountScope, pageId);
    } else {
      const dirs = libraryStore.listDirectories(accountScope);
      const pages = libraryStore.listPages({ accountScope, directoryId: dirs[0]!.id });
      pageId = pages[0]!.id;
    }
  } catch (err) {
    rawDb.close();
    throw err;
  }

  return {
    accountScope,
    masterId,
    subId,
    pageId,
    rawDb,
    libraryStore,
    writeStore,
    backfillStore,
    writeService,
    backfillService,
    routes,
    callRoute: async (method: string, routePath: string, body: unknown) => {
      const h = routes.get(`${method} ${routePath}`);
      if (!h) throw Error(`Missing route ${method} ${routePath}`);
      return (await h({ method, path: routePath, query: {}, body })) as Record<string, unknown>;
    },
  };
}

function makeDefaultSheets(rows: readonly string[][] = [makeRow()]) {
  const masterRows = [
    [...MASTER_HEADERS],
    [
      'Patch2 Page',
      'https://www.youtube.com/@patch2',
      'youtube',
      'https://docs.google.com/spreadsheets/d/SUB_PATCH2_001/edit#gid=101',
      '2026-12-10',
      String(rows.length),
    ],
  ];
  const subRows = [[...SUB_HEADERS], ...rows.map((r) => [...r])];
  return {
    masterSheet: {
      formattedRows: masterRows.map((r) => [...r]),
      formulaRows: masterRows.map((r) => [...r]),
    },
    subSheet: {
      formattedRows: subRows.map((r) => [...r]),
      formulaRows: subRows.map((r) => [...r]),
    },
  };
}

describe('Stage 2B Patch 2 — Quarantine Mutual Exclusion, Recovery, Binding Re-Verify & Whole-Chunk Audio', () => {
  it('Group A & C: keep-local vs truncate mutual exclusion, anti-replay, summary & full/written separation', async () => {
    const { masterSheet, subSheet } = makeDefaultSheets();
    const writes: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    const hugeText = 'Z'.repeat(52_000);
    const fx = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet,
      subSheet,
      writeCallsLog: writes,
      seedSync: true,
      hooks: {
        providers: { translateText: async () => ({ text: hugeText }) },
      },
    });
    try {
      // 1) Keep-local first -> delayed truncate rejected with 409, 0 writes, full text preserved
      const prev1 = (
        await fx.backfillService.previewTargetedBackfill({
          accountScope: fx.accountScope,
          pageId: fx.pageId,
          fieldGroup: 'zh',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx.backfillService.startTargetedBackfill({
        accountScope: fx.accountScope,
        pageId: fx.pageId,
        previewBatchId: prev1.batchId,
        optionsFingerprint: prev1.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      const q1 = fx.writeStore.listQuarantine(fx.accountScope, { batchId: prev1.batchId })[0]!;
      const keepRes = await fx.callRoute('POST', '/library/write/quarantine/keep-local', {
        quarantineId: q1.id,
      });
      expect(keepRes.ok).toBe(true);
      const staleTrunc = await fx.callRoute('POST', '/library/write/quarantine/truncate-write', {
        quarantineId: q1.id,
        confirmed: true,
      });
      expect(staleTrunc.status).toBe(409);
      expect((staleTrunc.body as { code?: string }).code).toBe('QUARANTINE_ALREADY_RESOLVED_LOCAL');
      expect(writes.length).toBe(0);
      expect(fx.writeStore.getQuarantine(fx.accountScope, q1.id)?.fullValue).toBe(hugeText);
      const b1 = fx.writeStore.getBatch(fx.accountScope, prev1.batchId)!;
      expect(b1.backfillSummary?.confirmedCellCount).toBe(0);
      expect(b1.backfillSummary?.quarantinedFieldCount).toBe(0);
      expect(b1.backfillSummary?.skippedFieldCount).toBe(1);
      expect(b1.backfillSummary?.backfilledPostIds).toEqual([]);

      // Idempotent repeat keep-local returns same decision with 0 writes
      const keepAgain = await fx.callRoute('POST', '/library/write/quarantine/keep-local', {
        quarantineId: q1.id,
      });
      expect(keepAgain.ok).toBe(true);
      expect(writes.length).toBe(0);

      // 2) Truncate succeeds -> summary updates + full text & written truncated value preserved separately + anti-replay after manual clear
      const prev2 = (
        await fx.backfillService.previewTargetedBackfill({
          accountScope: fx.accountScope,
          pageId: fx.pageId,
          fieldGroup: 'zh',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx.backfillService.startTargetedBackfill({
        accountScope: fx.accountScope,
        pageId: fx.pageId,
        previewBatchId: prev2.batchId,
        optionsFingerprint: prev2.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      const q2 = fx.writeStore.listQuarantine(fx.accountScope, { batchId: prev2.batchId })[0]!;
      const truncOk = await fx.callRoute('POST', '/library/write/quarantine/truncate-write', {
        quarantineId: q2.id,
        confirmed: true,
      });
      expect(truncOk.ok).toBe(true);
      expect(writes.length).toBe(1);
      const b2 = fx.writeStore.getBatch(fx.accountScope, prev2.batchId)!;
      expect(b2.status).toBe('completed');
      expect(b2.backfillSummary?.confirmedCellCount).toBe(1);
      expect(b2.backfillSummary?.quarantinedFieldCount).toBe(0);
      expect(b2.backfillSummary?.backfilledPostIds).toEqual(['#YT000000001']);
      const fieldRes = fx.backfillStore.listCombinedItems(fx.accountScope, prev2.batchId)[0]!;
      expect(fieldRes.result.status).toBe('confirmed');
      expect(fieldRes.result.generatedValue).toBe(hugeText);
      expect(fieldRes.result.writtenValue?.length).toBe(49_500);
      expect(
        fx.libraryStore.getAllPostsForPage(fx.accountScope, fx.pageId)[0]?.contentTextZh.length,
      ).toBe(49_500);

      // Manual clear I2 -> replaying old truncate confirmation MUST be rejected (409) and keep I2 empty!
      subSheet.formattedRows[1]![8] = '';
      subSheet.formulaRows[1]![8] = '';
      const replay = await fx.callRoute('POST', '/library/write/quarantine/truncate-write', {
        quarantineId: q2.id,
        confirmed: true,
      });
      expect(replay.status).toBe(409);
      expect((replay.body as { code?: string }).code).toBe('QUARANTINE_ALREADY_WRITTEN');
      expect(writes.length).toBe(1);
      expect(subSheet.formattedRows[1]![8]).toBe('');

      // Calling keep-local after written_truncated also returns 409!
      const keepAfterWrite = await fx.callRoute('POST', '/library/write/quarantine/keep-local', {
        quarantineId: q2.id,
      });
      expect(keepAfterWrite.status).toBe(409);
      expect((keepAfterWrite.body as { code?: string }).code).toBe('QUARANTINE_ALREADY_WRITTEN');
    } finally {
      fx.rawDb.close();
    }
  });

  it('Group C (Disk SQLite Restart): lost-ACK truncated write & mid-claim crash never duplicate-write across close/reopen', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-patch2-restart-'));
    const dbPath = path.join(tmpDir, 'library.sqlite');
    const hugeText = 'Q'.repeat(52_000);
    const { masterSheet, subSheet } = makeDefaultSheets([
      makeRow({ postId: '#YT000000001', content: 'Row 2 huge' }),
      makeRow({ postId: '#YT000000002', content: 'Row 3 flaky' }),
    ]);
    const writes: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];

    let batchId = '';
    let quarantineId = '';
    try {
      // Phase 1: run before crash — Row 2 quarantined, Row 3 service_failed; truncated write lands in I2 then throws LOST_ACK!
      const fx1 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: true,
        hooks: {
          providers: {
            translateText: async ({ target }) => {
              if (target.sheetRowNumber === 3) throw Error('TEMP_NET_ERR');
              return { text: hugeText };
            },
          },
          onBatchUpdateCells: (_id, _u, apply) => {
            apply();
            throw Error('LOST_ACK');
          },
        },
      });
      try {
        const prev = (
          await fx1.backfillService.previewTargetedBackfill({
            accountScope: fx1.accountScope,
            pageId: fx1.pageId,
            fieldGroup: 'zh',
            mode: 'spec',
            rowSpec: '2-3',
            selectedPostRowIds: [],
          })
        ).preview;
        batchId = prev.batchId;
        await fx1.backfillService.startTargetedBackfill({
          accountScope: fx1.accountScope,
          pageId: fx1.pageId,
          previewBatchId: batchId,
          optionsFingerprint: prev.optionsFingerprint,
          confirmSandboxTarget: true,
        });
        const q = fx1.writeStore.listQuarantine(fx1.accountScope, { batchId })[0]!;
        quarantineId = q.id;
        await expect(
          fx1.writeService.executeTruncatedQuarantineWrite({
            accountScope: fx1.accountScope,
            quarantineId,
            confirmed: true,
          }),
        ).rejects.toThrow('LOST_ACK');
        expect(writes.length).toBe(1);
        expect(subSheet.formattedRows[1]![8]?.length).toBe(49_500);
      } finally {
        // Hard close disk SQLite to simulate process restart!
        fx1.rawDb.close();
      }

      // Phase 2: reopen SAME disk SQLite file, run crash recovery, verify ZERO duplicate writes & clean reconcile!
      const fx2 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: false,
        hooks: {
          providers: {
            translateText: async () => ({ text: 'ROW3_RECOVERED' }),
          },
        },
      });
      try {
        fx2.writeStore.recoverInterruptedBatches();

        // Stale truncate & keep-local MUST both be rejected while pending_review (0 extra writes)!
        const staleTrunc = await fx2.callRoute('POST', '/library/write/quarantine/truncate-write', {
          quarantineId,
          confirmed: true,
        });
        expect(staleTrunc.status).toBe(409);
        const staleKeep = await fx2.callRoute('POST', '/library/write/quarantine/keep-local', {
          quarantineId,
        });
        expect(staleKeep.status).toBe(409);
        // Normal resume MUST be blocked until reconcile settles the pending quarantine intent!
        await expect(
          fx2.backfillService.resumeBatch({
            accountScope: fx2.accountScope,
            batchId,
            confirmResume: true,
          }),
        ).rejects.toThrow(/RECONCILE|核对/);
        expect(writes.length).toBe(1);

        // Read-only reconcile settles Row 2's truncated write ONCE (0 writes) while keeping Row 3 `service_failed` -> `partial`!
        const rec = await fx2.backfillService.reconcileBatch(fx2.accountScope, batchId);
        expect(writes.length).toBe(1);
        expect(rec.batch.status).toBe('partial');
        expect(rec.batch.backfillSummary?.confirmedCellCount).toBe(1);
        expect(rec.batch.backfillSummary?.failedFieldCount).toBe(1);
        expect(rec.batch.backfillSummary?.quarantinedFieldCount).toBe(0);
        expect(rec.batch.backfillSummary?.backfilledPostIds).toEqual(['#YT000000001']);
        expect(fx2.writeStore.getQuarantine(fx2.accountScope, quarantineId)?.status).toBe(
          'written_truncated',
        );
        expect(fx2.writeStore.getQuarantine(fx2.accountScope, quarantineId)?.fullValue).toBe(
          hugeText,
        );

        // Explicit resume now retries ONLY Row 3 (`service_failed`), NEVER re-sends Row 2 as full text!
        const resumed = await fx2.backfillService.resumeBatch({
          accountScope: fx2.accountScope,
          batchId,
          confirmResume: true,
        });
        expect(resumed.status).toBe('completed');
        expect(writes.length).toBe(2);
        expect(writes[1]!.updates.map((u) => [u.rowNumber, u.colIndex + 1])).toEqual([[3, 9]]);
        expect(subSheet.formattedRows[1]![8]?.length).toBe(49_500);
        expect(subSheet.formattedRows[2]![8]).toBe('ROW3_RECOVERED');
        expect(resumed.backfillSummary?.confirmedCellCount).toBe(2);
      } finally {
        fx2.rawDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Group C (Disk SQLite Restart #2): submitting claim crash + manual remote edit detects conflict without overwrite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-patch2-crash-'));
    const dbPath = path.join(tmpDir, 'library.sqlite');
    const hugeText = 'M'.repeat(52_000);
    const { masterSheet, subSheet } = makeDefaultSheets();
    const writes: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];

    let batchId = '';
    let quarantineId = '';
    try {
      const fx1 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: true,
        hooks: {
          providers: { translateText: async () => ({ text: hugeText }) },
          onBatchUpdateCells: () => {
            throw Error('SOCKET_DROP');
          },
        },
      });
      try {
        const prev = (
          await fx1.backfillService.previewTargetedBackfill({
            accountScope: fx1.accountScope,
            pageId: fx1.pageId,
            fieldGroup: 'zh',
            mode: 'spec',
            rowSpec: '2',
            selectedPostRowIds: [],
          })
        ).preview;
        batchId = prev.batchId;
        await fx1.backfillService.startTargetedBackfill({
          accountScope: fx1.accountScope,
          pageId: fx1.pageId,
          previewBatchId: batchId,
          optionsFingerprint: prev.optionsFingerprint,
          confirmSandboxTarget: true,
        });
        const q = fx1.writeStore.listQuarantine(fx1.accountScope, { batchId })[0]!;
        quarantineId = q.id;
        await fx1.writeService
          .executeTruncatedQuarantineWrite({
            accountScope: fx1.accountScope,
            quarantineId,
            confirmed: true,
          })
          .catch(() => {});
        // Force SQLite rows back into mid-flight `submitting` to simulate instant SIGKILL mid-request!
        fx1.rawDb
          .prepare("UPDATE library_oversize_quarantine SET status = 'submitting' WHERE id = ?")
          .run(quarantineId);
        fx1.rawDb
          .prepare(
            "UPDATE library_write_intents SET status = 'submitting' WHERE batch_id = ? AND target_kind = 'quarantine_truncate'",
          )
          .run(batchId);
      } finally {
        fx1.rawDb.close();
      }

      // Remote cell was manually edited while process was down
      subSheet.formattedRows[1]![8] = 'MANUAL_HUMAN_TEXT';
      subSheet.formulaRows[1]![8] = 'MANUAL_HUMAN_TEXT';

      const fx2 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: false,
      });
      try {
        const recov = fx2.writeStore.recoverInterruptedBatches();
        expect(recov.intentsMarkedUnknown).toBeGreaterThanOrEqual(1);
        expect(fx2.writeStore.getQuarantine(fx2.accountScope, quarantineId)?.status).toBe(
          'pending_review',
        );

        // Read-only reconcile detects manual edit -> conflict, 0 overwrite, 0 mirror pollution!
        await fx2.backfillService.reconcileBatch(fx2.accountScope, batchId);
        expect(writes.length).toBe(1);
        expect(subSheet.formattedRows[1]![8]).toBe('MANUAL_HUMAN_TEXT');
        const b = fx2.writeStore.getBatch(fx2.accountScope, batchId)!;
        expect(b.backfillSummary?.confirmedCellCount).toBe(0);
        expect(b.backfillSummary?.conflictFieldCount).toBe(1);
        expect(
          fx2.libraryStore.getAllPostsForPage(fx2.accountScope, fx2.pageId)[0]?.contentTextZh,
        ).toBe('');
      } finally {
        fx2.rawDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Group B: binding_generation A->B->A drift during reconcile readback blocks confirmation and mirror projection', async () => {
    const { masterSheet, subSheet } = makeDefaultSheets();
    const writes: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    let afterSend = false;
    let driftInjected = false;
    let failReadback = true;
    const fx = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet,
      subSheet,
      writeCallsLog: writes,
      seedSync: true,
      hooks: {
        onBatchUpdateCells: (_id, _u, apply) => {
          apply();
          afterSend = true;
          throw Error('LOST_ACK');
        },
        onAfterReadRanges: (_id, _ranges, rawDb) => {
          if (afterSend && failReadback) {
            throw Error('TEMP_READ_FAIL');
          }
          if (afterSend && !failReadback && !driftInjected) {
            rawDb
              .prepare(
                'UPDATE library_pages SET binding_generation = binding_generation + 2 WHERE id = ?',
              )
              .run(fx.pageId);
            driftInjected = true;
          }
        },
      },
    });
    try {
      const prev = (
        await fx.backfillService.previewTargetedBackfill({
          accountScope: fx.accountScope,
          pageId: fx.pageId,
          fieldGroup: 'zh',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx.backfillService.startTargetedBackfill({
        accountScope: fx.accountScope,
        pageId: fx.pageId,
        previewBatchId: prev.batchId,
        optionsFingerprint: prev.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      expect(fx.writeStore.getBatch(fx.accountScope, prev.batchId)?.status).toBe('pending_review');

      failReadback = false;
      await fx.backfillService.reconcileBatch(fx.accountScope, prev.batchId);
      expect(driftInjected).toBe(true);
      const b = fx.writeStore.getBatch(fx.accountScope, prev.batchId)!;
      expect(b.backfillSummary?.confirmedCellCount).toBe(0);
      expect(b.backfillSummary?.conflictFieldCount).toBe(1);
      expect(writes.length).toBe(1);
      expect(fx.libraryStore.getAllPostsForPage(fx.accountScope, fx.pageId)[0]?.contentTextZh).toBe(
        '',
      );
    } finally {
      fx.rawDb.close();
    }
  });

  it('Group D: audio whole-chunk unlanded recovers cleanly on reconcile+resume, while stopped/manual/partial/formula stay strict', async () => {
    // Subcase 1: whole-chunk unlanded -> reconcile (0 writes) -> resume ([1, 1, 0] calls, J & K confirmed)
    const s1 = makeDefaultSheets();
    const w1: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    let attempt1 = 0;
    const fx1 = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet: s1.masterSheet,
      subSheet: s1.subSheet,
      writeCallsLog: w1,
      seedSync: true,
      hooks: {
        onBatchUpdateCells: (_id, _u, apply) => {
          if (++attempt1 === 1) throw Error('NO_NETWORK');
          apply();
        },
      },
    });
    try {
      const prev = (
        await fx1.backfillService.previewTargetedBackfill({
          accountScope: fx1.accountScope,
          pageId: fx1.pageId,
          fieldGroup: 'audio',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx1.backfillService.startTargetedBackfill({
        accountScope: fx1.accountScope,
        pageId: fx1.pageId,
        previewBatchId: prev.batchId,
        optionsFingerprint: prev.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      expect(fx1.writeStore.getBatch(fx1.accountScope, prev.batchId)?.status).toBe(
        'pending_review',
      );
      await fx1.backfillService.reconcileBatch(fx1.accountScope, prev.batchId);
      expect(w1.length).toBe(1);
      const resumed = await fx1.backfillService.resumeBatch({
        accountScope: fx1.accountScope,
        batchId: prev.batchId,
        confirmResume: true,
      });
      expect(resumed.status).toBe('completed');
      expect(resumed.backfillSummary?.confirmedCellCount).toBe(2);
      expect(resumed.backfillSummary?.serviceCalls.audioTranscribe).toBe(1);
      expect(resumed.backfillSummary?.serviceCalls.audioTranslate).toBe(1);
      expect(s1.subSheet.formattedRows[1]![9]).toBe('AUTO');
      expect(s1.subSheet.formattedRows[1]![10]).toBe('ZH AUTO');
    } finally {
      fx1.rawDb.close();
    }

    // Subcase 2: stopped batch with unlanded [J, K] NEVER recovers on reconcile or resume!
    const s2 = makeDefaultSheets();
    const w2: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    const fx2 = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet: s2.masterSheet,
      subSheet: s2.subSheet,
      writeCallsLog: w2,
      seedSync: true,
      hooks: {
        onBatchUpdateCells: () => {
          throw Error('NO_NETWORK');
        },
      },
    });
    try {
      const prev = (
        await fx2.backfillService.previewTargetedBackfill({
          accountScope: fx2.accountScope,
          pageId: fx2.pageId,
          fieldGroup: 'audio',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx2.backfillService.startTargetedBackfill({
        accountScope: fx2.accountScope,
        pageId: fx2.pageId,
        previewBatchId: prev.batchId,
        optionsFingerprint: prev.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      fx2.backfillService.stopBatch(fx2.accountScope, prev.batchId);
      await fx2.backfillService.reconcileBatch(fx2.accountScope, prev.batchId);
      expect(fx2.writeStore.listBatchIntents(fx2.accountScope, prev.batchId)[0]?.status).toBe(
        'aborted',
      );
      await expect(
        fx2.backfillService.resumeBatch({
          accountScope: fx2.accountScope,
          batchId: prev.batchId,
          confirmResume: true,
        }),
      ).rejects.toThrow(/STOPPED|停止/);
    } finally {
      fx2.rawDb.close();
    }

    // Subcase 3: manual edit on J OR empty formula on K MUST become conflict (never reset to planned)!
    const s3 = makeDefaultSheets();
    const w3: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    const fx3 = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet: s3.masterSheet,
      subSheet: s3.subSheet,
      writeCallsLog: w3,
      seedSync: true,
      hooks: {
        onBatchUpdateCells: () => {
          throw Error('NO_NETWORK');
        },
      },
    });
    try {
      const prev = (
        await fx3.backfillService.previewTargetedBackfill({
          accountScope: fx3.accountScope,
          pageId: fx3.pageId,
          fieldGroup: 'audio',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fx3.backfillService.startTargetedBackfill({
        accountScope: fx3.accountScope,
        pageId: fx3.pageId,
        previewBatchId: prev.batchId,
        optionsFingerprint: prev.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      // Inject empty-returning formula on K before reconcile!
      s3.subSheet.formattedRows[1]![10] = '';
      s3.subSheet.formulaRows[1]![10] = '=IF(1=1,"","")';
      await fx3.backfillService.reconcileBatch(fx3.accountScope, prev.batchId);
      expect(fx3.writeStore.listBatchIntents(fx3.accountScope, prev.batchId)[0]?.status).toBe(
        'conflict',
      );
      const fields = fx3.backfillStore
        .listCombinedItems(fx3.accountScope, prev.batchId)
        .map((i) => `${i.target.fieldKey}=${i.result.status}`);
      expect(fields).toContain('audio_zh=conflict');
    } finally {
      fx3.rawDb.close();
    }
  });

  it('Wrap-up P0: cross-batch truncate contention AND truncate vs normal backfill contention share sheet lock without wedging', async () => {
    // Subcase A: two distinct batches concurrently calling truncate-write on the same sheet/cell
    let seq = 0;
    const sA = makeDefaultSheets();
    const wA: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    const fxA = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet: sA.masterSheet,
      subSheet: sA.subSheet,
      writeCallsLog: wA,
      seedSync: true,
      hooks: {
        providers: { translateText: async () => ({ text: String(++seq).repeat(52_000) }) },
      },
    });
    try {
      const mkQ = async () => {
        const p = (
          await fxA.backfillService.previewTargetedBackfill({
            accountScope: fxA.accountScope,
            pageId: fxA.pageId,
            fieldGroup: 'zh',
            mode: 'spec',
            rowSpec: '2',
            selectedPostRowIds: [],
          })
        ).preview;
        await fxA.backfillService.startTargetedBackfill({
          accountScope: fxA.accountScope,
          pageId: fxA.pageId,
          previewBatchId: p.batchId,
          optionsFingerprint: p.optionsFingerprint,
          confirmSandboxTarget: true,
        });
        return fxA.writeStore.listQuarantine(fxA.accountScope, { batchId: p.batchId })[0]!;
      };
      const qA = await mkQ();
      const qB = await mkQ();
      expect(qA.batchId).not.toBe(qB.batchId);

      const [rA, rB] = await Promise.all([
        fxA.callRoute('POST', '/library/write/quarantine/truncate-write', {
          quarantineId: qA.id,
          confirmed: true,
        }),
        fxA.callRoute('POST', '/library/write/quarantine/truncate-write', {
          quarantineId: qB.id,
          confirmed: true,
        }),
      ]);
      const statuses = [rA.ok === true ? 'ok' : rA.status, rB.ok === true ? 'ok' : rB.status];
      expect(statuses).toEqual(['ok', 409]);
      expect((rB.body as { code?: string }).code).toBe('CONCURRENT_WRITE_LOCKED');
      expect(wA.length).toBe(1);
      expect(sA.subSheet.formattedRows[1]![8]).toBe(wA[0]!.updates[0]!.value);
      expect(fxA.writeStore.getQuarantine(fxA.accountScope, qB.id)?.status).toBe('quarantined');
      expect(fxA.writeStore.getQuarantine(fxA.accountScope, qB.id)?.fullValue.length).toBe(52_000);

      // Lock MUST be released after winner finishes -> serial retry hits normal CELL_CHANGED_CONFLICT (not stuck lock)
      const afterRelease = await fxA.callRoute('POST', '/library/write/quarantine/truncate-write', {
        quarantineId: qB.id,
        confirmed: true,
      });
      expect(afterRelease.status).toBe(409);
      expect((afterRelease.body as { code?: string }).code).not.toBe('CONCURRENT_WRITE_LOCKED');
      expect(wA.length).toBe(1);
    } finally {
      fxA.rawDb.close();
    }

    // Subcase B: truncate-write contending concurrently with a normal backfill on the SAME sheet/cell!
    let mode: 'huge' | 'normal' = 'huge';
    const sB = makeDefaultSheets();
    const wB: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    const fxB = await openPatch2Stack({
      dbPath: ':memory:',
      masterSheet: sB.masterSheet,
      subSheet: sB.subSheet,
      writeCallsLog: wB,
      seedSync: true,
      hooks: {
        providers: {
          translateText: async () => ({
            text: mode === 'huge' ? 'H'.repeat(52_000) : 'NORMAL_SHORT_ZH',
          }),
        },
      },
    });
    try {
      const pHuge = (
        await fxB.backfillService.previewTargetedBackfill({
          accountScope: fxB.accountScope,
          pageId: fxB.pageId,
          fieldGroup: 'zh',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;
      await fxB.backfillService.startTargetedBackfill({
        accountScope: fxB.accountScope,
        pageId: fxB.pageId,
        previewBatchId: pHuge.batchId,
        optionsFingerprint: pHuge.optionsFingerprint,
        confirmSandboxTarget: true,
      });
      const qHuge = fxB.writeStore.listQuarantine(fxB.accountScope, { batchId: pHuge.batchId })[0]!;

      // Prepare a normal backfill preview on the SAME blank cell I2!
      mode = 'normal';
      const pNormal = (
        await fxB.backfillService.previewTargetedBackfill({
          accountScope: fxB.accountScope,
          pageId: fxB.pageId,
          fieldGroup: 'zh',
          mode: 'spec',
          rowSpec: '2',
          selectedPostRowIds: [],
        })
      ).preview;

      // Launch truncate-write AND normal backfill start concurrently on the SAME sheet!
      const [truncRes, normalRes] = await Promise.all([
        fxB.callRoute('POST', '/library/write/quarantine/truncate-write', {
          quarantineId: qHuge.id,
          confirmed: true,
        }),
        fxB.callRoute('POST', '/library/write/backfill/start', {
          pageId: fxB.pageId,
          previewBatchId: pNormal.batchId,
          optionsFingerprint: pNormal.optionsFingerprint,
          confirmSandboxTarget: true,
        }),
      ]);
      expect(truncRes.ok).toBe(true);
      expect(normalRes.status).toBe(409);
      expect((normalRes.body as { code?: string }).code).toBe('CONCURRENT_WRITE_LOCKED');
      expect(wB.length).toBe(1);
      expect(sB.subSheet.formattedRows[1]![8]?.length).toBe(49_500);
      expect(fxB.writeStore.getBatch(fxB.accountScope, pHuge.batchId)?.status).toBe('completed');
    } finally {
      fxB.rawDb.close();
    }
  });

  it('Wrap-up P1 (Disk SQLite Restart): transactional local settlement rollback & post-commit mirror/summary drift converge cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-patch2-tx-recover-'));
    const dbPath = path.join(tmpDir, 'tx.sqlite');
    const hugeText = 'T'.repeat(52_000);
    const { masterSheet, subSheet } = makeDefaultSheets();
    const writes: Array<{
      readonly spreadsheetId: string;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }> = [];
    let batchId = '';
    let quarantineId = '';
    try {
      // 1) Direct truncate: remote write + readback succeed, then quarantine UPDATE fails via TEMP TRIGGER -> full TX rollback
      const fx1 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: true,
        hooks: { providers: { translateText: async () => ({ text: hugeText }) } },
      });
      try {
        const p = (
          await fx1.backfillService.previewTargetedBackfill({
            accountScope: fx1.accountScope,
            pageId: fx1.pageId,
            fieldGroup: 'zh',
            mode: 'spec',
            rowSpec: '2',
            selectedPostRowIds: [],
          })
        ).preview;
        batchId = p.batchId;
        await fx1.backfillService.startTargetedBackfill({
          accountScope: fx1.accountScope,
          pageId: fx1.pageId,
          previewBatchId: batchId,
          optionsFingerprint: p.optionsFingerprint,
          confirmSandboxTarget: true,
        });
        quarantineId = fx1.writeStore.listQuarantine(fx1.accountScope, { batchId })[0]!.id;
        fx1.rawDb.exec(
          "CREATE TEMP TRIGGER fault_q BEFORE UPDATE ON library_oversize_quarantine WHEN NEW.status='written_truncated' BEGIN SELECT RAISE(ABORT,'LOCAL_UPDATE_FAILED'); END",
        );
        const failRes = await fx1.callRoute('POST', '/library/write/quarantine/truncate-write', {
          quarantineId,
          confirmed: true,
        });
        expect(failRes.ok).not.toBe(true);
        expect(writes.length).toBe(1);
        expect(subSheet.formattedRows[1]![8]?.length).toBe(49_500);
        // Atomic rollback guaranteed: intent was NOT committed as `confirmed`!
        expect(fx1.writeStore.listBatchIntents(fx1.accountScope, batchId)[0]?.status).toBe(
          'submitted_unknown',
        );
        expect(fx1.writeStore.getQuarantine(fx1.accountScope, quarantineId)?.status).toBe(
          'pending_review',
        );
      } finally {
        fx1.rawDb.close();
      }

      // 2) Reopen disk SQLite, inject trigger on library_backfill_results during manual reconcile -> rollback cleanly!
      const fx2 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: false,
      });
      try {
        fx2.writeStore.recoverInterruptedBatches();
        fx2.rawDb.exec(
          "CREATE TEMP TRIGGER fault_bf BEFORE UPDATE ON library_backfill_results WHEN NEW.status='confirmed' BEGIN SELECT RAISE(ABORT,'LOCAL_UPDATE_FAILED'); END",
        );
        await expect(fx2.backfillService.reconcileBatch(fx2.accountScope, batchId)).rejects.toThrow(
          'LOCAL_UPDATE_FAILED',
        );
        expect(fx2.writeStore.listBatchIntents(fx2.accountScope, batchId)[0]?.status).toBe(
          'submitted_unknown',
        );
        expect(fx2.writeStore.getQuarantine(fx2.accountScope, quarantineId)?.status).toBe(
          'pending_review',
        );
      } finally {
        fx2.rawDb.close();
      }

      // 3) Reopen disk SQLite without triggers -> reconcile converges cleanly (0 extra writes)!
      const fx3 = await openPatch2Stack({
        dbPath,
        masterSheet,
        subSheet,
        writeCallsLog: writes,
        seedSync: false,
      });
      try {
        fx3.writeStore.recoverInterruptedBatches();
        await fx3.backfillService.reconcileBatch(fx3.accountScope, batchId);
        expect(writes.length).toBe(1);
        const b3 = fx3.writeStore.getBatch(fx3.accountScope, batchId)!;
        expect(b3.status).toBe('completed');
        expect(b3.backfillSummary?.confirmedCellCount).toBe(1);
        expect(b3.backfillSummary?.backfilledPostIds).toEqual(['#YT000000001']);
        expect(fx3.writeStore.getQuarantine(fx3.accountScope, quarantineId)?.status).toBe(
          'written_truncated',
        );
        expect(fx3.writeStore.getQuarantine(fx3.accountScope, quarantineId)?.fullValue.length).toBe(
          52_000,
        );
        expect(
          fx3.libraryStore.getAllPostsForPage(fx3.accountScope, fx3.pageId)[0]?.contentTextZh
            .length,
        ).toBe(49_500);

        // 4) Simulate post-commit crash BEFORE local mirror projection (intent/q/field all confirmed, mirror blank)
        fx3.rawDb
          .prepare("UPDATE library_posts SET content_text_zh = '' WHERE page_id = ?")
          .run(fx3.pageId);
        expect(
          fx3.libraryStore.getAllPostsForPage(fx3.accountScope, fx3.pageId)[0]?.contentTextZh,
        ).toBe('');
        await fx3.backfillService.reconcileBatch(fx3.accountScope, batchId);
        expect(writes.length).toBe(1);
        expect(
          fx3.libraryStore.getAllPostsForPage(fx3.accountScope, fx3.pageId)[0]?.contentTextZh
            .length,
        ).toBe(49_500);
      } finally {
        fx3.rawDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
