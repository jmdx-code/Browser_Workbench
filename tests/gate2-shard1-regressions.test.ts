import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  PostPlatform,
} from '../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../plugins/_shared/dynamic-carrier-pool.js';
import { COLAB_MEDIA_DOWNLOAD_WORKER_PY } from '../plugins/notebooklm-transcriber/server/colab-worker-script.js';
import { sanitizeDirectMediaHintUrl } from '../plugins/notebooklm-transcriber/server/direct-stream-helpers.js';
import { sanitizeFbMediaHintUrl } from '../plugins/post-exporter/server/adapters/fb-packet-extractors.js';
import { CrawlRiskLedgerStore } from '../plugins/post-exporter/server/crawl-risk-limits.js';
import {
  buildTargetedBackfillPlan,
  verifyBackfillChunkPreCommit,
} from '../plugins/post-exporter/server/library-backfill-planner.js';
import { createProductionBackfillProviders } from '../plugins/post-exporter/server/library-backfill-prod-providers.js';
import type {
  SparseBackfillRowSnapshot,
  SparseBackfillSheetSnapshot,
} from '../plugins/post-exporter/server/library-backfill-reader.js';
import { PostLibraryBackfillStore } from '../plugins/post-exporter/server/library-backfill-store.js';
import {
  PostLibraryEnrichmentCacheStore,
  classifyNegativeCacheableError,
  computeSourceHash,
  isNonNegativeCacheableError,
} from '../plugins/post-exporter/server/library-enrichment-cache.js';
import type { LibraryPageRecord } from '../plugins/post-exporter/server/library-types.js';
import {
  exactPostIdentityKey,
  normalizeHeaderSignature,
} from '../plugins/post-exporter/server/library-write-schema.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import type { SubSheetColumnEntry } from '../plugins/post-exporter/server/library-write-planner.js';
import type { ExportColumnKey } from '../plugins/post-exporter/server/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function wrapDb(raw: DatabaseSync): PluginSqliteDatabase {
  return raw as unknown as PluginSqliteDatabase;
}

function createMinimalHost(params: {
  readonly db: PluginSqliteDatabase;
  readonly invokeCapability?: (capId: string, input: unknown) => Promise<unknown>;
  readonly getReadyProfileIds?: () => Promise<string[]>;
}): PluginHostSdk {
  const ac = new AbortController();
  return {
    pluginId: 'post-exporter',
    pluginVersion: '1.0.0',
    dataDir: tmpdir(),
    signal: ac.signal,
    storage: { openSqlite: () => params.db },
    profiles: { list: async () => [] },
    workboard: {} as PluginHostSdk['workboard'],
    browser: {
      withSession: async () => {
        throw Error('UNUSED');
      },
    },
    googleSheets: {} as PluginGoogleSheetsFacade,
    imageHost: {} as PluginHostSdk['imageHost'],
    capabilities: {
      register: () => {},
      list: () => [],
      invoke: async (capId, input) =>
        params.invokeCapability ? params.invokeCapability(capId, input) : null,
    },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async () =>
        params.getReadyProfileIds ? params.getReadyProfileIds() : [],
      reportStatus: () => {},
      toggle: async (inp) => ({
        profileId: inp.profileId,
        serviceId: inp.serviceId,
        enabled: inp.enabled,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
      recheck: async (inp) => ({
        profileId: inp.profileId,
        serviceId: inp.serviceId,
        enabled: true,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
    },
  };
}

describe('Gate 2 Shard 1: SSRF & URL Sanitizer Boundaries', () => {
  it('rejects insecure, private, IPv6, credentialed, and >2048-char hint URLs across TS and Python', () => {
    const blockedUrls = [
      'http://scontent.fbcdn.net/v/video.mp4',
      'https://fbcdn.net.evil.com/video.mp4',
      'https://127.0.0.1/video.mp4',
      'https://[::1]/video.mp4',
      'https://169.254.169.254/latest',
      'https://user:pass@scontent.fbcdn.net/x',
      'https://user@scontent.fbcdn.net/x',
      'https://:pass@scontent.fbcdn.net/x',
      'https://evil.com\\@scontent.fbcdn.net/x',
      'https://[::ffff:127.0.0.1]/video.mp4',
      `https://scontent.fbcdn.net/${'a'.repeat(2022)}`,
    ];
    for (const u of blockedUrls) {
      expect(sanitizeFbMediaHintUrl(u)).toBeNull();
      expect(sanitizeDirectMediaHintUrl(u)).toBeUndefined();
    }

    const exact2048 = `https://scontent.fbcdn.net/${'a'.repeat(2021)}`;
    expect(exact2048.length).toBe(2048);
    expect(sanitizeFbMediaHintUrl(exact2048)).toBe(exact2048);
    expect(sanitizeDirectMediaHintUrl(exact2048)).toBe(exact2048);

    const pyDir = mkdtempSync(path.join(tmpdir(), 'wb-g2-ssrf-'));
    tempDirs.push(pyDir);
    writeFileSync(path.join(pyDir, 'worker.py'), COLAB_MEDIA_DOWNLOAD_WORKER_PY, 'utf8');
    const scriptPath = path.join(pyDir, 'check.py');
    writeFileSync(
      scriptPath,
      `import json\nimport worker\ncases = ${JSON.stringify(blockedUrls)}\nprint(json.dumps([worker._is_safe_fb_cdn_hint_url(u) for u in cases]))\n`,
      'utf8',
    );
    const pyOut = execFileSync('python', [scriptPath], { cwd: pyDir, encoding: 'utf8' });
    expect(JSON.parse(pyOut)).toEqual(blockedUrls.map(() => false));
  });
});

describe('Gate 2 Shard 1: Negative Cache Poisoning Regressions', () => {
  it('blocks underscored HTTP_429/HTTP_502, spaced "timed out", and AbortError from poisoning negative cache', async () => {
    const poisonedSamples = [
      'DIRECT_HINT_HTTP_429: MEDIA_UNAVAILABLE',
      'HTTP_429: DEAD_LINK',
      'DEAD_LINK: HTTP_429 Too Many Requests',
      'HTTP_502_BAD_GATEWAY: DEAD_LINK',
      'ERR_502: MEDIA_UNAVAILABLE',
      'Request timed out: MEDIA_UNAVAILABLE',
      'AbortError: MEDIA_UNAVAILABLE',
    ];

    for (const msg of poisonedSamples) {
      expect(isNonNegativeCacheableError(msg)).toBe(true);
      expect(classifyNegativeCacheableError(msg)).toBeNull();
    }

    // Verify end-to-end through prod_colab_notebooklm runBatchEnrich
    const raw = new DatabaseSync(':memory:');
    try {
      const db = wrapDb(raw);
      const cacheStore = new PostLibraryEnrichmentCacheStore(db);
      const writeStore = new PostLibraryWriteStore(db);
      const backfillStore = new PostLibraryBackfillStore(db);

      for (let i = 0; i < poisonedSamples.length; i += 1) {
        const errMsg = poisonedSamples[i] ?? 'UNKNOWN';
        const postId = `p_poison_${i}`;
        const postUrl = `https://www.facebook.com/p/videos/${postId}/`;
        const batchId = `bf_poison_${i}`;
        const host = createMinimalHost({
          db,
          invokeCapability: async (capId) => {
            if (capId === 'notebooklm-transcriber:transcribe') {
              return {
                status: 'OK',
                results: [{ status: 'FAILED', transcript: '', error: errMsg }],
              };
            }
            return null;
          },
        });
        writeStore.createBatch({
          id: batchId,
          accountScope: 'acc1',
          directoryId: 'dir1',
          pageId: 'pg1',
          pageName: 'P1',
          platform: 'facebook',
          mode: 'targeted_backfill',
          status: 'running',
          currentStage: 'enrich',
          masterStatus: 'skipped',
          target: {
            directoryId: 'dir1',
            directoryName: 'D',
            masterSpreadsheetId: 'M',
            masterSheetGid: 0,
            masterSheetName: '目录',
            masterRowNumber: 2,
            pageId: 'pg1',
            pageName: 'P1',
            platform: 'facebook',
            subSpreadsheetId: 'S',
            subSheetGid: 0,
            subSheetTitle: '贴文库',
            headerSignature: 'sig',
            matchedColumns: ['贴文 ID'],
          },
          bindingGuardJson: '{}',
          filterScope: {
            recentDays: null,
            maxCount: 1,
            minLikes: 0,
            onlyReels: false,
            duplicatePolicy: 'skip',
            isPartialScope: true,
          },
          preview: null,
          telemetry: {
            isPartialScope: true,
            foundPostsCount: 1,
            newestFoundPublishedAtIso: null,
            skippedDuplicateCount: 0,
            plannedUpdateCells: 1,
            plannedAppendRows: 0,
            conflictCount: 0,
            quarantineCount: 0,
            totalChunks: 0,
            submittedChunks: 0,
            confirmedChunks: 0,
            unsubmittedChunks: 0,
            unsubmittedRows: 0,
            unconfirmedChunks: 0,
            conflictChunks: 0,
            failedChunks: 0,
            submittedRows: 0,
            confirmedRows: 0,
            previewSheetsReadCount: 0,
            previewSheetsWriteCount: 0,
            sheetsReadCount: 0,
            sheetsWriteCount: 0,
            totalOperationReadCount: 0,
            totalOperationWriteCount: 0,
            metricsSource: 'http_actual',
            quotaWaitCount: 0,
            quotaWaitMs: 0,
            cacheHitSavedRequests: 0,
            stageReadCounts: {},
            stageWriteCounts: {},
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
            pauseRequested: false,
            crawlCompleted: false,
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
            stages: [],
          },
          nowMs: 1000,
        });
        backfillStore.saveTargetPlanAndInitialResults({
          batchId,
          accountScope: 'acc1',
          pageId: 'pg1',
          targets: [
            {
              targetId: `tgt_${i}`,
              sheetRowNumber: 2,
              postId,
              sourceRecordId: `sr_${i}`,
              postUrl,
              postType: '视频',
              shortCopy: 'vid',
              fieldKey: 'audio_transcript',
              columnKey: 'audioText',
              columnHeader: '音频转写',
              colIndex: 10,
              sourceFingerprint: 'fp',
              sourceTextSnapshot: postUrl,
              dependsOnTargetId: null,
              baselineFormatted: '',
              baselineFormula: '',
            },
          ],
          nowMs: 1000,
        });

        const providers = createProductionBackfillProviders({ host, cacheStore });
        const ac = new AbortController();
        await providers.runBatchEnrich?.({
          accountScope: 'acc1',
          batchId,
          platform: 'facebook',
          stagedPlan: {
            kind: 'targeted_backfill_plan',
            planVersion: 1,
            mode: 'spec',
            fieldGroup: 'audio',
            serviceOptions: {
              audioProvider: 'prod_colab_notebooklm',
              translationProvider: 'sim_ai',
              ocrProvider: 'sim_lens',
            },
            optionsFingerprint: 'fp',
            headerSignature: 'sig',
            dataStartRow: 2,
            selectedCount: 1,
            matchedCount: 1,
            actionablePostCount: 1,
            audioProcessCount: 1,
            audioTranscribeCount: 1,
            audioTranslateCount: 0,
            zhTranslateCount: 0,
            plannedCellCount: 1,
            confirmationSummaryText: '',
            previewRows: [],
            targets: [],
            previewSheetsReadCount: 0,
          },
          backfillStore,
          ctrl: { ownerId: 'o1', controller: ac, pauseRequested: false, stopRequested: false },
          isStopFlagged: () => false,
          serviceCalls: {
            audioTranscribe: 0,
            audioTranslate: 0,
            zhTranslate: 0,
            breakdown: {
              zhTranslate: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
              ocrExtract: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
              ocrTranslate: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
              audioTranscribe: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
              audioTranslate: { attempts: 0, succeeded: 0, failed: 0, reused: 0 },
            },
          },
          persistServiceCallsSnapshot: () => {},
          updateProgress: () => {},
          now: () => 2000,
        });

        const cached = cacheStore.get({
          platform: 'facebook',
          postKey: postId,
          fieldKey: 'media_neg_cache',
          sourceHash: computeSourceHash(`${postUrl}\0视频`),
        });
        expect(cached).toBeNull();
      }
    } finally {
      raw.close();
    }
  });
});

describe('Gate 2 Shard 1: minLikesForAudio & Formula / Blank-Only Boundaries', () => {
  it('enforces likesCount 0/null/499/500 threshold and never overwrites partial cells or =HYPERLINK(...) formulas', () => {
    const headers = [
      '贴文 ID',
      '贴文链接',
      '贴文类型',
      '点赞量',
      '贴文正文',
      '中文文案',
      '图片文字',
      '图片翻译',
      '音频转写',
      '音频译文',
    ];
    const colEntries: SubSheetColumnEntry[] = [
      { key: 'postId', colIndex: 0, header: '贴文 ID' },
      { key: 'postUrl', colIndex: 1, header: '贴文链接' },
      { key: 'postType', colIndex: 2, header: '贴文类型' },
      { key: 'likesCount', colIndex: 3, header: '点赞量' },
      { key: 'contentText', colIndex: 4, header: '贴文正文' },
      { key: 'contentTextTranslated', colIndex: 5, header: '中文文案' },
      { key: 'ocrText', colIndex: 6, header: '图片文字' },
      { key: 'ocrTextTranslated', colIndex: 7, header: '图片翻译' },
      { key: 'audioText', colIndex: 8, header: '音频转写' },
      { key: 'audioTextTranslated', colIndex: 9, header: '音频译文' },
    ];
    const columnsByKey = new Map<ExportColumnKey, SubSheetColumnEntry>(
      colEntries.map((c) => [c.key, c]),
    );

    const makeRow = (
      rowNumber: number,
      postId: string,
      likesCount: number | null,
      overrides?: Partial<Record<number, { formatted: string; formula: string }>>,
    ): SparseBackfillRowSnapshot => {
      const cellsByCol = new Map<number, { formatted: string; formula: string }>([
        [0, { formatted: postId, formula: '' }],
        [1, { formatted: `https://www.facebook.com/p/videos/${postId}/`, formula: '' }],
        [2, { formatted: '视频', formula: '' }],
        [3, { formatted: likesCount === null ? '' : String(likesCount), formula: '' }],
        [4, { formatted: 'Original body', formula: '' }],
        [5, overrides?.[5] ?? { formatted: '', formula: '' }],
        [6, overrides?.[6] ?? { formatted: '', formula: '' }],
        [7, overrides?.[7] ?? { formatted: '', formula: '' }],
        [8, overrides?.[8] ?? { formatted: '', formula: '' }],
        [9, overrides?.[9] ?? { formatted: '', formula: '' }],
      ]);
      return {
        rowNumber,
        postId,
        exactIdKey: exactPostIdentityKey('facebook', postId),
        postUrl: `https://www.facebook.com/p/videos/${postId}/`,
        postType: '视频',
        ...(likesCount !== null ? { likesCount } : {}),
        anyNonEmpty: true,
        cellsByCol,
      };
    };

    const rowsByNumber = new Map<number, SparseBackfillRowSnapshot>([
      [2, makeRow(2, 'p0', 0)],
      [3, makeRow(3, 'pnull', null)],
      [4, makeRow(4, 'p499', 499)],
      [5, makeRow(5, 'p500', 500)],
      [
        6,
        makeRow(6, 'p_formula', 600, {
          5: { formatted: '已有中文', formula: '' },
          7: { formatted: 'link', formula: '=HYPERLINK("https://example.com","link")' },
          9: { formatted: '', formula: '=""' },
        }),
      ],
    ]);
    const exactIdCounts = new Map<string, number>();
    const uniqueRowNumByExactId = new Map<string, number>();
    for (const [rNum, row] of rowsByNumber.entries()) {
      exactIdCounts.set(row.exactIdKey, 1);
      uniqueRowNumByExactId.set(row.exactIdKey, rNum);
    }

    const snapshot: SparseBackfillSheetSnapshot = {
      spreadsheetId: 'SUB_1',
      sheetGid: 0,
      sheetTitle: '贴文库',
      rowCount: 20,
      columnCount: 10,
      dataStartRow: 2,
      headers,
      headerSignature: normalizeHeaderSignature(headers),
      columnsByKey,
      ambiguousColumnKeys: new Set(),
      orderedColumns: colEntries,
      exactIdCounts,
      uniqueRowNumByExactId,
      rowsByNumber,
    };

    const page: LibraryPageRecord = {
      id: 'pg1',
      accountScope: 'acc1',
      directoryId: 'dir1',
      sheetRowNumber: 2,
      pageName: 'P1',
      pageNameZh: '',
      pageUrl: 'https://www.facebook.com/p1',
      canonicalPageKey: 'p1',
      avatarUrl: '',
      followersRaw: '',
      followersCount: null,
      faction: '',
      pageType: '',
      subSheetUrl: '',
      subSheetSpreadsheetId: 'SUB_1',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      subBindingSignature: 'sig1',
      bindingGeneration: 1,
      rating: '',
      notes: '',
      collector: '',
      masterLastExportDate: '',
      masterPostCount: null,
      masterPostCountRaw: '',
      reviewNotes: '',
      lastSheetSyncedAtMs: 1,
      lastCrawlSucceededAtMs: null,
      subLastSyncedAtMs: 1,
      subLastSyncError: null,
      subIndexedState: 'indexed',
      cachedPostCount: 0,
      cachedUniquePostCount: 0,
      duplicateRowCount: 0,
      latestPostPublishedAtIso: null,
      latestPostPublishedAtMs: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    };

    const { preview, stagedPlan } = buildTargetedBackfillPlan({
      batchId: 'bf_p3',
      accountScope: 'acc1',
      directory: {
        id: 'dir1',
        accountScope: 'acc1',
        name: 'Dir1',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit',
        spreadsheetId: 'M1',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: {},
        lastSyncedAtMs: 1,
        lastSyncError: null,
        isActive: true,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      page,
      masterSheetGid: 0,
      pagePosts: [],
      snapshot,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '2-6',
      fieldGroup: 'all',
      serviceOptions: {
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
        minLikesForAudio: 500,
      },
      previewSheetsReadCount: 1,
      metricsSource: 'http_actual',
      nowMs: 1000,
    });

    const byRow = new Map(preview.rows.map((r) => [r.rowNumber, r]));
    expect(byRow.get(2)?.plannedFields).toEqual(['zh', 'ocr', 'ocr_zh']);
    expect(byRow.get(3)?.plannedFields).toEqual(['zh', 'ocr', 'ocr_zh']);
    expect(byRow.get(4)?.plannedFields).toEqual(['zh', 'ocr', 'ocr_zh']);
    expect(byRow.get(5)?.plannedFields).toEqual([
      'zh',
      'ocr',
      'ocr_zh',
      'audio_transcript',
      'audio_zh',
    ]);
    expect(byRow.get(6)?.plannedFields).toEqual([]);
    expect(byRow.get(6)?.status).toBe('conflict_formula');

    const audioTarget = stagedPlan.targets.find(
      (t) => t.sheetRowNumber === 5 && t.fieldKey === 'audio_transcript',
    );
    expect(audioTarget).toBeDefined();
    if (audioTarget) {
      const mutatedRow5Cells = new Map(rowsByNumber.get(5)?.cellsByCol);
      mutatedRow5Cells.set(8, {
        formatted: 'vid',
        formula: '=HYPERLINK("https://fb.com","vid")',
      });
      const mutatedRows = new Map(rowsByNumber);
      const r5 = rowsByNumber.get(5);
      if (r5) {
        mutatedRows.set(5, { ...r5, cellsByCol: mutatedRow5Cells });
      }
      const preCommit = verifyBackfillChunkPreCommit({
        previewHeaderSignature: snapshot.headerSignature,
        liveSnapshot: { ...snapshot, rowsByNumber: mutatedRows },
        platform: 'facebook',
        cells: [{ target: audioTarget, nextValue: 'Should never overwrite' }],
      });
      expect(preCommit.approved).toHaveLength(0);
      expect(preCommit.rejected[0]?.conflict.kind).toBe('FORMULA_CELL_PROTECTED');
    }
  });
});

describe('Gate 2 Shard 1: Dynamic Carrier Pool & CrawlRiskLedgerStore', () => {
  it('drains cleanly when all profiles are unchecked mid-flight and enforces empty-200 / rollover', async () => {
    let ready = ['p1'];
    const queue = ['a', 'b', 'c'];
    const raw = new DatabaseSync(':memory:');
    try {
      const db = wrapDb(raw);
      const host = createMinimalHost({
        db,
        getReadyProfileIds: async () => [...ready],
      });
      const res = await runDynamicCarrierPool({
        serviceId: 'google-lens',
        host,
        signal: new AbortController().signal,
        pollIntervalMs: 250,
        hasRemainingWork: () => queue.length > 0,
        getMaxConcurrency: () => 2,
        initialProfileIds: ['p1'],
        runWorker: async (_pid, ctx) => {
          while (queue.length > 0 && ctx.isStillReady()) {
            queue.shift();
            ready = [];
            await new Promise((r) => setTimeout(r, 310));
          }
        },
      });
      expect(res.joinedProfileIds).toEqual(['p1']);
      expect(queue.length).toBeGreaterThan(0);

      const ledger = new CrawlRiskLedgerStore(db, { timeZone: 'Asia/Shanghai' });
      const day1 = Date.parse('2026-12-25T23:59:00+08:00');
      const e1 = ledger.recordPageResult({
        profileId: 'p1',
        platform: 'facebook' as PostPlatform,
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: day1,
      });
      expect(e1.consecutiveEmpty200).toBe(1);
      expect(ledger.canUseCarrier('p1', 'facebook', day1).allowed).toBe(true);

      const e2 = ledger.recordPageResult({
        profileId: 'p1',
        platform: 'facebook',
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: day1 + 1000,
      });
      expect(e2.consecutiveEmpty200).toBe(2);
      expect(ledger.canUseCarrier('p1', 'facebook', day1 + 1000).reason).toBe('EMPTY_200_COOLDOWN');

      const e3 = ledger.recordPageResult({
        profileId: 'p1',
        platform: 'facebook',
        postsCapturedDelta: 1,
        isEmpty200: false,
        nowMs: day1 + 2000,
      });
      expect(e3.consecutiveEmpty200).toBe(0);
      expect(ledger.canUseCarrier('p1', 'facebook', day1 + 2000).allowed).toBe(true);

      const day2 = Date.parse('2026-12-26T00:00:05+08:00');
      ledger.recordPageResult({
        profileId: 'p2',
        platform: 'facebook',
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: day1,
      });
      ledger.recordPageResult({
        profileId: 'p2',
        platform: 'facebook',
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: day1 + 1000,
      });
      expect(ledger.canUseCarrier('p2', 'facebook', day1 + 2000).allowed).toBe(false);
      expect(ledger.canUseCarrier('p2', 'facebook', day2).allowed).toBe(true);
    } finally {
      raw.close();
    }
  });
});
