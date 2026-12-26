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
import { parseBackfillHeaders } from '../plugins/post-exporter/server/library-backfill-reader.js';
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

const HEADERS = [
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

function mkRow(
  postId: string,
  overrides: Partial<{
    url: string;
    type: string;
    content: string;
    contentZh: string;
    audio: string;
    audioZh: string;
  }> = {},
): string[] {
  return [
    postId,
    overrides.url ?? `https://www.youtube.com/watch?v=${postId.replace(/[^a-zA-Z0-9]/g, '')}`,
    '2026-12-13 10:00',
    overrides.type ?? 'video',
    '120',
    '14',
    '3000',
    overrides.content ?? `Body of ${postId}`,
    overrides.contentZh ?? '',
    overrides.audio ?? '',
    overrides.audioZh ?? '',
  ];
}

interface Patch1SheetMem {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly title: string;
  formattedRows: string[][];
  formulaRows: string[][];
}

async function createPatch1Fixture(opts: {
  readonly dbPath?: string;
  readonly headers?: readonly string[];
  readonly secondaryHeaders?: readonly string[];
  readonly subRows: readonly (readonly string[])[];
  readonly providers?: Partial<BackfillSimulatedProviders>;
  readonly chunkMaxCells?: number;
  readonly onBatchUpdateCells?: (
    sheet: Patch1SheetMem,
    updates: readonly { rowNumber: number; colIndex: number; value: string }[],
    apply: () => void,
  ) => void;
  readonly authDelayMs?: number;
}) {
  const email = 'patch1-tester@example.com';
  const accountScope = computeAccountScopeHash(email);
  const masterId = '1Patch1Master00000000000000001';
  const subId = '1Patch1SubSheet000000000000002';
  const subGid = 303;

  const headerRows: string[][] = [
    [...(opts.headers ?? HEADERS)],
    ...(opts.secondaryHeaders ? [[...opts.secondaryHeaders]] : []),
  ];
  const subSheet: Patch1SheetMem = {
    spreadsheetId: subId,
    sheetId: subGid,
    title: '贴文库',
    formattedRows: [...headerRows.map((r) => [...r]), ...opts.subRows.map((r) => [...r])],
    formulaRows: [...headerRows.map((r) => [...r]), ...opts.subRows.map((r) => [...r])],
  };
  const masterSheet: Patch1SheetMem = {
    spreadsheetId: masterId,
    sheetId: 0,
    title: '专页目录',
    formattedRows: [
      ['平台', '专页名称', '专页链接', '子表链接', '贴文数量', '最后导出贴文日期'],
      [
        'youtube',
        'Patch1 测试专页',
        'https://www.youtube.com/@patch1-page',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=${subGid}`,
        String(opts.subRows.length),
        '2026-12-13',
      ],
    ],
    formulaRows: [
      ['平台', '专页名称', '专页链接', '子表链接', '贴文数量', '最后导出贴文日期'],
      [
        'youtube',
        'Patch1 测试专页',
        'https://www.youtube.com/@patch1-page',
        `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=${subGid}`,
        String(opts.subRows.length),
        '2026-12-13',
      ],
    ],
  };

  const writeCallsLog: Array<{
    spreadsheetId: string;
    updates: Array<{ rowNumber: number; colIndex: number; value: string }>;
  }> = [];

  const getSheet = (sid: string): Patch1SheetMem => {
    if (sid === masterId) return masterSheet;
    if (sid === subId) return subSheet;
    throw Error(`UNKNOWN_SHEET: ${sid}`);
  };

  const googleSheets: PluginGoogleSheetsFacade = {
    parseSpreadsheetId: (raw) => {
      const m = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
      return m?.[1] ?? (/^[a-zA-Z0-9_-]{16,}$/.test(raw.trim()) ? raw.trim() : null);
    },
    status: async () => {
      if (opts.authDelayMs && opts.authDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.authDelayMs));
      }
      return {
        authorized: true,
        authorizedEmail: email,
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      };
    },
    getSpreadsheetMeta: async (sid) => {
      const s = getSheet(sid);
      return {
        spreadsheetId: s.spreadsheetId,
        title: s.title,
        url: `https://docs.google.com/spreadsheets/d/${s.spreadsheetId}/edit#gid=${s.sheetId}`,
        sheets: [
          {
            sheetId: s.sheetId,
            title: s.title,
            rowCount: Math.max(100, s.formattedRows.length + 10),
            columnCount: Math.max(14, (s.formattedRows[0]?.length ?? 11) + 2),
          },
        ],
      };
    },
    readRanges: async (sid, ranges, readOpts) => {
      const s = getSheet(sid);
      const matrix = readOpts?.renderOption === 'FORMULA' ? s.formulaRows : s.formattedRows;
      const majorDimension = readOpts?.majorDimension ?? 'ROWS';
      return ranges.map((range) => sliceMatrix(matrix, range, majorDimension));
    },
    readSheetValues: async (sid) => {
      const s = getSheet(sid);
      return {
        formattedRows: s.formattedRows.map((r) => [...r]),
        formulaRows: s.formulaRows.map((r) => [...r]),
      };
    },
    readHeaderRow: async (sid) => {
      const s = getSheet(sid);
      return [...(s.formattedRows[0] ?? [])];
    },
    ensureSheetTab: async () => {
      throw Error('UNEXPECTED_ENSURE_TAB');
    },
    createSpreadsheet: async () => {
      throw Error('UNEXPECTED_CREATE');
    },
    batchUpdateCells: async (sid, _sheetName, updates) => {
      const s = getSheet(sid);
      writeCallsLog.push({
        spreadsheetId: sid,
        updates: updates.map((u) => ({
          rowNumber: u.rowNumber,
          colIndex: u.colIndex,
          value: u.value,
        })),
      });
      const apply = () => {
        for (const u of updates) {
          while (s.formattedRows.length < u.rowNumber) s.formattedRows.push([]);
          while (s.formulaRows.length < u.rowNumber) s.formulaRows.push([]);
          s.formattedRows[u.rowNumber - 1]![u.colIndex] = u.value;
          s.formulaRows[u.rowNumber - 1]![u.colIndex] = u.value;
        }
      };
      if (opts.onBatchUpdateCells) {
        opts.onBatchUpdateCells(s, updates, apply);
      } else {
        apply();
      }
      return { updatedCells: updates.length };
    },
    batchUpdateRanges: async () => ({ updatedCells: 0 }),
    appendRows: async () => ({ updatedRows: 0 }),
  };

  const buildServices = (rawDb: DatabaseSync) => {
    const db = wrapSqlite(rawDb);
    const libraryStore = new PostLibraryStore(db);
    const writeStore = new PostLibraryWriteStore(db);
    const backfillStore = new PostLibraryBackfillStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const sandbox = new Stage2ASandboxGuard(os.tmpdir());
    sandbox.setOverrideConfig({
      version: 1,
      enabled: true,
      allowedAccountScope: accountScope,
      allowedAccountEmailMasked: email,
      masterSpreadsheetId: masterId,
      masterSheetGid: 0,
      allowedSubSheets: [{ spreadsheetId: subId, sheetGid: subGid, label: '贴文库' }],
      label: 'Patch1 测试副本',
    });
    const host = {
      pluginId: 'post-exporter',
      dataDir: os.tmpdir(),
      signal: new AbortController().signal,
      googleSheets,
      events: { emit: () => {} },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as PluginHostSdk;
    const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
    const quota = new AccountSheetsQuotaScheduler();
    const writeService = new PostLibraryWriteService(
      host,
      libraryStore,
      writeStore,
      sandbox,
      syncService,
      metrics,
      { hasActiveExecution: () => false } as never,
      { quotaScheduler: quota },
    );
    const providers: BackfillSimulatedProviders = {
      transcribeAudio:
        opts.providers?.transcribeAudio ?? (async () => ({ status: 'ok', text: 'AUTO' })),
      translateText:
        opts.providers?.translateText ?? (async ({ sourceText }) => ({ text: `ZH ${sourceText}` })),
    };
    const backfillService = new PostLibraryBackfillService(
      host,
      libraryStore,
      writeStore,
      backfillStore,
      sandbox,
      metrics,
      quota,
      {
        providers,
        ...(opts.chunkMaxCells !== undefined ? { chunkMaxCells: opts.chunkMaxCells } : {}),
      },
    );
    return {
      rawDb,
      libraryStore,
      writeStore,
      backfillStore,
      syncService,
      writeService,
      backfillService,
      providers,
      sandbox,
    };
  };

  const rawDb = new DatabaseSync(opts.dbPath ?? ':memory:');
  const svc = buildServices(rawDb);
  const dir = await svc.syncService.connectAndOptionallySyncDirectory({
    accountScope,
    spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
    sheetName: '专页目录',
    syncNow: true,
  });
  const pages = svc.libraryStore.listPages({ accountScope, directoryId: dir.id });
  const pageId = pages[0]!.id;
  await svc.syncService.syncPageSubSheet(accountScope, pageId);

  return {
    ...svc,
    accountScope,
    dirId: dir.id,
    pageId,
    subSheet,
    masterSheet,
    writeCallsLog,
    rebuildFromFile: (dbFilePath: string) => {
      const reopenedRaw = new DatabaseSync(dbFilePath);
      const next = buildServices(reopenedRaw);
      next.writeStore.recoverInterruptedBatches();
      return next;
    },
  };
}

describe('Stage 2B Patch 1 — Source Dependency, Strict Columns, Readback Identity, Irreversible Stop & Metering', () => {
  it('1. Section A: source URL/type drift blocks J/K with 0 service calls & 0 writes; generation-time J conflict blocks K while independent zh (I) still succeeds', async () => {
    // 1a. URL changed after preview -> pre-gen blocks both J & K with 0 service calls and 0 writes
    let transcribeCount = 0;
    let translateCount = 0;
    const f1 = await createPatch1Fixture({
      subRows: [mkRow('#A1')],
      providers: {
        transcribeAudio: async () => {
          transcribeCount += 1;
          return { status: 'ok', text: 'AUTO' };
        },
        translateText: async ({ sourceText }) => {
          translateCount += 1;
          return { text: `ZH ${sourceText}` };
        },
      },
    });
    try {
      const { preview } = await f1.backfillService.previewTargetedBackfill({
        accountScope: f1.accountScope,
        pageId: f1.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'audio',
      });
      f1.subSheet.formattedRows[1]![1] = 'https://www.youtube.com/watch?v=CHANGED999';
      f1.subSheet.formulaRows[1]![1] = 'https://www.youtube.com/watch?v=CHANGED999';
      const done = await f1.backfillService.startTargetedBackfill({
        accountScope: f1.accountScope,
        pageId: f1.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(transcribeCount).toBe(0);
      expect(translateCount).toBe(0);
      expect(f1.writeCallsLog.length).toBe(0);
      expect(done.backfillSummary?.confirmedCellCount).toBe(0);
      expect(done.status).toBe('partial');
    } finally {
      f1.rawDb.close();
    }

    // 1b. fieldGroup='both': during generation, J gets empty formula =IF(...) -> J & K both blocked, independent I (zh) STILL writes & confirms!
    const f2 = await createPatch1Fixture({
      subRows: [mkRow('#A2')],
      providers: {
        transcribeAudio: async () => {
          f2.subSheet.formulaRows[1]![9] = '=IF(A2="","","")';
          return { status: 'ok', text: 'AUTO' };
        },
        translateText: async ({ sourceText }) => ({ text: `ZH ${sourceText}` }),
      },
    });
    try {
      const { preview } = await f2.backfillService.previewTargetedBackfill({
        accountScope: f2.accountScope,
        pageId: f2.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'both',
      });
      const done = await f2.backfillService.startTargetedBackfill({
        accountScope: f2.accountScope,
        pageId: f2.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(done.backfillSummary?.confirmedCellCount).toBe(1);
      expect(f2.subSheet.formattedRows[1]![8]).toBe('ZH Body of #A2');
      expect(f2.subSheet.formulaRows[1]![9]).toBe('=IF(A2="","","")');
      expect(f2.subSheet.formattedRows[1]![10]).toBe('');
      expect(f2.writeCallsLog.length).toBe(1);
      expect(f2.writeCallsLog[0]?.updates.map((u) => u.colIndex)).toEqual([8]);
    } finally {
      f2.rawDb.close();
    }
  });

  it('2. Section A: oversize audio_transcript quarantine blocks dependent audio_zh; 2B truncated writeback rejects mutated source and succeeds when source/identity/formula intact', async () => {
    // 2a. Oversize transcript (>49,500 chars) quarantined -> dependent audio_zh blocked (0 writes to K!)
    const f1 = await createPatch1Fixture({
      subRows: [mkRow('#Q1')],
      providers: {
        transcribeAudio: async () => ({ status: 'ok', text: 'T'.repeat(51_000) }),
        translateText: async () => ({ text: 'SHORT_AUDIO_ZH' }),
      },
    });
    try {
      const { preview } = await f1.backfillService.previewTargetedBackfill({
        accountScope: f1.accountScope,
        pageId: f1.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'audio',
      });
      await f1.backfillService.startTargetedBackfill({
        accountScope: f1.accountScope,
        pageId: f1.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(f1.writeCallsLog.length).toBe(0);
      expect(f1.subSheet.formattedRows[1]![9]).toBe('');
      expect(f1.subSheet.formattedRows[1]![10]).toBe('');
      const items = f1.backfillStore.listCombinedItems(f1.accountScope, preview.batchId);
      expect(items.find((i) => i.target.fieldKey === 'audio_transcript')?.result.status).toBe(
        'quarantined',
      );
      expect(items.find((i) => i.target.fieldKey === 'audio_zh')?.result.status).toBe('conflict');
    } finally {
      f1.rawDb.close();
    }

    // 2b. Oversize zh quarantined -> source mutated rejects with 0 writes; intact source succeeds & updates target result!
    const f2 = await createPatch1Fixture({
      subRows: [mkRow('#Q2'), mkRow('#Q3')],
      providers: {
        translateText: async () => ({ text: 'Z'.repeat(52_000) }),
      },
    });
    try {
      const { preview } = await f2.backfillService.previewTargetedBackfill({
        accountScope: f2.accountScope,
        pageId: f2.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2,3',
        fieldGroup: 'zh',
      });
      await f2.backfillService.startTargetedBackfill({
        accountScope: f2.accountScope,
        pageId: f2.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      const qs = f2.writeStore.listQuarantine(f2.accountScope, { batchId: preview.batchId });
      expect(qs.length).toBe(2);
      const qRow2 = qs.find((q) => q.postId === '#Q2')!;
      const qRow3 = qs.find((q) => q.postId === '#Q3')!;

      // Mutate row 2 source text -> MUST reject truncation with 0 writes and preserve local full text!
      f2.subSheet.formattedRows[1]![7] = 'EDITED SOURCE TEXT';
      f2.subSheet.formulaRows[1]![7] = 'EDITED SOURCE TEXT';
      await expect(
        f2.writeService.executeTruncatedQuarantineWrite({
          accountScope: f2.accountScope,
          quarantineId: qRow2.id,
          confirmed: true,
        }),
      ).rejects.toThrow(/CELL_CHANGED_CONFLICT|原文已变更/);
      expect(f2.writeCallsLog.length).toBe(0);
      expect(f2.writeStore.getQuarantine(f2.accountScope, qRow2.id)?.status).toBe('quarantined');

      // Row 3 source intact -> truncation write succeeds, confirms readback, marks result confirmed!
      const okRes = await f2.writeService.executeTruncatedQuarantineWrite({
        accountScope: f2.accountScope,
        quarantineId: qRow3.id,
        confirmed: true,
      });
      expect(okRes.resolvedRowNumber).toBe(3);
      expect(okRes.record.status).toBe('written_truncated');
      expect(f2.writeCallsLog.length).toBe(1);
    } finally {
      f2.rawDb.close();
    }
  });

  it('3. Section B: strict exact-alias header binding rejects remark/backup, synonymous duplicates, and conflicting dual headers while supporting clean bilingual headers', async () => {
    // 3a. Remark & backup headers NEVER match as writable target columns
    const remarksParsed = parseBackfillHeaders(
      [...HEADERS.map((h, i) => (i === 8 ? '正文翻译备注' : h)), '正文翻译备份'],
      [],
      '贴文库',
    );
    expect(remarksParsed.columnsByKey.get('contentTextTranslated')).toBeUndefined();

    // 3b. Synonymous duplicate columns ('贴文信息翻译' + '正文翻译') -> ambiguous, unbound
    const dupParsed = parseBackfillHeaders([...HEADERS, '正文翻译'], [], '贴文库');
    expect(dupParsed.ambiguousColumnKeys.has('contentTextTranslated')).toBe(true);
    expect(dupParsed.columnsByKey.get('contentTextTranslated')).toBeUndefined();

    // 3c. Conflicting dual-row header (Row 1 '贴文信息翻译', Row 2 '贴文音频文本翻译') -> both ambiguous
    const conflictDual = parseBackfillHeaders(
      ['贴文ID', '贴文链接', '贴文正文', '贴文信息翻译'],
      ['post_id', 'post_url', 'content', '贴文音频文本翻译'],
      '贴文库',
    );
    expect(conflictDual.ambiguousColumnKeys.has('contentTextTranslated')).toBe(true);
    expect(conflictDual.ambiguousColumnKeys.has('audioTextTranslated')).toBe(true);

    // 3d. Clean single-cell bilingual headers + two-row bilingual headers match cleanly & execute!
    const f = await createPatch1Fixture({
      headers: [
        '贴文ID / Post ID',
        '贴文链接 (post_url)',
        '贴文时间',
        '贴文类型 / post_type',
        '点赞量',
        '评论量',
        '播放量',
        '贴文正文 / content',
        '贴文信息翻译 / Post Translation',
        '贴文音频文本 (transcript)',
        '贴文音频文本翻译 / audio_zh',
      ],
      secondaryHeaders: [
        'post_id',
        'post_url',
        'published_at',
        'post_type',
        'likes',
        'comments',
        'views',
        'content',
        'content_zh',
        'transcript',
        'transcript_zh',
      ],
      subRows: [mkRow('#BI1')],
    });
    try {
      const { preview } = await f.backfillService.previewTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '3',
        fieldGroup: 'zh',
      });
      expect(preview.plannedCellCount).toBe(1);
      const done = await f.backfillService.startTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(done.status).toBe('completed');
      expect(f.subSheet.formattedRows[2]![8]).toBe('ZH Body of #BI1');
    } finally {
      f.rawDb.close();
    }
  });

  it('4. Section B: unsettled submitted_unknown intent across real SQLite restart rejects confirmation on column swap OR page rebind without updating local mirror', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-2b-p1-rebind-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    let fToClose: DatabaseSync | null = null;
    try {
      let dropAck = true;
      const f = await createPatch1Fixture({
        dbPath,
        subRows: [mkRow('#RB1')],
        onBatchUpdateCells(_sheet, _updates, apply) {
          apply();
          if (dropAck) {
            dropAck = false;
            throw Error('NETWORK_LOST_ACK');
          }
        },
      });
      fToClose = f.rawDb;
      const { preview } = await f.backfillService.previewTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'zh',
      });
      await f.backfillService.startTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      // Force intent & local mirror back to pre-readback crashed state (simulating crash right after lost ACK before Stage 5 readback)
      const intents = f.writeStore.listBatchIntents(f.accountScope, preview.batchId);
      f.writeStore.updateIntent(f.accountScope, intents[0]!.id, { status: 'submitted_unknown' });
      const items = f.backfillStore.listCombinedItems(f.accountScope, preview.batchId);
      f.backfillStore.updateResult(f.accountScope, items[0]!.target.id, {
        status: 'submitted_unknown',
      });
      f.writeStore.updateBatch(f.accountScope, preview.batchId, {
        status: 'pending_review',
        subsheetStatus: 'pending_review',
      });
      f.rawDb
        .prepare("UPDATE library_posts SET content_text_zh = '' WHERE page_id = ?")
        .run(f.pageId);
      f.rawDb.close();
      fToClose = null;

      // Reopen real SQLite file, bump page binding_generation (simulating rebind A -> B -> A), then reconcile!
      const f2 = f.rebuildFromFile(dbPath);
      fToClose = f2.rawDb;
      f2.rawDb
        .prepare(
          'UPDATE library_pages SET binding_generation = binding_generation + 1 WHERE id = ?',
        )
        .run(f.pageId);
      const rec = await f2.backfillService.reconcileBatch(f.accountScope, preview.batchId);
      expect(rec.batch.backfillSummary?.confirmedCellCount).toBe(0);
      expect(rec.batch.status).not.toBe('completed');
      const postAfter = f2.libraryStore.queryPosts({
        accountScope: f.accountScope,
        directoryId: f.dirId,
        pageId: f.pageId,
        limit: 10,
        offset: 0,
      }).posts[0];
      expect(postAfter?.contentTextZh ?? '').toBe('');
      f2.rawDb.close();
      fToClose = null;

      // Also verify column-header swap on unsettled intent after SQLite restart rejects confirmation & mirror update!
      const dbPathSwap = path.join(tmpDir, 'plugin-swap.sqlite');
      const fSwap = await createPatch1Fixture({
        dbPath: dbPathSwap,
        subRows: [mkRow('#SW1')],
        onBatchUpdateCells(sheet, _updates, apply) {
          apply();
          // Swap I (col 8) and K (col 10) headers right after write!
          for (const m of [sheet.formattedRows, sheet.formulaRows]) {
            const tmp = m[0]![8]!;
            m[0]![8] = m[0]![10]!;
            m[0]![10] = tmp;
          }
          throw Error('CRASH_AFTER_SWAP');
        },
      });
      fToClose = fSwap.rawDb;
      const pSwap = (
        await fSwap.backfillService.previewTargetedBackfill({
          accountScope: fSwap.accountScope,
          pageId: fSwap.pageId,
          mode: 'spec',
          selectedPostRowIds: [],
          rowSpec: '2',
          fieldGroup: 'zh',
        })
      ).preview;
      await fSwap.backfillService.startTargetedBackfill({
        accountScope: fSwap.accountScope,
        pageId: fSwap.pageId,
        previewBatchId: pSwap.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: pSwap.optionsFingerprint,
      });
      const swapIntents = fSwap.writeStore.listBatchIntents(fSwap.accountScope, pSwap.batchId);
      fSwap.writeStore.updateIntent(fSwap.accountScope, swapIntents[0]!.id, {
        status: 'submitted_unknown',
      });
      const swapItems = fSwap.backfillStore.listCombinedItems(fSwap.accountScope, pSwap.batchId);
      fSwap.backfillStore.updateResult(fSwap.accountScope, swapItems[0]!.target.id, {
        status: 'submitted_unknown',
      });
      fSwap.writeStore.updateBatch(fSwap.accountScope, pSwap.batchId, {
        status: 'pending_review',
        subsheetStatus: 'pending_review',
      });
      fSwap.rawDb.close();
      fToClose = null;

      const fSwap2 = fSwap.rebuildFromFile(dbPathSwap);
      fToClose = fSwap2.rawDb;
      const recSwap = await fSwap2.backfillService.reconcileBatch(
        fSwap.accountScope,
        pSwap.batchId,
      );
      expect(recSwap.batch.backfillSummary?.confirmedCellCount).toBe(0);
      expect(recSwap.batch.status).not.toBe('completed');
      const swapPostAfter = fSwap2.libraryStore.queryPosts({
        accountScope: fSwap.accountScope,
        directoryId: fSwap.dirId,
        pageId: fSwap.pageId,
        limit: 10,
        offset: 0,
      }).posts[0];
      expect(swapPostAfter?.contentTextZh ?? '').toBe('');
      fSwap2.rawDb.close();
      fToClose = null;
    } finally {
      try {
        fToClose?.close();
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. Section C: irreversible stop across real SQLite restart (in-flight stop + lost ACK -> reconcile -> restart -> resume rejected) & dual-window concurrent resume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-2b-p1-stop-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    let fToClose: DatabaseSync | null = null;
    try {
      let writeAttempts = 0;
      let stopOnFirst = true;
      let currentBatchId = '';
      const f = await createPatch1Fixture({
        dbPath,
        subRows: [mkRow('#ST1'), mkRow('#ST2')],
        chunkMaxCells: 1,
        onBatchUpdateCells(_sheet, _updates, apply) {
          writeAttempts += 1;
          if (stopOnFirst) {
            stopOnFirst = false;
            f.backfillService.stopBatch(f.accountScope, currentBatchId);
            throw Error('LOST_ACK_IN_FLIGHT');
          }
          apply();
        },
      });
      fToClose = f.rawDb;
      const { preview } = await f.backfillService.previewTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2,3',
        fieldGroup: 'zh',
      });
      currentBatchId = preview.batchId;

      const afterStart = await f.backfillService.startTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(writeAttempts).toBe(1);
      expect(afterStart.stopRequestedAtMs).not.toBeNull();
      f.rawDb.close();
      fToClose = null;

      // Reopen real SQLite file after restart -> reconcile settles blank in-flight chunk as aborted -> status becomes stopped -> resume permanently rejected!
      const f2 = f.rebuildFromFile(dbPath);
      fToClose = f2.rawDb;
      const rec = await f2.backfillService.reconcileBatch(f.accountScope, preview.batchId);
      expect(rec.batch.status).toBe('stopped');
      expect(rec.batch.stopRequestedAtMs).not.toBeNull();
      expect(writeAttempts).toBe(1);
      await expect(
        f2.backfillService.resumeBatch({
          accountScope: f.accountScope,
          batchId: preview.batchId,
          confirmResume: true,
        }),
      ).rejects.toThrow(/CANNOT_RESUME_STOPPED_BATCH/);
      expect(writeAttempts).toBe(1);
      f2.rawDb.close();
      fToClose = null;
    } finally {
      try {
        fToClose?.close();
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5b. Dual-window concurrent resume on paused batch -> at most 1 succeeds, second rejected synchronously!
    const fConc = await createPatch1Fixture({
      subRows: [mkRow('#CC1')],
      authDelayMs: 30,
      providers: {
        translateText: async ({ sourceText }) => {
          fConc.backfillService.pauseBatch(fConc.accountScope, concBatchId);
          return { text: `ZH ${sourceText}` };
        },
      },
    });
    let concBatchId = '';
    try {
      const { preview } = await fConc.backfillService.previewTargetedBackfill({
        accountScope: fConc.accountScope,
        pageId: fConc.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'zh',
      });
      concBatchId = preview.batchId;
      const paused = await fConc.backfillService.startTargetedBackfill({
        accountScope: fConc.accountScope,
        pageId: fConc.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(paused.status).toBe('paused');

      const [r1, r2] = await Promise.allSettled([
        fConc.backfillService.resumeBatch({
          accountScope: fConc.accountScope,
          batchId: preview.batchId,
          confirmResume: true,
        }),
        fConc.backfillService.resumeBatch({
          accountScope: fConc.accountScope,
          batchId: preview.batchId,
          confirmResume: true,
        }),
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(fConc.writeCallsLog.length).toBe(1);
    } finally {
      fConc.rawDb.close();
    }
  });

  it('6. Section D: dispatch-point metering tracks attempts/succeeded/failed/reused across all 3 entrypoints (zh, audio_transcript, audio_zh) and persists across SQLite restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-2b-p1-meter-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    let fToClose: DatabaseSync | null = null;
    try {
      let zhTry = 0;
      let trTry = 0;
      let auZhTry = 0;
      const f = await createPatch1Fixture({
        dbPath,
        subRows: [mkRow('#M1')],
        providers: {
          transcribeAudio: async () => {
            trTry += 1;
            if (trTry === 1) throw Error('TRANSCRIBE_ERR_1');
            return { status: 'ok', text: 'AUDIO_OK' };
          },
          translateText: async ({ kind, sourceText }) => {
            if (kind === 'zh') {
              zhTry += 1;
              if (zhTry === 1) throw Error('ZH_ERR_1');
              return { text: `ZH_OK ${sourceText}` };
            }
            auZhTry += 1;
            if (auZhTry === 1) throw Error('AUDIO_ZH_ERR_1');
            return { text: `AUDIO_ZH_OK ${sourceText}` };
          },
        },
      });
      fToClose = f.rawDb;
      const { preview } = await f.backfillService.previewTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        mode: 'spec',
        selectedPostRowIds: [],
        rowSpec: '2',
        fieldGroup: 'both',
      });
      // Round 1: zh fails (attempt 1, failed 1), transcribe fails (attempt 1, failed 1), audio_zh NOT dispatched (0!)
      const r1 = await f.backfillService.startTargetedBackfill({
        accountScope: f.accountScope,
        pageId: f.pageId,
        previewBatchId: preview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: preview.optionsFingerprint,
      });
      expect(r1.backfillSummary?.serviceCalls).toMatchObject({
        zhTranslate: 1,
        audioTranscribe: 1,
        audioTranslate: 0,
        simulated: true,
        breakdown: {
          zhTranslate: { attempts: 1, succeeded: 0, failed: 1, reused: 0 },
          audioTranscribe: { attempts: 1, succeeded: 0, failed: 1, reused: 0 },
          audioTranslate: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
        },
      });
      f.rawDb.close();
      fToClose = null;

      // Reopen real SQLite -> Round 2: zh succeeds (total 2), transcribe succeeds (total 2), audio_zh fails (total 1)
      const f2 = f.rebuildFromFile(dbPath);
      fToClose = f2.rawDb;
      const r2 = await f2.backfillService.resumeBatch({
        accountScope: f.accountScope,
        batchId: preview.batchId,
        confirmResume: true,
      });
      expect(r2.backfillSummary?.serviceCalls).toMatchObject({
        zhTranslate: 2,
        audioTranscribe: 2,
        audioTranslate: 1,
        breakdown: {
          zhTranslate: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
          audioTranscribe: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
          audioTranslate: { attempts: 1, succeeded: 0, failed: 1, reused: 0 },
        },
      });
      // Round 3: audio_zh succeeds (total 2), zh & audio_transcript already confirmed (not re-dispatched!)
      const r3 = await f2.backfillService.resumeBatch({
        accountScope: f.accountScope,
        batchId: preview.batchId,
        confirmResume: true,
      });
      expect(r3.status).toBe('completed');
      expect(r3.backfillSummary?.serviceCalls).toMatchObject({
        zhTranslate: 2,
        audioTranscribe: 2,
        audioTranslate: 2,
        simulated: true,
        breakdown: {
          zhTranslate: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
          audioTranscribe: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
          audioTranslate: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
        },
      });
      f2.rawDb.close();
      fToClose = null;
    } finally {
      try {
        fToClose?.close();
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
