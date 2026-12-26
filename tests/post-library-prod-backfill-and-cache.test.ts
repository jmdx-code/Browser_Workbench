import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BrowserServiceId,
  PluginCapabilityInfo,
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  PostPlatform,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { StudioCooldownRegistry } from '../plugins/ai-studio-workbench/server/model-and-cooldown-guard.js';
import { runDirectTranslateDynamicPool } from '../plugins/ai-studio-workbench/server/carrier-pool-helper.js';
import type { StudioPromptExecutor } from '../plugins/ai-studio-workbench/server/job-executors.js';
import {
  clearEphemeralMediaHintCache,
  rememberEphemeralMediaHint,
} from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import { buildTargetedBackfillPlan } from '../plugins/post-exporter/server/library-backfill-planner.js';
import { createProductionBackfillProviders } from '../plugins/post-exporter/server/library-backfill-prod-providers.js';
import {
  checkColumnMappingForFieldGroup,
  loadSparseBackfillSnapshot,
} from '../plugins/post-exporter/server/library-backfill-reader.js';
import {
  BackfillFieldGroupSchema,
  computeBackfillOptionsFingerprint,
} from '../plugins/post-exporter/server/library-backfill-schema.js';
import { PostLibraryBackfillService } from '../plugins/post-exporter/server/library-backfill-service.js';
import { PostLibraryBackfillStore } from '../plugins/post-exporter/server/library-backfill-store.js';
import {
  PostLibraryEnrichmentCacheStore,
  classifyNegativeCacheableError,
  computeEnrichmentCacheKey,
  computeSourceHash,
} from '../plugins/post-exporter/server/library-enrichment-cache.js';
import { PostLibraryGroupImportService } from '../plugins/post-exporter/server/library-group-import-service.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import { PostLibraryGroupsStore } from '../plugins/post-exporter/server/library-groups-store.js';
import { AccountSheetsQuotaScheduler } from '../plugins/post-exporter/server/library-sheets-quota.js';
import {
  CANARY_ABORT_REASON,
  PostLibraryStageABOrchestrator,
} from '../plugins/post-exporter/server/library-stage-ab-orchestrator.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import type {
  PostLibraryWriteService,
  Stage2ACandidateFetchHook,
} from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteService as PostLibraryWriteServiceImpl } from '../plugins/post-exporter/server/library-write-service.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';

const FULL_SUB_HEADERS = [
  '贴文 ID',
  '贴文链接',
  '贴文类型',
  '贴文时间',
  '图片链接',
  '点赞量',
  '贴文正文',
  '中文文案',
  '图片文字',
  '图片翻译',
  '音频转写',
  '音频译文',
] as const;

const NO_OCR_SUB_HEADERS = [
  '贴文 ID',
  '贴文链接',
  '贴文类型',
  '贴文时间',
  '点赞量',
  '贴文正文',
  '中文文案',
  '音频转写',
  '音频译文',
] as const;

interface SheetMem {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly title: string;
  readonly formattedRows: string[][];
  readonly formulaRows: string[][];
}

function wrapSqlite(raw: DatabaseSync): PluginSqliteDatabase {
  return raw as unknown as PluginSqliteDatabase;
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

function makeFullSubRow(opts: {
  readonly postId: string;
  readonly postUrl?: string;
  readonly postType?: string;
  readonly publishedAt?: string;
  readonly imageUrl?: string;
  readonly likesCount?: string;
  readonly content?: string;
  readonly contentZh?: string;
  readonly ocr?: string;
  readonly ocrZh?: string;
  readonly audio?: string;
  readonly audioZh?: string;
}): string[] {
  return [
    opts.postId,
    opts.postUrl ?? `https://www.facebook.com/page1/posts/${opts.postId.replace(/^#/, '')}`,
    opts.postType ?? '图文',
    opts.publishedAt ?? '2026-12-20 10:00:00',
    opts.imageUrl ?? '',
    opts.likesCount ?? '100',
    opts.content ?? `Body for ${opts.postId}`,
    opts.contentZh ?? '',
    opts.ocr ?? '',
    opts.ocrZh ?? '',
    opts.audio ?? '',
    opts.audioZh ?? '',
  ];
}

function createMemGoogleSheets(sheets: readonly SheetMem[]): {
  readonly facade: PluginGoogleSheetsFacade;
  readonly byId: ReadonlyMap<string, SheetMem>;
} {
  const byId = new Map<string, SheetMem>(sheets.map((s) => [s.spreadsheetId, s]));
  const clone = (m: readonly (readonly string[])[]): string[][] => m.map((r) => [...r]);

  const facade: PluginGoogleSheetsFacade = {
    status: async () => ({
      authorized: true,
      authorizedEmail: 'm3a-tester@example.com',
      lastError: null,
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
            rowCount: Math.max(sheet.formattedRows.length + 20, 100),
            columnCount: 20,
          },
        ],
      };
    },
    readSheetValues: async (id) => {
      const sheet = byId.get(id);
      if (!sheet) throw Error(`NOT_FOUND: ${id}`);
      return {
        formattedRows: clone(sheet.formattedRows),
        formulaRows: clone(sheet.formulaRows),
      };
    },
    readHeaderRow: async (id) => {
      const sheet = byId.get(id);
      return [...(sheet?.formattedRows[0] ?? [])];
    },
    readRanges: async (id, ranges, opts) => {
      const sheet = byId.get(id);
      if (!sheet) throw Error(`NOT_FOUND: ${id}`);
      const src =
        (opts?.renderOption ?? 'FORMATTED_VALUE') === 'FORMULA'
          ? sheet.formulaRows
          : sheet.formattedRows;
      const major = opts?.majorDimension ?? 'ROWS';
      return ranges.map((r) => sliceSheetMatrix(src, r, major));
    },
    ensureSheetTab: async () => {
      throw Error('UNEXPECTED_ENSURE_TAB');
    },
    createSpreadsheet: async () => {
      throw Error('UNEXPECTED_CREATE');
    },
    batchUpdateCells: async (id, _name, updates) => {
      const sheet = byId.get(id);
      if (!sheet) throw Error(`NOT_FOUND: ${id}`);
      for (const u of updates) {
        while (sheet.formattedRows.length < u.rowNumber) sheet.formattedRows.push([]);
        while (sheet.formulaRows.length < u.rowNumber) sheet.formulaRows.push([]);
        const fRow = sheet.formattedRows[u.rowNumber - 1];
        const fmRow = sheet.formulaRows[u.rowNumber - 1];
        if (fRow) fRow[u.colIndex] = u.value;
        if (fmRow) fmRow[u.colIndex] = u.value;
      }
    },
    appendRows: async (id, _name, rows, opts) => {
      const sheet = byId.get(id);
      if (!sheet) throw Error(`NOT_FOUND: ${id}`);
      let rowIdx = (opts?.startRow ?? sheet.formattedRows.length + 1) - 1;
      for (const r of rows) {
        const vals = r.map((cell) => (cell === null ? '' : String(cell)));
        sheet.formattedRows[rowIdx] = [...vals];
        sheet.formulaRows[rowIdx] = [...vals];
        rowIdx += 1;
      }
    },
  };
  return { facade, byId };
}

function createTypedHost(params: {
  readonly dataDir: string;
  readonly db: PluginSqliteDatabase;
  readonly googleSheets: PluginGoogleSheetsFacade;
  readonly capabilities?: ReadonlyArray<PluginCapabilityInfo>;
  readonly invokeCapability?: (
    capId: string,
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly readyProfilesByService?: ReadonlyMap<BrowserServiceId, readonly string[]>;
  readonly getConcurrency?: () => number;
}): {
  readonly host: PluginHostSdk;
  readonly setReadyProfiles: (serviceId: BrowserServiceId, profileIds: readonly string[]) => void;
} {
  const ac = new AbortController();
  const readyMap = new Map<BrowserServiceId, readonly string[]>(
    params.readyProfilesByService ? [...params.readyProfilesByService.entries()] : [],
  );
  const capList = [...(params.capabilities ?? [])];

  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.4.0',
    dataDir: params.dataDir,
    signal: ac.signal,
    storage: { openSqlite: () => params.db },
    profiles: { list: async () => [] },
    workboard: {
      getBrowserConcurrency: () => params.getConcurrency?.() ?? 4,
      createPool: () => {
        throw Error('NOT_USED');
      },
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async (ids) => ({ reservedIds: [...ids], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async (_c, fn) => ({
        ok: true,
        value: await fn({ carrierId: 'c1', signal: ac.signal, permitHeld: true }),
      }),
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      withSession: async () => {
        throw Error('CDP_MUST_NOT_RUN');
      },
    },
    googleSheets: params.googleSheets,
    imageHost: {
      uploadDataUrlOrUrl: async () => null,
    },
    capabilities: {
      register: () => {},
      invoke: async (capId, input, signal) => {
        if (!params.invokeCapability) {
          throw Error(`UNEXPECTED_CAPABILITY_INVOKE: ${capId}`);
        }
        return params.invokeCapability(capId, input, signal);
      },
      list: () => capList,
    },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async (serviceId) => [...(readyMap.get(serviceId) ?? [])],
      reportStatus: () => {},
      toggle: async (input) => ({
        profileId: input.profileId,
        serviceId: input.serviceId,
        enabled: input.enabled,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
      recheck: async (input) => ({
        profileId: input.profileId,
        serviceId: input.serviceId,
        enabled: true,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
    },
    log: () => {},
  };

  return {
    host,
    setReadyProfiles: (serviceId, profileIds) => {
      readyMap.set(serviceId, [...profileIds]);
    },
  };
}

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearEphemeralMediaHintCache();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('1. PostLibraryEnrichmentCacheStore (library_enrichment_cache)', () => {
  it('computes deterministic 32-hex keys, persists positives forever, expires 24h negatives, and blocks transient/gate errors', () => {
    const raw = new DatabaseSync(':memory:');
    const db = wrapSqlite(raw);
    try {
      const store = new PostLibraryEnrichmentCacheStore(db);
      const srcHash = computeSourceHash('https://scontent.fbcdn.net/img1.jpg');
      const k1 = computeEnrichmentCacheKey('facebook', 'post_1', 'ocr', srcHash);
      const k2 = computeEnrichmentCacheKey('facebook', 'post_1', 'ocr', srcHash);
      expect(k1).toMatch(/^[0-9a-f]{32}$/);
      expect(k1).toBe(k2);
      expect(computeEnrichmentCacheKey('facebook', 'post_1', 'ocr_zh', srcHash)).not.toBe(k1);

      const t0 = 1_760_000_000_000;
      const posOk = store.setPositive({
        platform: 'facebook',
        postKey: 'post_1',
        fieldKey: 'ocr',
        sourceHash: srcHash,
        status: 'ok',
        valueText: 'Extracted OCR text',
        nowMs: t0,
      });
      expect(posOk.expiresAtMs).toBeNull();
      const posNoText = store.setPositive({
        platform: 'facebook',
        postKey: 'post_2',
        fieldKey: 'ocr',
        sourceHash: srcHash,
        status: 'no_text',
        valueText: null,
        nowMs: t0,
      });
      expect(posNoText.expiresAtMs).toBeNull();

      // Positive hits never expire even far in future
      const hit1 = store.get({
        platform: 'facebook',
        postKey: 'post_1',
        fieldKey: 'ocr',
        sourceHash: srcHash,
        nowMs: t0 + 365 * 86_400_000,
      });
      expect(hit1?.status).toBe('ok');
      expect(hit1?.valueText).toBe('Extracted OCR text');
      expect(hit1?.hitCount).toBe(1);

      // Negative hits expire after 24h (86_400_000ms)
      const negAudio = store.setNegative({
        platform: 'facebook',
        postKey: 'post_vid_1',
        fieldKey: 'media_neg_cache',
        sourceHash: srcHash,
        status: 'no_audio_track',
        errorCode: 'NO_AUDIO_TRACK',
        nowMs: t0,
      });
      expect(negAudio?.expiresAtMs).toBe(t0 + 86_400_000);
      expect(
        store.get({
          platform: 'facebook',
          postKey: 'post_vid_1',
          fieldKey: 'media_neg_cache',
          sourceHash: srcHash,
          nowMs: t0 + 86_400_000 - 1,
        })?.status,
      ).toBe('no_audio_track');
      expect(
        store.get({
          platform: 'facebook',
          postKey: 'post_vid_1',
          fieldKey: 'media_neg_cache',
          sourceHash: srcHash,
          nowMs: t0 + 86_400_000,
        }),
      ).toBeNull();

      const negDead = store.setNegative({
        platform: 'facebook',
        postKey: 'post_vid_2',
        fieldKey: 'media_neg_cache',
        sourceHash: srcHash,
        status: 'dead_link',
        errorCode: 'HTTP_404_DEAD_LINK',
        nowMs: t0,
      });
      expect(negDead?.expiresAtMs).toBe(t0 + 86_400_000);

      // Refuses transient/gate failures strictly
      for (const errCode of [
        'VERIFICATION_REQUIRED',
        'LOGIN_REQUIRED',
        'FB_RATE_LIMITED',
        'CRAWL_THROTTLED',
        'ETIMEDOUT',
        'HTTP Error 429',
        'HTTP_503',
      ]) {
        expect(classifyNegativeCacheableError(errCode)).toBeNull();
        expect(
          store.setNegative({
            platform: 'facebook',
            postKey: `transient_${errCode}`,
            fieldKey: 'media_neg_cache',
            sourceHash: srcHash,
            status: 'dead_link',
            errorCode: errCode,
            nowMs: t0,
          }),
        ).toBeNull();
      }
    } finally {
      raw.close();
    }
  });
});

describe('2. Stage 2B ocr/ocr_zh, minLikesForAudio, lazy reader & local mirror', () => {
  it('supports ocr/all fieldGroups, distinguishes fingerprints, skips missing OCR cols for zh/audio, filters low-like audio, and updates FTS', async () => {
    expect(BackfillFieldGroupSchema.parse('ocr')).toBe('ocr');
    expect(BackfillFieldGroupSchema.parse('all')).toBe('all');
    expect(BackfillFieldGroupSchema.parse(undefined ?? 'both')).toBe('both');

    const fpBase = computeBackfillOptionsFingerprint({
      pageId: 'pg1',
      mode: 'selected',
      selectedPostRowIds: ['r1'],
      rowSpec: '',
      fieldGroup: 'all',
      serviceOptions: {
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
        aiStudioModelId: 'gemini-3.8-flash',
        aiStudioThinkingLevel: 'Low',
        minLikesForAudio: 100,
      },
    });
    expect(
      computeBackfillOptionsFingerprint({
        pageId: 'pg1',
        mode: 'selected',
        selectedPostRowIds: ['r1'],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'sim_lens',
          aiStudioModelId: 'gemini-3.8-flash',
          aiStudioThinkingLevel: 'Low',
          minLikesForAudio: 100,
        },
      }),
    ).not.toBe(fpBase);
    expect(
      computeBackfillOptionsFingerprint({
        pageId: 'pg1',
        mode: 'selected',
        selectedPostRowIds: ['r1'],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: 'gemini-helium',
          aiStudioThinkingLevel: 'Low',
          minLikesForAudio: 100,
        },
      }),
    ).not.toBe(fpBase);
    expect(
      computeBackfillOptionsFingerprint({
        pageId: 'pg1',
        mode: 'selected',
        selectedPostRowIds: ['r1'],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: 'gemini-3.8-flash',
          aiStudioThinkingLevel: 'High',
          minLikesForAudio: 100,
        },
      }),
    ).not.toBe(fpBase);
    expect(
      computeBackfillOptionsFingerprint({
        pageId: 'pg1',
        mode: 'selected',
        selectedPostRowIds: ['r1'],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: 'gemini-3.8-flash',
          aiStudioThinkingLevel: 'Low',
          minLikesForAudio: 500,
        },
      }),
    ).not.toBe(fpBase);

    // Lazy Reader: table missing OCR columns passes for 'zh' & 'audio', fails for 'ocr' & 'all'
    const dir = makeTmpDir('wb-m3a-reader-');
    const rawDb = new DatabaseSync(':memory:');
    const db = wrapSqlite(rawDb);
    try {
      const noOcrSub: SheetMem = {
        spreadsheetId: 'SUB_NO_OCR',
        sheetId: 0,
        title: '贴文库',
        formattedRows: [
          [...NO_OCR_SUB_HEADERS],
          [
            '#P10',
            'https://www.facebook.com/p/videos/10',
            '视频',
            '2026-12-20',
            '200',
            'Body 10',
            '',
            '',
            '',
          ],
        ],
        formulaRows: [
          [...NO_OCR_SUB_HEADERS],
          [
            '#P10',
            'https://www.facebook.com/p/videos/10',
            '视频',
            '2026-12-20',
            '200',
            'Body 10',
            '',
            '',
            '',
          ],
        ],
      };
      const fullSub: SheetMem = {
        spreadsheetId: 'SUB_FULL',
        sheetId: 0,
        title: '贴文库',
        formattedRows: [
          [...FULL_SUB_HEADERS],
          makeFullSubRow({
            postId: '#LOW_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/low',
            imageUrl: 'https://scontent.fbcdn.net/img_low.jpg',
            likesCount: '50',
            content: 'Low likes body',
          }),
          makeFullSubRow({
            postId: '#NULL_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/null',
            imageUrl: 'https://scontent.fbcdn.net/img_null.jpg',
            likesCount: '',
            content: 'Null likes body',
          }),
          makeFullSubRow({
            postId: '#HIGH_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/high',
            imageUrl: 'https://scontent.fbcdn.net/img_high.jpg',
            likesCount: '600',
            content: 'High likes body',
          }),
        ],
        formulaRows: [
          [...FULL_SUB_HEADERS],
          makeFullSubRow({
            postId: '#LOW_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/low',
            imageUrl: 'https://scontent.fbcdn.net/img_low.jpg',
            likesCount: '50',
            content: 'Low likes body',
          }),
          makeFullSubRow({
            postId: '#NULL_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/null',
            imageUrl: 'https://scontent.fbcdn.net/img_null.jpg',
            likesCount: '',
            content: 'Null likes body',
          }),
          makeFullSubRow({
            postId: '#HIGH_LIKES',
            postType: '视频',
            postUrl: 'https://www.facebook.com/p/videos/high',
            imageUrl: 'https://scontent.fbcdn.net/img_high.jpg',
            likesCount: '600',
            content: 'High likes body',
          }),
        ],
      };
      const masterSheet: SheetMem = {
        spreadsheetId: 'MASTER_1',
        sheetId: 0,
        title: '目录',
        formattedRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/p',
            'Demo Page',
            'https://docs.google.com/spreadsheets/d/SUB_FULL/edit#gid=0',
            '2026-12-20',
            '3',
          ],
        ],
        formulaRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/p',
            'Demo Page',
            'https://docs.google.com/spreadsheets/d/SUB_FULL/edit#gid=0',
            '2026-12-20',
            '3',
          ],
        ],
      };

      const { facade } = createMemGoogleSheets([masterSheet, noOcrSub, fullSub]);
      const { host } = createTypedHost({ dataDir: dir, db, googleSheets: facade });

      const snapNoOcr = await loadSparseBackfillSnapshot({
        host,
        spreadsheetId: 'SUB_NO_OCR',
        sheetGid: 0,
        platform: 'facebook',
        candidateRowNumbers: [2],
      });
      expect(checkColumnMappingForFieldGroup(snapNoOcr, 'zh').globalDriftReason).toBeNull();
      expect(checkColumnMappingForFieldGroup(snapNoOcr, 'audio').globalDriftReason).toBeNull();
      expect(checkColumnMappingForFieldGroup(snapNoOcr, 'ocr').ocrColumnError).toBeTruthy();

      // Planner: minLikesForAudio=500 skips audio on low(50) & null likes, keeps zh & ocr->ocr_zh
      const accountScope = computeAccountScopeHash('m3a-tester@example.com');
      const libraryStore = new PostLibraryStore(db);
      const backfillStore = new PostLibraryBackfillStore(db);
      const syncService = new PostLibrarySyncService(
        host,
        libraryStore,
        new LibraryRequestMetricsTracker(),
      );
      const directory = await syncService.connectAndOptionallySyncDirectory({
        accountScope,
        spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/MASTER_1/edit#gid=0',
        sheetName: '目录',
        syncNow: true,
      });
      const page = libraryStore.listPages({ accountScope, directoryId: directory.id })[0];
      expect(page).toBeDefined();
      if (!page) return;
      await syncService.syncPageSubSheet(accountScope, page.id);
      const pagePosts = libraryStore.getAllPostsForPage(accountScope, page.id);
      const fullSnap = await loadSparseBackfillSnapshot({
        host,
        spreadsheetId: 'SUB_FULL',
        sheetGid: 0,
        platform: 'facebook',
        candidateRowNumbers: [2, 3, 4],
      });

      const { preview, stagedPlan } = buildTargetedBackfillPlan({
        batchId: 'batch_plan_test',
        accountScope,
        directory,
        page,
        masterSheetGid: 0,
        pagePosts,
        snapshot: fullSnap,
        mode: 'selected',
        selectedPostRowIds: pagePosts.map((p) => p.id),
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          minLikesForAudio: 500,
        },
        previewSheetsReadCount: 1,
        metricsSource: 'http_actual',
        nowMs: 1_760_000_000_000,
      });

      expect(preview.skippedBelowMinLikesCount).toBe(2);
      expect(preview.audioTranscribeCount).toBe(1);
      expect(preview.zhTranslateCount).toBe(3);
      expect(preview.ocrExtractCount).toBe(3);
      // Verify ocr -> ocr_zh dependency chain
      const lowRowOcr = stagedPlan.targets.find(
        (t) => t.postId.replace(/^#/, '') === 'LOW_LIKES' && t.fieldKey === 'ocr',
      );
      const lowRowOcrZh = stagedPlan.targets.find(
        (t) => t.postId.replace(/^#/, '') === 'LOW_LIKES' && t.fieldKey === 'ocr_zh',
      );
      expect(lowRowOcr).toBeDefined();
      expect(lowRowOcrZh?.dependsOnTargetId).toBe(lowRowOcr?.targetId);
      expect(
        stagedPlan.targets.some(
          (t) =>
            t.postId.replace(/^#/, '') === 'LOW_LIKES' &&
            (t.fieldKey === 'audio_transcript' || t.fieldKey === 'audio_zh'),
        ),
      ).toBe(false);

      // Local Mirror + FTS5 update for ocr_text & ocr_text_zh
      const highPost = pagePosts.find((p) => p.postId.replace(/^#/, '') === 'HIGH_LIKES');
      expect(highPost).toBeDefined();
      if (!highPost) return;
      const updatedMirror = backfillStore.applyConfirmedBackfillCellsToLocalMirror({
        accountScope,
        pageId: page.id,
        cells: [
          {
            sourceRecordId: highPost.id,
            postId: highPost.postId,
            sheetRowNumber: highPost.sheetRowNumber,
            columnKey: 'ocrText',
            value: 'OriginalImageTextToken',
          },
          {
            sourceRecordId: highPost.id,
            postId: highPost.postId,
            sheetRowNumber: highPost.sheetRowNumber,
            columnKey: 'ocrTextTranslated',
            value: '中文图片精准关键词',
          },
        ],
        nowMs: 1_760_000_005_000,
      });
      expect(updatedMirror).toBe(1);

      const postRow = rawDb
        .prepare('SELECT ocr_text, ocr_text_zh FROM library_posts WHERE id = ?')
        .get(highPost.id) as { ocr_text?: string; ocr_text_zh?: string } | undefined;
      expect(postRow?.ocr_text).toBe('OriginalImageTextToken');
      expect(postRow?.ocr_text_zh).toBe('中文图片精准关键词');
      const ftsRow = rawDb
        .prepare(
          `SELECT row_id FROM library_posts_fts WHERE account_scope = ? AND library_posts_fts MATCH ?`,
        )
        .get(accountScope, '中文图片精准关键词') as { row_id?: string } | undefined;
      expect(ftsRow?.row_id).toBe(highPost.id);
    } finally {
      rawDb.close();
    }
  });
});

describe('3. createProductionBackfillProviders + PostLibraryBackfillService batch streaming', () => {
  it('runs 0-CDP Lens OCR, streaming audio with mediaHintUrl & 900s cap, strict AI Studio translation, reuses cache on 2nd run, and preserves non-blank cells', async () => {
    const dir = makeTmpDir('wb-m3a-prod-');
    const rawDb = new DatabaseSync(':memory:');
    const db = wrapSqlite(rawDb);
    try {
      const accountScope = computeAccountScopeHash('m3a-tester@example.com');
      const subId = 'SUB_PROD_1';
      const masterId = 'MASTER_PROD_1';
      const vidUrl = 'https://www.facebook.com/page1/videos/101/';
      const imgUrl = 'https://scontent.fbcdn.net/cover_101.jpg';
      rememberEphemeralMediaHint(vidUrl, 'https://video.xx.fbcdn.net/v/stream_101.mp4');

      const subSheet: SheetMem = {
        spreadsheetId: subId,
        sheetId: 0,
        title: '贴文库',
        formattedRows: [
          [...FULL_SUB_HEADERS],
          makeFullSubRow({
            postId: '#101',
            postUrl: vidUrl,
            postType: '视频',
            imageUrl: imgUrl,
            likesCount: '800',
            content: 'Original body 101',
          }),
          makeFullSubRow({
            postId: '#102',
            postUrl: 'https://www.facebook.com/page1/posts/102/',
            postType: '图文',
            imageUrl: 'https://scontent.fbcdn.net/img_102.jpg',
            likesCount: '300',
            content: 'Original body 102',
            contentZh: '已有人工中文保留不动',
            ocr: '已有人工OCR保留不动',
            ocrZh: '已有人工OCR翻译保留不动',
          }),
        ],
        formulaRows: [
          [...FULL_SUB_HEADERS],
          makeFullSubRow({
            postId: '#101',
            postUrl: vidUrl,
            postType: '视频',
            imageUrl: imgUrl,
            likesCount: '800',
            content: 'Original body 101',
          }),
          makeFullSubRow({
            postId: '#102',
            postUrl: 'https://www.facebook.com/page1/posts/102/',
            postType: '图文',
            imageUrl: 'https://scontent.fbcdn.net/img_102.jpg',
            likesCount: '300',
            content: 'Original body 102',
            contentZh: '已有人工中文保留不动',
            ocr: '已有人工OCR保留不动',
            ocrZh: '已有人工OCR翻译保留不动',
          }),
        ],
      };
      const masterSheet: SheetMem = {
        spreadsheetId: masterId,
        sheetId: 0,
        title: '目录',
        formattedRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/page1',
            'Prod Page',
            `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
            '2026-12-20',
            '2',
          ],
        ],
        formulaRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/page1',
            'Prod Page',
            `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
            '2026-12-20',
            '2',
          ],
        ],
      };

      const { facade } = createMemGoogleSheets([masterSheet, subSheet]);
      const ocrInputs: Array<Record<string, unknown>> = [];
      const transcribeInputs: Array<Record<string, unknown>> = [];
      const aiInputs: Array<Record<string, unknown>> = [];
      let googleTranslateCalls = 0;

      const capInfos: PluginCapabilityInfo[] = [
        {
          pluginId: 'chrome-ocr-translate',
          capabilityId: 'chrome-ocr-translate:ocr-image',
          description: '',
        },
        {
          pluginId: 'notebooklm-transcriber',
          capabilityId: 'notebooklm-transcriber:transcribe',
          description: '',
        },
        {
          pluginId: 'notebooklm-transcriber',
          capabilityId: 'notebooklm-transcriber:poll-direct-stream',
          description: '',
        },
        {
          pluginId: 'ai-studio-workbench',
          capabilityId: 'ai-studio-workbench:translate-batch',
          description: '',
        },
      ].map((c) => ({ id: c.capabilityId, pluginId: c.pluginId, description: c.description }));

      const { host } = createTypedHost({
        dataDir: dir,
        db,
        googleSheets: facade,
        capabilities: capInfos,
        readyProfilesByService: new Map<BrowserServiceId, readonly string[]>([
          ['google-lens', ['lens-1']],
          ['colab', ['colab-1']],
          ['notebooklm', ['nlm-1']],
          ['ai-studio', ['ai-1']],
        ]),
        invokeCapability: async (capId, rawInput) => {
          const input = (rawInput ?? {}) as Record<string, unknown>;
          if (capId === 'chrome-ocr-translate:ocr-image') {
            ocrInputs.push(input);
            const imgs = (input['images'] as string[]) ?? [];
            return {
              status: 'OK',
              results: imgs.map((src) => ({
                source: src,
                status: 'OK',
                ocrText: 'OCR Text 101',
                translatedText: '',
              })),
            };
          }
          if (capId === 'notebooklm-transcriber:transcribe') {
            transcribeInputs.push(input);
            await new Promise((r) => setTimeout(r, 35));
            const items = (input['items'] as Array<{ postUrl: string }>) ?? [];
            return {
              status: 'OK',
              results: items.map((it) => ({
                postUrl: it.postUrl,
                status: 'completed',
                transcript: 'Audio Transcript 101',
                translation: '',
              })),
            };
          }
          if (capId === 'notebooklm-transcriber:poll-direct-stream') {
            return {
              ok: true,
              found: true,
              done: true,
              items: [
                {
                  seq: 1,
                  itemIndex: 0,
                  result: {
                    postUrl: vidUrl,
                    status: 'completed',
                    transcript: 'Audio Transcript 101',
                    translation: '',
                  },
                },
              ],
            };
          }
          if (capId === 'ai-studio-workbench:translate-batch') {
            aiInputs.push(input);
            const texts = (input['texts'] as string[]) ?? [];
            return {
              status: 'OK',
              results: texts.map((t) => ({
                sourceText: t,
                status: 'OK',
                translatedText: `AI译_${t}`,
              })),
            };
          }
          if (capId === 'chrome-ocr-translate:translate-text') {
            googleTranslateCalls += 1;
            throw Error('GOOGLE_TRANSLATE_MUST_NOT_BE_CALLED');
          }
          throw Error(`UNEXPECTED_CAP: ${capId}`);
        },
      });

      const libraryStore = new PostLibraryStore(db);
      const writeStore = new PostLibraryWriteStore(db);
      const backfillStore = new PostLibraryBackfillStore(db);
      const cacheStore = new PostLibraryEnrichmentCacheStore(db);
      const metrics = new LibraryRequestMetricsTracker();
      const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
      const quotaScheduler = new AccountSheetsQuotaScheduler();
      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: accountScope,
        allowedAccountEmailMasked: 'm3***@example.com',
        masterSpreadsheetId: masterId,
        masterSheetGid: 0,
        allowedSubSheets: [{ spreadsheetId: subId, sheetGid: 0, label: '贴文库' }],
        label: 'M3A Test Sandbox',
      });
      const providers = createProductionBackfillProviders({
        host,
        cacheStore,
        streamPollIntervalMs: 10,
      });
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

      const directory = await syncService.connectAndOptionallySyncDirectory({
        accountScope,
        spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
        sheetName: '目录',
        syncNow: true,
      });
      const page = libraryStore.listPages({ accountScope, directoryId: directory.id })[0];
      expect(page).toBeDefined();
      if (!page) return;
      await syncService.syncPageSubSheet(accountScope, page.id);
      const posts = libraryStore.getAllPostsForPage(accountScope, page.id);
      const p101 = posts.find((p) => p.postId.replace(/^#/, '') === '101');
      const p102 = posts.find((p) => p.postId.replace(/^#/, '') === '102');
      expect(p101).toBeDefined();
      expect(p102).toBeDefined();
      if (!p101 || !p102) return;

      const previewRes = await backfillService.previewTargetedBackfill({
        accountScope,
        pageId: page.id,
        mode: 'selected',
        selectedPostRowIds: [p101.id, p102.id],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: 'gemini-3.8-flash',
          aiStudioThinkingLevel: 'Low',
          minLikesForAudio: 500,
        },
      });
      expect(previewRes.preview.actionablePostCount).toBe(1);
      expect(previewRes.preview.plannedCellCount).toBe(5);

      const settled = await backfillService.startTargetedBackfill({
        accountScope,
        pageId: page.id,
        previewBatchId: previewRes.batch.id,
        confirmSandboxTarget: true,
        optionsFingerprint: previewRes.preview.optionsFingerprint,
      });

      expect(settled.status).toBe('completed');
      expect(googleTranslateCalls).toBe(0);
      expect(ocrInputs).toHaveLength(1);
      expect(ocrInputs[0]?.['strictLensOnly']).toBe(true);
      expect(ocrInputs[0]?.['skipTranslation']).toBe(true);
      expect(ocrInputs[0]?.['fallbackToTranslateOnFailure']).toBe(false);
      expect(transcribeInputs).toHaveLength(1);
      expect(transcribeInputs[0]?.['maxAudioDurationSec']).toBe(900);
      expect(transcribeInputs[0]?.['streamBatchId']).toBeTruthy();
      expect(
        (transcribeInputs[0]?.['items'] as Array<{ mediaHintUrl?: string }>)?.[0]?.mediaHintUrl,
      ).toBe('https://video.xx.fbcdn.net/v/stream_101.mp4');
      expect(aiInputs.length).toBeGreaterThanOrEqual(1);

      // Verify sheet row #101 filled & row #102 non-blank preserved
      expect(subSheet.formattedRows[1]?.[7]).toBe('AI译_Original body 101');
      expect(subSheet.formattedRows[1]?.[8]).toBe('OCR Text 101');
      expect(subSheet.formattedRows[1]?.[9]).toBe('AI译_OCR Text 101');
      expect(subSheet.formattedRows[1]?.[10]).toBe('Audio Transcript 101');
      expect(subSheet.formattedRows[1]?.[11]).toBe('AI译_Audio Transcript 101');
      expect(subSheet.formattedRows[2]?.[7]).toBe('已有人工中文保留不动');
      expect(subSheet.formattedRows[2]?.[8]).toBe('已有人工OCR保留不动');
      expect(subSheet.formattedRows[2]?.[9]).toBe('已有人工OCR翻译保留不动');

      // Second run after resetting row #101 blank cells MUST reuse cache (0 new OCR / audio invokes!)
      for (const colIdx of [7, 8, 9, 10, 11]) {
        const fRow = subSheet.formattedRows[1];
        const fmRow = subSheet.formulaRows[1];
        if (fRow) fRow[colIdx] = '';
        if (fmRow) fmRow[colIdx] = '';
      }
      const ocrCountAfterRun1 = ocrInputs.length;
      const transcribeCountAfterRun1 = transcribeInputs.length;
      const preview2 = await backfillService.previewTargetedBackfill({
        accountScope,
        pageId: page.id,
        mode: 'selected',
        selectedPostRowIds: [p101.id],
        rowSpec: '',
        fieldGroup: 'all',
        serviceOptions: {
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
        },
      });
      const settled2 = await backfillService.startTargetedBackfill({
        accountScope,
        pageId: page.id,
        previewBatchId: preview2.batch.id,
        confirmSandboxTarget: true,
        optionsFingerprint: preview2.preview.optionsFingerprint,
      });
      expect(settled2.status).toBe('completed');
      expect(ocrInputs.length).toBe(ocrCountAfterRun1);
      expect(transcribeInputs.length).toBe(transcribeCountAfterRun1);
    } finally {
      rawDb.close();
    }
  });
});

describe('4. Stage A -> Stage B Orchestration (library-stage-ab-orchestrator.ts)', () => {
  it('runs Stage B only after Stage A releases page:/sheet: locks, respects ScopedTaskWriteGrant, and preserves Stage A RAW on Stage B failure', async () => {
    const dir = makeTmpDir('wb-m3a-stageab-');
    const rawDb = new DatabaseSync(':memory:');
    const db = wrapSqlite(rawDb);
    try {
      const accountScope = computeAccountScopeHash('m3a-tester@example.com');
      const subId = 'SUB_AB_1';
      const masterId = 'MASTER_AB_1';
      const subSheet: SheetMem = {
        spreadsheetId: subId,
        sheetId: 0,
        title: '贴文库',
        formattedRows: [[...FULL_SUB_HEADERS]],
        formulaRows: [[...FULL_SUB_HEADERS]],
      };
      const masterSheet: SheetMem = {
        spreadsheetId: masterId,
        sheetId: 0,
        title: '目录',
        formattedRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/abpage',
            'AB Page',
            `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
        ],
        formulaRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/abpage',
            'AB Page',
            `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
        ],
      };

      const { facade } = createMemGoogleSheets([masterSheet, subSheet]);
      const { host } = createTypedHost({ dataDir: dir, db, googleSheets: facade });

      const libraryStore = new PostLibraryStore(db);
      const writeStore = new PostLibraryWriteStore(db);
      const backfillStore = new PostLibraryBackfillStore(db);
      const metrics = new LibraryRequestMetricsTracker();
      const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
      const quotaScheduler = new AccountSheetsQuotaScheduler();
      const sandbox = new Stage2ASandboxGuard(dir, null);

      const directory = await syncService.connectAndOptionallySyncDirectory({
        accountScope,
        spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
        sheetName: '目录',
        syncNow: true,
      });
      const page = libraryStore.listPages({ accountScope, directoryId: directory.id })[0];
      expect(page).toBeDefined();
      if (!page) return;
      await syncService.syncPageSubSheet(accountScope, page.id);

      // Authorize solely via ScopedTaskWriteGrant (not sandbox config)
      const nowMs = Date.now();
      sandbox.getScopedGrantStore().installGrant({
        version: 1,
        grantId: 'grant_ab_1',
        enabled: true,
        accountScope,
        directoryId: directory.id,
        masterSpreadsheetId: masterId,
        masterSheetGid: 0,
        allowedTargets: [
          {
            pageId: page.id,
            platform: 'facebook',
            expectedProfileUrl: page.pageUrl,
            subSpreadsheetId: subId,
            subSheetGid: 0,
          },
        ],
        allowedActions: [
          'append_subsheet_new_rows',
          'update_master_post_count',
          'fill_newly_added_blank_enrichment_cells',
        ],
        fixedCondition: {
          dateFrom: '2026-12-01',
          dateTo: '2026-12-25',
          timeZone: 'Asia/Shanghai',
          minLikes: 2,
          aiOnly: true,
          historyBackfillOnly: true,
        },
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 3_600_000,
      });

      let stageBHadActiveWriteServiceLock = true;
      let stageBStarted = false;
      const failBackfillService = new PostLibraryBackfillService(
        host,
        libraryStore,
        writeStore,
        backfillStore,
        sandbox,
        metrics,
        quotaScheduler,
        {
          providers: {
            extractOcr: async () => {
              throw Error('SIMULATED_STAGE_B_FAILURE');
            },
            transcribeAudio: async () => {
              throw Error('SIMULATED_STAGE_B_FAILURE');
            },
            translateText: async () => {
              throw Error('SIMULATED_STAGE_B_FAILURE');
            },
          },
        },
      );

      let writeServiceRef: PostLibraryWriteService | null = null;
      const orchestrator = new PostLibraryStageABOrchestrator({
        rawHost: host,
        libraryStore,
        sandbox,
        getBackfillService: () => failBackfillService,
      });

      const writeService = new PostLibraryWriteServiceImpl(
        host,
        libraryStore,
        writeStore,
        sandbox,
        syncService,
        metrics,
        undefined,
        {
          quotaScheduler,
          onStageAAfterLocksReleased: (ctx) => {
            stageBStarted = true;
            stageBHadActiveWriteServiceLock = Boolean(writeServiceRef?.hasActiveExecution());
            orchestrator.handleStageACompletedAfterLocksReleased(ctx);
          },
        },
      );
      writeServiceRef = writeService;

      const candidate: UnifiedPostRecord = {
        platform: 'facebook',
        postId: 'AB_NEW_1',
        postUrl: 'https://www.facebook.com/abpage/posts/AB_NEW_1',
        publishedAtIso: '2026-12-20T08:00:00Z',
        publishedAtEpochMs: Date.parse('2026-12-20T08:00:00Z'),
        imageUrls: ['https://scontent.fbcdn.net/ab_1.jpg'],
        hostedImageUrl: null,
        likesCount: 50,
        commentsCount: 2,
        sharesCount: 1,
        viewsCount: null,
        contentText: 'Stage A RAW content preserved',
        contentTextTranslated: '',
        ocrText: '',
        ocrTextTranslated: '',
        audioText: '',
        audioTextTranslated: '',
        postType: '图文',
        originType: '原创贴',
        editedStatus: '未改贴',
        authorId: '',
        authorName: 'AB Page',
        sourceType: 'profile',
        sourceUrl: page.pageUrl,
        rawPacketSource: 'test',
        capturedAtMs: nowMs,
      };

      const stageAOptions = {
        recentDays: 30,
        dateFrom: '2026-12-01',
        dateTo: '2026-12-25',
        timeZone: 'Asia/Shanghai',
        minLikes: 2,
        duplicatePolicy: 'skip' as const,
        enrich: {
          rehostImages: false,
          translateText: true,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: false,
          targetLang: 'zh-CN',
          textTranslationEngine: 'ai-studio' as const,
          disallowGoogleFallback: true,
        },
        historyBackfillMode: true,
        autoTriggerBackfill: true,
        backfillFieldGroup: 'all' as const,
      };

      const stageAPreview = await writeService.previewSinglePageUpdate({
        accountScope,
        pageId: page.id,
        preparePlan: true,
        candidatePosts: [candidate],
        options: stageAOptions,
      });

      const startedStageA = await writeService.startSinglePageUpdateAsync({
        accountScope,
        pageId: page.id,
        confirmSandboxTarget: true,
        previewBatchId: stageAPreview.batch.id,
        options: stageAOptions,
      });
      const stageARes = (await writeService.waitForBatchSettled(startedStageA.id)) ?? startedStageA;
      await orchestrator.waitForIdle();

      expect(stageBStarted).toBe(true);
      expect(stageBHadActiveWriteServiceLock).toBe(false);
      // Stage A succeeded & RAW row remains intact even when Stage B providers fail!
      expect(stageARes.status).toBe('completed');
      expect(subSheet.formattedRows.length).toBeGreaterThanOrEqual(2);
      expect(
        subSheet.formattedRows.some((row) =>
          row.some((cell) => cell === 'Stage A RAW content preserved'),
        ),
      ).toBe(true);
      const outcome = orchestrator.getOutcome(stageARes.id);
      expect(outcome).not.toBeNull();
      expect(writeStore.getBatch(accountScope, stageARes.id)?.status).toBe('completed');
    } finally {
      rawDb.close();
    }
  });
});

describe('5. Group Import Canary Probe (library-group-import-service.ts)', () => {
  it('executes 1st member first and immediately blocks remaining members on VERIFICATION_REQUIRED / rate-limit', async () => {
    const dir = makeTmpDir('wb-m3a-canary-');
    const rawDb = new DatabaseSync(':memory:');
    const db = wrapSqlite(rawDb);
    try {
      const accountScope = computeAccountScopeHash('m3a-tester@example.com');
      const masterId = 'MASTER_CANARY';
      const sub1 = 'SUB_CANARY_1';
      const sub2 = 'SUB_CANARY_2';
      const masterSheet: SheetMem = {
        spreadsheetId: masterId,
        sheetId: 0,
        title: '目录',
        formattedRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/p1',
            'Page One',
            `https://docs.google.com/spreadsheets/d/${sub1}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
          [
            'https://www.facebook.com/p2',
            'Page Two',
            `https://docs.google.com/spreadsheets/d/${sub2}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
        ],
        formulaRows: [
          ['专页链接', '专页名字', '子表链接', '最后导出贴文日期', '贴文数量'],
          [
            'https://www.facebook.com/p1',
            'Page One',
            `https://docs.google.com/spreadsheets/d/${sub1}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
          [
            'https://www.facebook.com/p2',
            'Page Two',
            `https://docs.google.com/spreadsheets/d/${sub2}/edit#gid=0`,
            '2026-12-20',
            '0',
          ],
        ],
      };
      const makeEmptySub = (id: string): SheetMem => ({
        spreadsheetId: id,
        sheetId: 0,
        title: '贴文库',
        formattedRows: [[...FULL_SUB_HEADERS]],
        formulaRows: [[...FULL_SUB_HEADERS]],
      });

      const { facade } = createMemGoogleSheets([
        masterSheet,
        makeEmptySub(sub1),
        makeEmptySub(sub2),
      ]);
      const { host } = createTypedHost({ dataDir: dir, db, googleSheets: facade });

      const libraryStore = new PostLibraryStore(db);
      const writeStore = new PostLibraryWriteStore(db);
      const groupsStore = new PostLibraryGroupsStore(db);
      const groupImportStore = new PostLibraryGroupImportStore(db);
      const metrics = new LibraryRequestMetricsTracker();
      const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
      const quotaScheduler = new AccountSheetsQuotaScheduler();
      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: accountScope,
        allowedAccountEmailMasked: 'm3***@example.com',
        masterSpreadsheetId: masterId,
        masterSheetGid: 0,
        allowedSubSheets: [
          { spreadsheetId: sub1, sheetGid: 0, label: 'P1' },
          { spreadsheetId: sub2, sheetGid: 0, label: 'P2' },
        ],
        label: 'Canary Sandbox',
      });

      let previewCalls = 0;
      const fetchCandidates: Stage2ACandidateFetchHook = async ({ page: targetPage }) => {
        previewCalls += 1;
        return [
          {
            platform: 'facebook',
            postId: `POST_${previewCalls}`,
            postUrl: `${targetPage.pageUrl}/posts/${previewCalls}`,
            publishedAtIso: '2026-12-20T10:00:00Z',
            publishedAtEpochMs: Date.parse('2026-12-20T10:00:00Z'),
            imageUrls: [],
            hostedImageUrl: null,
            likesCount: 20,
            commentsCount: 0,
            sharesCount: 0,
            viewsCount: null,
            contentText: 'Preview candidate',
            contentTextTranslated: '',
            ocrText: '',
            ocrTextTranslated: '',
            audioText: '',
            audioTextTranslated: '',
            postType: '纯文本',
            originType: '原创贴',
            editedStatus: '未改贴',
            authorId: '',
            authorName: 'Page',
            sourceType: 'profile',
            sourceUrl: targetPage.pageUrl,
            rawPacketSource: 'test',
            capturedAtMs: Date.now(),
          },
        ];
      };

      const writeService = new PostLibraryWriteServiceImpl(
        host,
        libraryStore,
        writeStore,
        sandbox,
        syncService,
        metrics,
        undefined,
        { quotaScheduler, fetchCandidates },
      );
      const groupImportService = new PostLibraryGroupImportService(
        host,
        libraryStore,
        writeStore,
        groupsStore,
        groupImportStore,
        sandbox,
        writeService,
      );

      const directory = await syncService.connectAndOptionallySyncDirectory({
        accountScope,
        spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${masterId}/edit#gid=0`,
        sheetName: '目录',
        syncNow: true,
      });
      const pages = libraryStore.listPages({ accountScope, directoryId: directory.id });
      expect(pages).toHaveLength(2);
      for (const pg of pages) {
        await syncService.syncPageSubSheet(accountScope, pg.id);
      }

      const previewedJob = await groupImportService.previewGroupImport({
        accountScope,
        directoryId: directory.id,
        mode: 'manual_selection',
        pageIds: pages.map((p) => p.id),
        recentDays: 7,
        maxCount: 10,
      });
      expect(previewedJob.lastError).toBeNull();
      expect(previewedJob.status).toBe('previewed');

      const dispatchedPageIds: string[] = [];
      vi.spyOn(writeService, 'startSinglePageUpdateAsync').mockImplementation(async (inp) => {
        dispatchedPageIds.push(inp.pageId);
        throw Error('VERIFICATION_REQUIRED: checkpoint triggered on canary page');
      });

      await groupImportService.confirmGroupImport({
        accountScope,
        jobId: previewedJob.id,
        confirmSandboxTarget: true,
        optionsFingerprint: previewedJob.optionsFingerprint,
      });
      const settled = await groupImportService.waitForJobSettled(previewedJob.id);

      expect(settled?.lastError).toBe(CANARY_ABORT_REASON);
      // Only 1st member dispatched for execution; 2nd member blocked without touching startSinglePageUpdateAsync!
      expect(dispatchedPageIds).toHaveLength(1);
      expect(settled?.members[1]?.status).toBe('stopped');
    } finally {
      rawDb.close();
    }
  });
});

describe('6. AI Studio Dynamic Carrier Pool (carrier-pool-helper.ts)', () => {
  it('hot-joins newly ready ai-studio carrier mid-batch when no fixed profile is locked', async () => {
    const dir = makeTmpDir('wb-m3a-aistudio-');
    const rawDb = new DatabaseSync(':memory:');
    const db = wrapSqlite(rawDb);
    try {
      const { facade } = createMemGoogleSheets([]);
      const { host, setReadyProfiles } = createTypedHost({
        dataDir: dir,
        db,
        googleSheets: facade,
        readyProfilesByService: new Map<BrowserServiceId, readonly string[]>([
          ['ai-studio', ['ai-1']],
        ]),
        getConcurrency: () => 4,
      });

      const executedByProfile: string[] = [];
      const res = await runDirectTranslateDynamicPool({
        host,
        req: {
          texts: ['Hello 1', 'Hello 2'],
          targetLang: 'zh-CN',
          context: 'post',
          profileIds: [],
        },
        initialUsableProfiles: ['ai-1'],
        initialReservedLegacy: ['ai-1'],
        chunks: [
          [
            {
              idx: 0,
              origItemIdx: 0,
              text: 'Hello 1',
              segment: { segmentIndex: 0, text: 'Hello 1', prefix: '' },
            },
          ],
          [
            {
              idx: 1,
              origItemIdx: 1,
              text: 'Hello 2',
              segment: { segmentIndex: 0, text: 'Hello 2', prefix: '' },
            },
          ],
        ],
        modelId: 'gemini-3.8-flash',
        thinkingLevel: 'Low',
        responseTimeoutSeconds: 30,
        cooldownRegistry: new StudioCooldownRegistry(),
        combinedSignal: new AbortController().signal,
        pollIntervalMs: 250,
        onThinkingFallback: () => {},
        withProfileExecutor: async (profileId, _opLabel, _signal, fn) => {
          executedByProfile.push(profileId);
          if (profileId === 'ai-1') {
            setReadyProfiles('ai-studio', ['ai-1', 'ai-2']);
            // Hold ai-1 across one 250ms poll tick so ai-2 hot-joins for chunk 2
            await new Promise((r) => setTimeout(r, 320));
          }
          const executor: StudioPromptExecutor = async ({ prompt }) => {
            const arrMatch = /待翻译数组：\s*(\[[\s\S]*\])/.exec(prompt);
            const items = arrMatch?.[1]
              ? (JSON.parse(arrMatch[1]) as Array<{ idx: number; text: string }>)
              : [{ idx: 0, text: '' }];
            return {
              ok: true,
              text: JSON.stringify(
                items.map((it) => ({ idx: it.idx, translated: `中文译文_${it.idx}` })),
              ),
            };
          };
          return fn(executor);
        },
      });

      expect(res.joinedProfileIds).toContain('ai-1');
      expect(res.joinedProfileIds).toContain('ai-2');
      expect(executedByProfile).toContain('ai-1');
      expect(executedByProfile).toContain('ai-2');
      expect(res.segmentTranslations.get(0)?.get(0)).toBe('中文译文_0');
      expect(res.segmentTranslations.get(1)?.get(0)).toBe('中文译文_1');
    } finally {
      rawDb.close();
    }
  });
});
